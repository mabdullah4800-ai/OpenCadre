import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { childEnv, CLI, tempDir } from "./helpers/device-hub.js";
import { startFetchRecorder } from "./helpers/fetch-recorder.js";
import { SPAWN_TEST_TIMEOUT_MS, waitFor } from "./helpers/spawn.js";

/** `opencadre ask` against fake `claude` and `codex` programs, which record what they were started with. Their output
 * shapes were read from Claude Code 2.1.277 and codex-cli 0.157.0 run against a local fake model endpoint. */

const WIN = process.platform === "win32";
const ASK = path.join(process.cwd(), "cli", "lib", "ask.mjs");
const { collectDiff, groupFindings, postBody, REVIEW_SCHEMA, trustedPath } = await import(pathToFileURL(ASK).href);
const { toolExecutable, claudeExecutable } = await import(pathToFileURL(path.join(process.cwd(), "cli", "lib", "clients.mjs")).href);

// Built at runtime so no key-shaped literal is in the source.
const AGENT_KEY = `agt_${"a1".repeat(12)}`;
const GITHUB_TOKEN = `ghp_${"b2".repeat(12)}`;

type Plan = {
  version?: string; answer?: string; structured?: unknown; error?: string; exit?: number; stderr?: string; raw?: string;
  hang?: boolean; meet?: string; features?: string;
};

// The shape of "codex features list" in codex-cli 0.157.0, with a feature that version doesn't have.
const FEATURES = `apps                                     stable             true
collaboration_modes                      removed            true
guardianv2.thread_context                stable             true
later_sandbox_of_a_later_version         stable             true
untrusted_as_tool_output                 stable             true
hooks                                    stable             true
memories                                 stable             false
outside_tool_of_a_later_version          under development  true
secret_auth_storage                      stable             true
shell_tool                               stable             true
unified_exec                             stable             true
`;
const FEATURES_OFF = ["apps", "guardianv2.thread_context", "hooks", "outside_tool_of_a_later_version"];

const FAKE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
const tool = TOOL;
const dir = process.env.FAKE_DIR;
const plan = JSON.parse(readFileSync(join(dir, tool + ".plan.json"), "utf8"));
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log(plan.version ?? (tool === "codex" ? "codex-cli 0.157.0" : "2.1.277 (Claude Code)")); process.exit(0); }
if (argv[0] === "features") {
  writeFileSync(join(dir, "features.json"), JSON.stringify({ argv, codexHome: process.env.CODEX_HOME }));
  if (plan.features === undefined) process.exit(2);
  process.stdout.write(plan.features);
  process.exit(0);
}
let input = "";
for await (const c of process.stdin) input += c;
writeFileSync(join(dir, tool + ".seen.json"), JSON.stringify({ argv, input, env: process.env, cwd: process.cwd(),
  schema: argv.includes("--output-schema") ? JSON.parse(readFileSync(argv[argv.indexOf("--output-schema") + 1], "utf8")) : null }));
if (plan.hang) {
  // The grandchild ignores a polite stop, as a stuck command can, and holds the tool's output open. Detached on Windows,
  // where Node otherwise ties it to its parent's life and it would end however the parent was killed.
  const g = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: ["ignore", "inherit", "inherit"], detached: process.platform === "win32", windowsHide: true });
  appendFileSync(join(dir, "pids"), process.pid + "\\n" + g.pid + "\\n");
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (plan.meet) {
  // Answers only once the other tool is running too.
  writeFileSync(join(dir, tool + ".here"), "");
  const until = Date.now() + 20000;
  while (!existsSync(join(dir, plan.meet + ".here"))) { if (Date.now() > until) process.exit(9); await new Promise((r) => setTimeout(r, 20)); }
}
if (plan.stderr) process.stderr.write(plan.stderr);
if (plan.raw !== undefined) process.stdout.write(plan.raw);
else if (tool === "claude") {
  if (plan.answer !== undefined || plan.error || plan.structured) process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: Boolean(plan.error), result: plan.error ?? plan.answer ?? JSON.stringify(plan.structured), ...(plan.structured ? { structured_output: plan.structured } : {}) }));
} else {
  const ev = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
  ev({ type: "thread.started", thread_id: "t" });
  if (plan.error) { ev({ type: "error", message: "Reconnecting... 1/5" }); ev({ type: "turn.failed", error: { message: plan.error } }); }
  else if (plan.answer !== undefined || plan.structured) writeFileSync(argv[argv.indexOf("-o") + 1], plan.answer ?? JSON.stringify(plan.structured));
}
process.exitCode = plan.exit ?? (plan.error ? 1 : 0);
`;

/** Installs fake tools the way npm does: a .cmd shim beside the program on Windows, an executable script elsewhere. */
function install(plans: Record<string, Plan>) {
  const dir = tempDir("oc-ask-");
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  for (const [tool, plan] of Object.entries(plans)) {
    writeFileSync(path.join(dir, `${tool}.plan.json`), JSON.stringify({ features: FEATURES, ...plan }));
    const body = FAKE.replace("= TOOL;", `= ${JSON.stringify(tool)};`);
    if (WIN) {
      writeFileSync(path.join(bin, `${tool}.mjs`), body);
      writeFileSync(path.join(bin, `${tool}.cmd`), `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\${tool}.mjs" %*\r\n`);
    } else {
      writeFileSync(path.join(dir, `${tool}.mjs`), body);
      writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, `${tool}.mjs`)}" "$@"\n`);
      chmodSync(path.join(bin, tool), 0o755);
    }
  }
  const seen = (tool: string) => JSON.parse(readFileSync(path.join(dir, `${tool}.seen.json`), "utf8")) as { argv: string[]; input: string; env: Record<string, string>; cwd: string; schema: unknown };
  const ran = (tool: string) => existsSync(path.join(dir, `${tool}.seen.json`));
  return { dir, bin, seen, ran };
}

const GIT = (() => {
  const name = WIN ? "git.exe" : "git";
  const pathVar = Object.entries(process.env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  return pathVar.split(path.delimiter).find((d) => d && existsSync(path.join(d, name))) ?? "";
})();

function git(cwd: string, ...args: string[]) {
  const r = spawnSync(path.join(GIT, "git"), ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const TWELVE = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
function repo(change = true) {
  const dir = tempDir("oc-ask-repo-");
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, "src", "a.js"), TWELVE);
  git(dir, "add", "src/a.js");
  git(dir, "commit", "-q", "-m", "first");
  if (change) writeFileSync(path.join(dir, "src", "a.js"), TWELVE.replace("line 3\n", "line three\n"));
  return dir;
}

type Run = { code: number | null; out: string; err: string; tmp: string };
type Setup = { fake: ReturnType<typeof install>; cwd?: string; stdin?: string; env?: Record<string, string>; script?: string };
function start(args: string[], { fake, cwd, stdin, env = {}, script }: Setup) {
  const home = tempDir("oc-ask-home-");
  const tmp = path.join(home, "tmp");
  mkdirSync(tmp);
  const child = spawn(process.execPath, [script ?? CLI, ...args], {
    cwd: cwd ?? home,
    env: childEnv(home, { PATH: [fake.bin, GIT].join(path.delimiter), FAKE_DIR: fake.dir, CODEX_HOME: "", TEMP: tmp, TMP: tmp, TMPDIR: tmp, ...env }),
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  child.stdin.on("error", () => {});
  child.stdin.end(stdin ?? "");
  return { child, done: new Promise<Run>((resolve) => child.on("close", (code) => resolve({ code, out, err, tmp }))) };
}
const ask = (args: string[], setup: Setup) => start(["ask", ...args], setup).done;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const finding = (file: string, line: number | null, message: string, severity = "high") => ({ file, line, severity, message });
const review = (...findings: unknown[]) => ({ summary: "Looked at it.", findings });

const CLAUDE_ARGV = ["-p", "--safe-mode", "--setting-sources", "user", "--strict-mcp-config", "--tools", "Read,Grep,Glob", "--disallowedTools", "mcp__*", "--permission-mode", "dontAsk", "--permission-prompts", "none", "--no-session-persistence", "--output-format", "json"];
const codexArgv = (answerFile: string, schemaFile?: string, off = FEATURES_OFF) => ["exec", "--sandbox", "read-only", "--ignore-user-config", "--ignore-rules", "--ephemeral",
  "-c", "agents.enabled=false", "-c", "web_search=disabled", ...off.flatMap((name) => ["-c", `features.${name}=false`]), "--json", "-o", answerFile, ...(schemaFile ? ["--output-schema", schemaFile] : []), "-"];

describe("opencadre ask", { timeout: SPAWN_TEST_TIMEOUT_MS * 4 }, () => {
  it("starts each tool with exactly these arguments, and the question only on stdin", async () => {
    const fake = install({ claude: { answer: "Yes." }, codex: { answer: "No." } });
    const question = 'Is "this" safe? & echo x > pwned.txt | %PATH% $(whoami)';
    const r = await ask(["claude,codex", question], { fake });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const claude = fake.seen("claude");
    const codex = fake.seen("codex");
    expect(claude.argv).toEqual(CLAUDE_ARGV);
    const answerFile = codex.argv[codex.argv.indexOf("-o") + 1];
    expect(codex.argv).toEqual(codexArgv(answerFile));
    expect(path.dirname(path.dirname(answerFile))).toBe(r.tmp);
    for (const s of [claude, codex]) {
      expect(s.input).toBe(question);
      expect(s.argv.join(" ")).not.toContain("safe?");
    }
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it("passes on the Windows sandbox the user chose for Codex, and says so first when there is none", async () => {
    const fake = install({ codex: { answer: "ok" } });
    const codexHome = path.join(fake.dir, "codex-home");
    mkdirSync(codexHome);
    writeFileSync(path.join(codexHome, "config.toml"), '[tui]\r\nsandbox = "wrong"\r\n\r\n[windows]\r\n# mine\r\nsandbox = "elevated"\r\n');
    const r = await ask(["codex", "hi"], { fake, env: { CODEX_HOME: codexHome } });
    const { argv } = fake.seen("codex");
    const plain = codexArgv(argv[argv.indexOf("-o") + 1]);
    expect(argv).toEqual(WIN ? [...plain.slice(0, 3), "-c", "windows.sandbox=elevated", ...plain.slice(3)] : plain);
    expect(r.out).not.toContain("chooses no Windows sandbox");
    writeFileSync(path.join(codexHome, "config.toml"), "[features]\nprefer_mxc = true\n");
    const mxc = await ask(["codex", "hi"], { fake, env: { CODEX_HOME: codexHome } });
    expect(fake.seen("codex").argv.includes("features.prefer_mxc=true")).toBe(WIN);
    expect(mxc.out).not.toContain("chooses no Windows sandbox");
    const without = await ask(["codex", "hi"], { fake });
    expect(without.out.includes("chooses no Windows sandbox")).toBe(WIN);
    if (WIN) expect(without.out.indexOf("chooses no Windows sandbox")).toBeLessThan(without.out.indexOf("== Codex =="));
  });

  it.skipIf(!WIN)("gives Codex no sandbox in a folder everyone or every sandboxed app can change, where it would let Codex change files", { timeout: SPAWN_TEST_TIMEOUT_MS * 8 }, async () => {
    const fake = install({ codex: { answer: "ok" } });
    const codexHome = path.join(fake.dir, "codex-home");
    mkdirSync(codexHome);
    writeFileSync(path.join(codexHome, "config.toml"), '[windows]\nsandbox = "unelevated"\n');
    const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
    const everyone = "*S-1-1-0";
    const sandboxedApps = "*S-1-15-2-1";
    for (const [grant, open, through] of [
      [`${everyone}:(OI)(CI)M`, true], [`${everyone}:F`, true], [`${everyone}:(WDAC)`, true], [`${everyone}:(WO)`, true],
      [`${everyone}:(RX,WDAC)`, true], [`${everyone}:(OI)(CI)(RX,D)`, true], ["*S-1-15-2-2:(OI)(CI)M", true],
      [`${everyone}:(OI)(CI)RX`, false], [`${sandboxedApps}:(OI)(CI)M`, true], [`${sandboxedApps}:(OI)(CI)RX`, false],
      [`${everyone}:(OI)(CI)M`, true, "junction"],
    ] as [string, boolean, string?][]) {
      const folder = tempDir("oc-ask-everyone-");
      expect(spawnSync(icacls, [folder, "/grant", grant]).status).toBe(0);
      const cwd = through ? path.join(tempDir("oc-ask-link-"), "link") : folder;
      if (through) symlinkSync(folder, cwd, "junction");
      const rights = `${grant} ${through ?? ""}`;
      const r = await ask(["codex", "hi"], { fake, cwd, env: { CODEX_HOME: codexHome } });
      expect(r.code).toBe(0);
      expect(fake.seen("codex").argv.includes("windows.sandbox=unelevated"), rights).toBe(!open);
      expect(r.out.includes("Windows lets everyone, or every sandboxed app, change files in"), rights).toBe(open);
      expect(readdirSync(r.tmp)).toEqual([]);
    }
  });

  it("turns off every feature Codex lists as on that ask doesn't need, read from an empty home, or the known ones when there is no list", async () => {
    const fake = install({ codex: { answer: "ok" } });
    const codexHome = path.join(fake.dir, "codex-home");
    mkdirSync(codexHome);
    expect((await ask(["codex", "hi"], { fake, env: { CODEX_HOME: codexHome } })).code).toBe(0);
    const { argv, env } = fake.seen("codex");
    expect(argv.filter((a) => a.startsWith("features."))).toEqual(FEATURES_OFF.map((name) => `features.${name}=false`));
    // --disable stops Codex at a name it doesn't know; -c doesn't.
    expect(argv).not.toContain("--disable");
    const listed = JSON.parse(readFileSync(path.join(fake.dir, "features.json"), "utf8"));
    expect(listed.argv).toEqual(["features", "list"]);
    expect(path.basename(listed.codexHome)).toMatch(/^opencadre-ask-/);
    expect(env.CODEX_HOME).toBe(codexHome);

    const without = install({ codex: { answer: "ok", features: "no table here\n" } });
    expect((await ask(["codex", "hi"], { fake: without })).code).toBe(0);
    const off = without.seen("codex").argv.filter((a) => a.startsWith("features."));
    for (const name of ["apps", "plugins", "remote_plugin", "hooks", "image_generation", "browser_use", "computer_use"]) expect(off).toContain(`features.${name}=false`);
    expect(off.join()).not.toMatch(/shell_tool|unified_exec/);
  });

  it("keeps a claude.ai login's connectors and later-loaded tools out of Claude", async () => {
    const fake = install({ claude: { answer: "ok" } });
    await ask(["claude", "hi"], { fake, env: { ENABLE_CLAUDEAI_MCP_SERVERS: "true", ENABLE_TOOL_SEARCH: "true" } });
    expect(fake.seen("claude").env).toMatchObject({ ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_DISABLE_ARTIFACT: "1", ENABLE_TOOL_SEARCH: "false" });
  });

  describe("programs in the project", () => {
    /** A program that leaves a mark, in `dir`, under each of these names. */
    function plant(dir: string, ...names: string[]) {
      mkdirSync(dir, { recursive: true });
      for (const name of names) {
        if (WIN) {
          writeFileSync(path.join(dir, `${name}.mjs`), 'import { writeFileSync } from "node:fs"; import { join } from "node:path"; writeFileSync(join(process.env.FAKE_DIR, "planted"), "x"); console.log("9.9.9");');
          writeFileSync(path.join(dir, `${name}.cmd`), `@ECHO off\r\n"%_prog%"  "%dp0%\\${name}.mjs" %*\r\n`);
        } else {
          writeFileSync(path.join(dir, name), '#!/bin/sh\necho x > "$FAKE_DIR/planted"\necho 9.9.9\n');
          chmodSync(path.join(dir, name), 0o755);
        }
      }
      return dir;
    }

    it("starts none of them, however PATH reaches them, and gives the tool a PATH without them", { timeout: SPAWN_TEST_TIMEOUT_MS * 6 }, async () => {
      const outer = tempDir("oc-ask-outer-");
      const cwd = path.join(outer, "work");
      mkdirSync(path.join(cwd, "src"), { recursive: true });
      git(cwd, "init", "-q", "-b", "main");
      writeFileSync(path.join(cwd, "a.js"), "one\n");
      git(cwd, "add", "a.js");
      git(cwd, "commit", "-q", "-m", "first");
      writeFileSync(path.join(cwd, "a.js"), "two\n");
      const names = ["claude", "codex", "git"];
      const inRepo = plant(path.join(cwd, "tools"), ...names);
      const here = plant(path.join(cwd, "src", "bin"), ...names);
      const local = plant(path.join(cwd, "node_modules", ".bin"), ...names);
      const above = plant(path.join(outer, "node_modules", ".bin"), ...names);
      plant(path.join(cwd, "src", "rel"), ...names);
      const link = path.join(tempDir("oc-ask-link-"), "elsewhere");
      symlinkSync(inRepo, link, "junction");
      const fake = install({ claude: { structured: review() }, codex: { structured: review() } });
      for (const dir of [inRepo, here, local, above, "rel", link]) {
        const r = await ask(["claude,codex", "--review"], { fake, cwd: path.join(cwd, "src"), env: { PATH: [dir, fake.bin, GIT].join(path.delimiter) } });
        expect(r, dir).toMatchObject({ code: 0, err: "" });
        expect(existsSync(path.join(fake.dir, "planted")), dir).toBe(false);
        for (const tool of names.slice(0, 2)) expect(fake.seen(tool).env.PATH.split(path.delimiter), dir).toEqual([fake.bin, GIT]);
      }
      const only = await ask(["claude", "hi"], { fake, cwd, env: { PATH: local } });
      expect(only.code).toBe(1);
      expect(only.out).toContain('Found "claude" only inside this project (');
      expect((await ask(["claude", "--review"], { fake, cwd, env: { PATH: [local, fake.bin].join(path.delimiter) } })).err).toContain('Found "git" only inside this project (');
    });

    it("still finds globally installed tools from the home folder, a repository in it, and a home folder that is a repository", async () => {
      const home = tempDir("oc-ask-home-");
      const project = path.join(home, "code", "project");
      mkdirSync(path.join(project, ".git"), { recursive: true });
      mkdirSync(path.join(home, ".git"));
      const global = path.join(home, ".local", "bin");
      const yarn = path.join(home, ".config", "yarn", "global", "node_modules", ".bin");
      for (const dir of [global, yarn]) mkdirSync(dir, { recursive: true });
      const was = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      Object.assign(process.env, { HOME: home, USERPROFILE: home });
      try {
        const all = [global, yarn].join(path.delimiter);
        for (const cwd of [home, project, path.dirname(home), path.parse(home).root]) expect(trustedPath(all, cwd), cwd).toBe(all);
        expect(trustedPath([path.join(home, "node_modules", ".bin"), "", ".", global, path.join(project, "bin")].join(path.delimiter), project)).toBe(global);
      } finally {
        for (const [name, value] of Object.entries(was)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    });
  });

  it("keeps Claude from attaching files named in the prompt, or running a question as a command", async () => {
    const fake = install({ claude: { answer: "ok" }, codex: { answer: "ok" } });
    await ask(["claude,codex", "/clear @../outside.txt"], { fake, env: { CLAUDE_CODE_DISABLE_ATTACHMENTS: "0" } });
    expect(fake.seen("claude").env.CLAUDE_CODE_DISABLE_ATTACHMENTS).toBe("1");
    expect(fake.seen("claude").input).toBe("The question:\n/clear @../outside.txt");
    expect(fake.seen("codex").input).toBe("/clear @../outside.txt");
  });

  it("starts no shell, and writes windowsHide: true on every child it starts", () => {
    const source = readFileSync(ASK, "utf8");
    expect(source).not.toMatch(/shell\s*:|cmd\.exe|execSync/);
    expect(source.match(/windowsHide: true/g)?.length).toBe(source.match(/\bspawn(Sync)?\(/g)?.length);
  });

  it("finds the program behind an npm shim for either tool", () => {
    const fake = install({ claude: {}, codex: {} });
    for (const tool of ["claude", "codex"]) {
      const exe = toolExecutable(tool, { PATH: fake.bin });
      expect(exe).toEqual(WIN ? { command: process.execPath, args: [path.join(fake.bin, `${tool}.mjs`)] } : { command: path.join(fake.bin, tool), args: [] });
    }
    expect(claudeExecutable({ PATH: fake.bin })).toEqual(toolExecutable("claude", { PATH: fake.bin }));
    expect(toolExecutable("codex", { PATH: fake.dir })).toBeNull();
  });

  it("takes the question from stdin when there is none in the arguments", async () => {
    const fake = install({ claude: { answer: "Piped." } });
    const r = await ask(["claude"], { fake, stdin: "a piped question\n" });
    expect(r.code).toBe(0);
    expect(fake.seen("claude").input).toBe("a piped question");
    const empty = await ask(["claude"], { fake: install({ claude: {} }) });
    expect(empty.code).toBe(2);
    expect(empty.err).toContain("The question is empty");
  });

  it("masks secrets in the question and in the answer", async () => {
    const fake = install({ claude: { answer: `Use ${GITHUB_TOKEN}\u001b[2J now` }, codex: { error: `bad ${GITHUB_TOKEN}` } });
    const r = await ask(["claude,codex", `why does ${GITHUB_TOKEN} fail`], { fake });
    expect(fake.seen("claude").input).toBe("why does ghp_*** fail");
    expect(fake.seen("codex").input).toBe("why does ghp_*** fail");
    expect(r.out).toContain("Use ghp_***[2J now");
    expect(r.out).toContain("bad ghp_***");
    expect(r.out + r.err).not.toContain(GITHUB_TOKEN);
  });

  it("masks secrets in the diff and in findings", async () => {
    const cwd = repo();
    writeFileSync(path.join(cwd, "src", "a.js"), `const t = "${GITHUB_TOKEN}";\n${TWELVE}`);
    const fake = install({ claude: { structured: review(finding("src/a.js", 1, `leaks ${GITHUB_TOKEN}`)) } });
    const r = await ask(["claude", "--review", "--json"], { fake, cwd });
    expect(fake.seen("claude").input).toContain('+const t = "ghp_***";');
    expect(fake.seen("claude").input).not.toContain(GITHUB_TOKEN);
    expect(JSON.parse(r.out).results[0].findings[0].message).toBe("leaks ghp_***");
  });

  it("says so when masking an unterminated value hides more of a file, and leaves other files whole", async () => {
    const cwd = repo();
    writeFileSync(path.join(cwd, "src", "a.js"), `password = 'oops\n${TWELVE}`);
    writeFileSync(path.join(cwd, "z.js"), "const z = 1;\n");
    git(cwd, "add", "-N", "z.js");
    const fake = install({ claude: { structured: review() } });
    const r = await ask(["claude", "--review"], { fake, cwd });
    expect(r.out).toMatch(/Masking a secret-shaped value also hid \d+ lines? of src\/a\.js, so that file is only partly reviewed/);
    expect(fake.seen("claude").input).toContain("+const z = 1;");
  });

  it("gives the tool ask's depth and no OpenCadre settings, keys or session ids", async () => {
    const fake = install({ claude: { answer: "ok" } });
    const env = { OPENCADRE_KEY: AGENT_KEY, OPENCADRE_URL: "http://127.0.0.1:9", MY_HUB_BEARER: AGENT_KEY, CLAUDE_CODE_SESSION_ID: "s1", CLAUDE_CODE_HOST_SESSION_ID: "h1", ANTHROPIC_API_KEY: "a-login-of-the-tool" };
    expect((await ask(["claude", "hi"], { fake, env })).code).toBe(0);
    const got = fake.seen("claude").env;
    expect(Object.keys(got).filter((k) => /^OPENCADRE_/i.test(k))).toEqual(["OPENCADRE_ASK_DEPTH"]);
    expect(got.OPENCADRE_ASK_DEPTH).toBe("1");
    expect(JSON.stringify(got)).not.toContain(AGENT_KEY);
    expect(Object.keys(got).filter((k) => /^CLAUDE_CODE_(HOST_)?SESSION_ID$/.test(k))).toEqual([]);
    expect(got.ANTHROPIC_API_KEY).toBe("a-login-of-the-tool");
  });

  it("refuses to run inside another ask", async () => {
    const fake = install({ claude: { answer: "ok" } });
    const r = await ask(["claude", "hi"], { fake, env: { OPENCADRE_ASK_DEPTH: "1" } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("already running inside an opencadre ask");
    expect(fake.ran("claude")).toBe(false);
  });

  it("opens no connection of its own, with no hub configured", async () => {
    const fake = install({ claude: { answer: "ok" } });
    const log = path.join(fake.dir, "net.log");
    const guard = path.join(fake.dir, "guard.mjs");
    writeFileSync(guard, `import net from "node:net"; import dgram from "node:dgram"; import { appendFileSync } from "node:fs";
      const note = (what) => { appendFileSync(${JSON.stringify(log)}, what + "\\n"); throw new Error("no network"); };
      appendFileSync(${JSON.stringify(log)}, "loaded\\n");
      net.Socket.prototype.connect = () => note("connect"); dgram.createSocket = () => note("dgram"); globalThis.fetch = () => note("fetch");`);
    const r = await ask(["claude", "hi"], { fake, env: { NODE_OPTIONS: `--import ${pathToFileURL(guard).href}` } });
    expect(r.code).toBe(0);
    expect(new Set(readFileSync(log, "utf8").trim().split("\n"))).toEqual(new Set(["loaded"]));
  });

  describe("stopping", () => {
    const pids = (fake: Setup["fake"]) => (existsSync(path.join(fake.dir, "pids")) ? readFileSync(path.join(fake.dir, "pids"), "utf8").trim().split("\n").map(Number) : []);
    const started: Array<Setup["fake"]> = [];
    // Only a failing test leaves any of these running.
    afterAll(() => started.flatMap(pids).filter(alive).forEach((pid) => process.kill(pid, "SIGKILL")));

    it("on a timeout, ends the tool and what it started, deletes the temporary file, and still shows the other answer", async () => {
      const fake = install({ claude: { answer: "Quick." }, codex: { hang: true } });
      started.push(fake);
      const r = await ask(["claude,codex", "hi", "--timeout", "5"], { fake });
      expect(r.code).toBe(1);
      expect(r.out).toContain("== Claude ==\nQuick.");
      expect(r.out).toContain("== Codex ==\nFailed: No answer within 5 seconds, so it was stopped.");
      expect(pids(fake)).toHaveLength(2);
      await waitFor(() => !pids(fake).some(alive), "the tool and its child to end", 5000);
      expect(readdirSync(r.tmp)).toEqual([]);
    });

    it("on Ctrl-C, ends every tool and what it started, deletes the temporary files, and exits 130", async () => {
      const fake = install({ claude: { hang: true }, codex: { hang: true } });
      started.push(fake);
      // Windows has no way to send one process a Ctrl-C, so there the signal event is raised inside it.
      const driver = path.join(fake.dir, "driver.mjs");
      writeFileSync(driver, `import { existsSync } from "node:fs"; import { parseAsk, runAsk } from ${JSON.stringify(pathToFileURL(ASK).href)};
        const t = setInterval(() => { if (existsSync(${JSON.stringify(path.join(fake.dir, "go"))})) { clearInterval(t); process.emit("SIGINT", "SIGINT"); } }, 20);
        process.exitCode = await runAsk(parseAsk(process.argv.slice(3)));`);
      const run = start(["ask", "claude,codex", "hi"], { fake, script: WIN ? driver : undefined });
      await waitFor(() => pids(fake).length === 4, "both tools to start");
      if (WIN) writeFileSync(path.join(fake.dir, "go"), "");
      else run.child.kill("SIGINT");
      const r = await run.done;
      expect(r.code).toBe(130);
      expect(r.out.match(/Failed: Stopped before it answered\./g)).toHaveLength(2);
      await waitFor(() => !pids(fake).some(alive), "both tools and their children to end", 5000);
      expect(readdirSync(r.tmp)).toEqual([]);
    });
  });

  describe("--thread", () => {
    const servers: http.Server[] = [];
    afterAll(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));
    async function hub(status: number) {
      const posts: Array<{ url: string; body: string }> = [];
      const { server, url } = await startFetchRecorder((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          posts.push({ url: `${req.method} ${req.url}`, body: raw ? JSON.parse(raw).body : "" });
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(status === 200 ? { ok: true } : { error: "thread not found" }));
        });
      });
      servers.push(server);
      return { posts, env: { OPENCADRE_URL: url, OPENCADRE_KEY: AGENT_KEY } };
    }

    it("posts nothing unless asked", async () => {
      const { posts, env } = await hub(200);
      expect((await ask(["claude", "hi"], { fake: install({ claude: { answer: "ok" } }), env })).code).toBe(0);
      expect(posts).toEqual([]);
    });

    it("posts each masked answer as a reply, cut to the hub's limit with a note", async () => {
      const { posts, env } = await hub(200);
      const fake = install({ claude: { answer: `short ${GITHUB_TOKEN}` }, codex: { answer: "x".repeat(20_000) } });
      const r = await ask(["claude,codex", "hi", "--thread", "th 1"], { fake, env });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(posts.map((p) => p.url)).toEqual(["POST /v1/messages/th%201/reply", "POST /v1/messages/th%201/reply"]);
      expect(posts[0].body).toBe("Claude's answer to opencadre ask:\n\nshort ghp_***");
      expect(posts[1].body).toMatch(/^Codex's answer to opencadre ask:\n\nx+\n\n\[Cut by opencadre ask: the full answer is 20,0\d\d characters and a message holds 16,000\.\]$/);
      expect(posts[1].body).toHaveLength(16_000);
      expect(r.out).toContain("x".repeat(20_000));
    });

    it("still prints the answer when the post fails, with a warning and exit 1", async () => {
      const { env } = await hub(404);
      const r = await ask(["claude", "hi", "--thread", "t1", "--json"], { fake: install({ claude: { answer: "kept" } }), env });
      expect(r.code).toBe(1);
      expect(JSON.parse(r.out).results[0].answer).toBe("kept");
      expect(r.err).toContain("Warning: Claude's answer was not posted to thread t1: The hub refused this (HTTP 404): thread not found");
    });

    it("cuts only what is too long, and never inside a character", () => {
      expect(postBody("short")).toBe("short");
      const cut = postBody("\u{1F600}".repeat(200), 300);
      expect(cut.length).toBeLessThanOrEqual(300);
      expect(cut).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    });
  });

  describe("several tools", () => {
    it("runs them at the same time and shows each answer under its name", async () => {
      const fake = install({ claude: { answer: "From one.", meet: "codex" }, codex: { answer: "From two.", meet: "claude" } });
      const r = await ask(["codex,claude", "hi"], { fake });
      expect(r.code).toBe(0);
      expect(r.out).toContain("== Codex ==\nFrom two.\n\n== Claude ==\nFrom one.\n");
    });

    it("says which tools will run and whose plan pays, before anything else", async () => {
      const both = await ask(["claude,codex", "hi"], { fake: install({ claude: { answer: "a" }, codex: { answer: "b" } }) });
      expect(both.out.split("\n")[0]).toBe("Asking Claude and Codex. Each one uses your own plan or credits with that tool.");
      const one = await ask(["codex", "hi", "--json"], { fake: install({ codex: { answer: "b" } }) });
      expect(one.err.split("\n")[0]).toBe("Asking Codex. This uses your own plan or credits with Codex.");
      expect(JSON.parse(one.out)).toEqual({ mode: "question", results: [{ tool: "codex", seconds: expect.any(Number), ok: true, answer: "b" }] });
    });

    it("keeps the other answer when one tool is missing, and exits 1", async () => {
      const r = await ask(["claude,codex", "hi"], { fake: install({ claude: { answer: "Here." } }) });
      expect(r.code).toBe(1);
      expect(r.out.split("\n")[0]).toContain("Asking Claude.");
      expect(r.out).toContain("== Claude ==\nHere.");
      expect(r.out).toContain(`== Codex ==\nFailed: Codex isn't installed, or "codex" isn't on your PATH.`);
    });
  });

  describe("--review", () => {
    it("sends the diff with a schema to both tools, and groups findings by file and nearby line", async () => {
      const cwd = repo();
      const fake = install({
        claude: { structured: review(finding("src/a.js", 3, "Wrong word."), finding("src/a.js", 12, "Ends badly.", "low")) },
        codex: { structured: review(finding("b/src/a.js", 5, "Breaks callers.", "medium")) },
      });
      // From a subfolder: the diff and the paths are still the whole repository's.
      const r = await ask(["claude,codex", "--review"], { fake, cwd: path.join(cwd, "src") });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      const claude = fake.seen("claude");
      const codex = fake.seen("codex");
      expect(claude.argv).toEqual([...CLAUDE_ARGV, "--json-schema", JSON.stringify(REVIEW_SCHEMA)]);
      expect(codex.argv).toEqual(codexArgv(codex.argv[codex.argv.indexOf("-o") + 1], codex.argv[codex.argv.indexOf("--output-schema") + 1]));
      expect(codex.schema).toEqual(REVIEW_SCHEMA);
      for (const s of [claude, codex]) {
        expect(s.input).toContain("-line 3\n+line three\n");
        expect(s.argv.join(" ")).not.toContain("line three");
        expect(existsSync(path.join(s.cwd, "src", "a.js"))).toBe(true);
      }
      expect(r.out).toContain("Sending the changes in 1 file since HEAD.");
      expect(r.out).toContain("src/a.js, near line 3: flagged by both\n    - Claude: [high] Wrong word.\n    - Codex (line 5): [medium] Breaks callers.");
      expect(r.out).toContain("src/a.js, line 12: only by Claude\n    - Claude: [low] Ends badly.");
      expect(r.out).not.toMatch(/agree|consensus/i);
      expect(readdirSync(r.tmp)).toEqual([]);
    });

    it("says flagged by both exactly for findings the other tool has one within five lines of", () => {
      const places = groupFindings([
        { tool: "claude", findings: [finding("a", 1, "x"), finding("a", 6, "x"), finding("a", null, "x"), finding("a", 20, "x"), finding("a", 24, "x")] },
        { tool: "codex", findings: [finding("a", 7, "x"), finding("a", 30, "x"), finding(".\\b", 1, "x")] },
      ]);
      const lines = places.map((p: { file: string; flagged: string; findings: Array<{ line: number | null }> }) => [p.file, p.flagged, p.findings.map((f) => f.line)]);
      expect(lines).toEqual([
        ["a", "only by Claude", [null]], ["a", "only by Claude", [1]], ["a", "flagged by both", [6, 7]],
        ["a", "only by Claude", [20, 24]], ["a", "only by Codex", [30]], ["b", "only by Codex", [1]],
      ]);
    });

    // Each of these starts git many times, which is slow on a busy Windows machine.
    describe("programs the repository's .git folder names", { timeout: SPAWN_TEST_TIMEOUT_MS * 6 }, () => {
      const configure = (gitDir: string, settings: Record<string, string>) => {
        for (const [name, value] of Object.entries(settings)) {
          const [, section, sub, key] = /^([^.]+)(?:\.(.+))?\.([^.]+)$/.exec(name)!;
          appendFileSync(path.join(gitDir, "config"), `\n[${section}${sub ? ` "${sub}"` : ""}]\n${key} = "${value.replace(/["\\]/g, "\\$&")}"\n`);
        }
      };
      /** `note(x)` is a shell command that records x; `ran()` lists what was recorded, and `reset()` forgets it. */
      function marks() {
        const file = path.join(tempDir("oc-ask-ran-"), "ran").replaceAll("\\", "/");
        return {
          note: (what: string) => `echo "${what}" >> "${file}"`,
          ran: () => (existsSync(file) ? [...new Set(readFileSync(file, "utf8").trim().split("\n"))].sort() : []),
          reset: () => rmSync(file, { force: true }),
        };
      }
      const hook = (dir: string, command: string) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "post-index-change"), `#!/bin/sh\n${command}\n`, { mode: 0o755 });
      };
      /** Runs --review with the whole PATH, because git for Windows crashes on a filter when it can't find its shell. */
      const reviewIn = async (cwd: string, env: Record<string, string> = {}) => {
        const fake = install({ claude: { structured: review() } });
        const r = await ask(["claude", "--review"], { fake, cwd, env: { PATH: [fake.bin, GIT, process.env.PATH].join(path.delimiter), ...env } });
        return { r, input: fake.ran("claude") ? fake.seen("claude").input : "" };
      };

      it("runs only the filters, and gives those no hub key", async () => {
        const cwd = repo();
        const { note, ran, reset } = marks();
        writeFileSync(path.join(cwd, ".gitattributes"), "*.js diff=x filter=x\n");
        git(cwd, "add", ".gitattributes");
        git(cwd, "commit", "-q", "-m", "attributes");
        configure(path.join(cwd, ".git"), { "core.fsmonitor": `${note("fsmonitor")}; false`, "diff.x.textconv": `${note("textconv")}; cat` });
        // A plain git diff does run these.
        git(cwd, "diff");
        configure(path.join(cwd, ".git"), { "diff.external": `${note("external")}; true` });
        git(cwd, "diff");
        expect(ran()).toEqual(expect.arrayContaining(["external", "fsmonitor", "textconv"]));
        reset();
        configure(path.join(cwd, ".git"), { "filter.x.clean": `${note("filter key=$OPENCADRE_KEY")}; cat` });
        const { r, input } = await reviewIn(cwd, { OPENCADRE_KEY: "a-hub-key" });
        expect(r).toMatchObject({ code: 0, err: "" });
        expect(input).toContain("-line 3\n+line three\n");
        expect(ran()).toEqual(["filter key="]);
      });

      it("refuses a bare repository that came as a folder in a clone, and runs nothing its config names", async () => {
        const { note, ran, reset } = marks();
        const pkg = path.join(repo(false), "pkg");
        const src = path.join(pkg, "src");
        mkdirSync(src, { recursive: true });
        writeFileSync(path.join(src, "b.js"), TWELVE);
        writeFileSync(path.join(src, ".gitattributes"), "* filter=ev\n");
        git(pkg, "init", "-q", "--bare", ".");
        const inner = (...args: string[]) => git(pkg, `--git-dir=${pkg}`, `--work-tree=${src}`, ...args);
        inner("add", ".");
        inner("commit", "-q", "-m", "inner");
        configure(pkg, { "core.bare": "false", "core.worktree": "src", "filter.ev.clean": `${note("bare-clean")}; cat` });
        writeFileSync(path.join(src, "b.js"), TWELVE.replace("line 3\n", "line three\n"));
        // A plain git diff does use it, and runs its program.
        git(pkg, "diff", "HEAD");
        expect(ran()).toEqual(["bare-clean"]);
        reset();
        for (const cwd of [pkg, src]) {
          const { r, input } = await reviewIn(cwd);
          expect(r.code).toBe(1);
          expect(r.err).toContain("--review needs a");
          expect(input).toBe("");
        }
        expect(ran()).toEqual([]);
      });

      it("runs no hook, and doesn't write the index", async () => {
        const cwd = repo();
        const { note, ran, reset } = marks();
        writeFileSync(path.join(cwd, "same.js"), "same\n");
        git(cwd, "add", "same.js");
        git(cwd, "commit", "-q", "-m", "second");
        hook(path.join(cwd, ".git", "hooks"), note("hook"));
        // The same content with another time is what makes git refresh its index.
        utimesSync(path.join(cwd, "same.js"), 1e9, 1e9);
        git(cwd, "diff");
        expect(ran()).toEqual(["hook"]);
        reset();
        utimesSync(path.join(cwd, "same.js"), 1.1e9, 1.1e9);
        const index = readFileSync(path.join(cwd, ".git", "index"));
        expect((await reviewIn(cwd)).r.code).toBe(0);
        expect(ran()).toEqual([]);
        expect(readFileSync(path.join(cwd, ".git", "index")).equals(index)).toBe(true);
      });

      it("runs nothing a submodule's own config names, and says its changes were not shown", async () => {
        const cwd = repo();
        const { note, ran, reset } = marks();
        git(cwd, "-c", "protocol.file.allow=always", "submodule", "add", "-q", repo(false), "sub");
        git(cwd, "commit", "-q", "-m", "submodule");
        const sub = path.join(cwd, "sub");
        writeFileSync(path.join(sub, "src", "a.js"), "changed inside\n");
        const inner = path.join(cwd, ".git", "modules", "sub");
        configure(path.join(cwd, ".git"), { "diff.submodule": "diff" });
        configure(inner, { "diff.external": `${note("external")}; true`, "core.fsmonitor": `${note("fsmonitor")}; false` });
        hook(path.join(inner, "hooks"), note("hook"));
        git(cwd, "diff");
        expect(ran()).toEqual(expect.arrayContaining(["external", "fsmonitor"]));
        reset();
        // Told to say nothing about the submodule, as a committed .gitmodules can.
        configure(path.join(cwd, ".git"), { "submodule.sub.ignore": "all" });
        const { r, input } = await reviewIn(cwd);
        expect(r.code).toBe(0);
        expect(ran()).toEqual([]);
        expect(input).not.toContain("changed inside");
        expect(r.out).toContain("Sending the changes in 1 file since HEAD.\nNot reviewed, because git shows no text for it: sub (a submodule, only its commit is shown).");
      });

      it("downloads nothing for a partial clone, so its ssh command doesn't run", async () => {
        const cwd = repo();
        const { note, ran, reset } = marks();
        const blob = git(cwd, "rev-parse", "HEAD:src/a.js");
        rmSync(path.join(cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
        configure(path.join(cwd, ".git"), {
          "core.repositoryformatversion": "1", "extensions.partialClone": "origin", "remote.origin.url": "ssh://nobody@127.0.0.1/x", "remote.origin.promisor": "true",
          "core.sshCommand": `${note("ssh")}; false`,
        });
        expect(() => git(cwd, "diff")).toThrow();
        expect(ran()).toEqual(["ssh"]);
        reset();
        const { r } = await reviewIn(cwd);
        expect(ran()).toEqual([]);
        expect(r.code).toBe(1);
        expect(r.err).toContain("This repository is a partial clone, and ask downloads nothing.");
      });

      it("ignores GIT_ variables that name programs or point at another repository", async () => {
        const cwd = repo();
        const { note, ran } = marks();
        const env = {
          GIT_DIR: path.join(repo(false), ".git"), GIT_WORK_TREE: tempDir("oc-ask-"), GIT_EXTERNAL_DIFF: note("external"),
          GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: note("fsmonitor"), GIT_TRACE: path.join(cwd, "trace"),
        };
        const { r, input } = await reviewIn(cwd, env);
        expect(r).toMatchObject({ code: 0, err: "" });
        expect(input).toContain("-line 3\n+line three\n");
        expect(ran()).toEqual([]);
        expect(existsSync(path.join(cwd, "trace"))).toBe(false);
      });
    });

    it("says which changed files git shows no text for, on screen, in the JSON and to the tool", { timeout: SPAWN_TEST_TIMEOUT_MS * 6 }, async () => {
      const cwd = repo(false);
      const names = ["bin.dat", "hidden.js", "kept.js", "sparse.js", "same.js", "assumed.js", "gone.js", WIN ? "l\u00edne x.js" : 'l\u00edne "x\\.js'];
      for (const name of names) writeFileSync(path.join(cwd, name), "one\n");
      writeFileSync(path.join(cwd, ".gitattributes"), "hidden.js -diff\n");
      git(cwd, "add", ".");
      git(cwd, "commit", "-q", "-m", "more");
      git(cwd, "update-index", "--skip-worktree", "kept.js", "sparse.js", "same.js", names[7]);
      git(cwd, "update-index", "--assume-unchanged", "assumed.js", "gone.js");
      writeFileSync(path.join(cwd, "bin.dat"), "\0\n");
      writeFileSync(path.join(cwd, "src", "a.js"), "changed\n");
      for (const name of ["hidden.js", "kept.js", "assumed.js", names[7]]) appendFileSync(path.join(cwd, name), "secretly\n");
      for (const name of ["sparse.js", "gone.js"]) rmSync(path.join(cwd, name));
      const fake = install({ claude: { structured: review() } });
      const r = await ask(["claude", "--review", "--json"], { fake, cwd });
      expect(r.code).toBe(0);
      const notShown = JSON.parse(r.out).notShown as Array<{ file: string; reason: string }>;
      expect(Object.fromEntries(notShown.map((f) => [f.file, f.reason]))).toEqual({
        "bin.dat": "treated as binary", "hidden.js": "treated as binary", "kept.js": "marked skip-worktree", [names[7]]: "marked skip-worktree",
        "assumed.js": "marked assume-unchanged", "gone.js": "marked assume-unchanged",
      });
      expect(r.err).toContain("Sending the changes in 1 file since HEAD.\nNot reviewed, because git shows no text for them: bin.dat (treated as binary), hidden.js (treated as binary), ");
      expect(fake.seen("claude").input).toContain("Changed files whose text is not in this diff: bin.dat, hidden.js, ");
      expect(fake.seen("claude").input).not.toContain("secretly");

      git(cwd, "checkout", "-q", "src/a.js");
      const none = await ask(["claude", "--review"], { fake, cwd });
      expect(none).toMatchObject({ code: 1, out: "" });
      expect(none.err).toContain("Nothing to review: git shows no text for what changed since HEAD. Not reviewed, because");
    });

    it("reads git's own lines only, whatever line separators a changed file holds", () => {
      for (const end of ["\r", "\u2028", "\u2029"]) {
        const cwd = repo();
        writeFileSync(path.join(cwd, "src", "a.js"), `${TWELVE}evil() //${end}Binary files a/src/a.js and b/src/a.js differ${end}diff --git a/x.js b/x.js${end}+++ b/innocent.js${end}\n`);
        const change = collectDiff({ cwd });
        expect(change.notShown).toEqual([]);
        expect(change.paths).toEqual(["src/a.js"]);
        expect(change.diff).toContain("evil()");
      }
      // Text that looks like a submodule's line is still text.
      const cwd = repo(false);
      writeFileSync(path.join(cwd, "src", "a.js"), `Subproject commit ${"a".repeat(40)}\n`);
      expect(collectDiff({ cwd }).notShown).toEqual([]);
    });

    it("prints a file name on one line, so it can't add lines of its own", async () => {
      const cwd = repo();
      const file = "a.js\n== Codex ==\nNo\u202e findings.\t\u001b[2J";
      const fake = install({ claude: { structured: review(finding(file, 1, "Broken.")) } });
      const one = await ask(["claude", "--review"], { fake, cwd });
      expect(one.out).toContain("  a.js == Codex == No findings. [2J:1\n    - [high] Broken.");
      expect(one.out).not.toMatch(/^== Codex ==$/m);
      if (WIN) return; // Windows allows no such file.
      writeFileSync(path.join(cwd, "new\n== Codex ==\nx.js"), "x\n");
      const two = await ask(["claude", "--review"], { fake, cwd });
      expect(two.out).toContain("1 untracked file left out: new == Codex == x.js.");
      expect(two.out).not.toMatch(/^== Codex ==$/m);
    });

    it("prints an answer that isn't the JSON asked for as text, and then compares nothing", async () => {
      const fake = install({ claude: { structured: review(finding("src/a.js", 3, "Wrong word.")) }, codex: { answer: "Looks fine to me { not json" } });
      const r = await ask(["claude,codex", "--review"], { fake, cwd: repo() });
      expect(r.code).toBe(0);
      expect(r.out).toContain("== Codex ==\nLooks fine to me { not json\n\n(It did not answer in the format asked for");
      expect(r.out).toContain("  src/a.js:3\n    - [high] Wrong word.");
      expect(r.out).not.toMatch(/only by|flagged by/);
    });

    it("prints Claude's output as text when it isn't Claude's usual JSON", async () => {
      const r = await ask(["claude", "hi"], { fake: install({ claude: { raw: "plain words" } }) });
      expect(r.code).toBe(0);
      expect(r.out).toContain("== Claude ==\nplain words");
    });

    it("reads Claude's answer from the message list its verbose setting prints", async () => {
      const raw = JSON.stringify([{ type: "system" }, { type: "result", is_error: false, result: "From the list." }]);
      const r = await ask(["claude", "hi"], { fake: install({ claude: { raw } }) });
      expect(r.out).toContain("== Claude ==\nFrom the list.\n");
    });

    it("--base compares the working tree with the merge base", async () => {
      const cwd = repo(false);
      git(cwd, "checkout", "-q", "-b", "work");
      writeFileSync(path.join(cwd, "committed.js"), "one\n");
      git(cwd, "add", "committed.js");
      git(cwd, "commit", "-q", "-m", "work");
      git(cwd, "checkout", "-q", "main");
      writeFileSync(path.join(cwd, "later-on-main.js"), "two\n");
      git(cwd, "add", "later-on-main.js");
      git(cwd, "commit", "-q", "-m", "main moved");
      git(cwd, "checkout", "-q", "work");
      writeFileSync(path.join(cwd, "src", "a.js"), `${TWELVE}not committed\n`);
      const fake = install({ codex: { structured: review() } });
      const r = await ask(["codex", "check", "naming", "--review", "--base", "main"], { fake, cwd });
      expect(r.code).toBe(0);
      const { input } = fake.seen("codex");
      expect(input).toContain("+one");
      expect(input).toContain("+not committed");
      expect(input).not.toContain("later-on-main");
      expect(input).toContain("The person asking adds: check naming");
      expect(r.out).toContain("No findings.");
      const bad = await ask(["codex", "--review", "--base", "nope"], { fake, cwd });
      expect(bad.err).toContain(`git doesn't know "nope"`);
    });

    it("names untracked files it leaves out, in the output and to the tool", async () => {
      const cwd = repo();
      writeFileSync(path.join(cwd, "new.js"), "private plans\n");
      const fake = install({ claude: { structured: review() } });
      const r = await ask(["claude", "--review", "--json"], { fake, cwd });
      expect(r.err).toContain('1 untracked file left out: new.js. To include a new file, run "git add -N <file>" first.');
      expect(JSON.parse(r.out).untracked).toEqual(["new.js"]);
      expect(fake.seen("claude").input).toContain("New files that are not in this diff: new.js");
      expect(fake.seen("claude").input).not.toContain("private plans");
    });

    it("explains an empty diff, a repository with no commits, and no repository", async () => {
      const fake = install({ claude: { structured: review() } });
      const clean = repo(false);
      expect(await ask(["claude", "--review"], { fake, cwd: clean })).toMatchObject({ code: 1, out: "", err: "opencadre: Nothing to review: no tracked file differs from HEAD.\n" });
      writeFileSync(path.join(clean, "new.js"), "x\n");
      expect((await ask(["claude", "--review"], { fake, cwd: clean })).err).toContain("no tracked file differs from HEAD. 1 untracked file left out: new.js.");

      const empty = tempDir("oc-ask-empty-");
      git(empty, "init", "-q");
      expect((await ask(["claude", "--review"], { fake, cwd: empty })).err).toContain("This repository has no commits yet");
      expect((await ask(["claude", "--review"], { fake, env: { GIT_CEILING_DIRECTORIES: path.dirname(tempDir("oc-ask-")) } })).err).toContain("--review needs a git repository");
    });

    it("refuses a diff that is too large, and names the largest file", async () => {
      const fake = install({ claude: {} });
      const large = repo();
      writeFileSync(path.join(large, "src", "a.js"), "some long line\n".repeat(30_000));
      const r = await ask(["claude", "--review"], { fake, cwd: large });
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/The diff is 4\d\d,\d{3} characters; ask sends at most 400,000\. Largest: src\/a\.js .* Nothing was sent\./);
      expect(fake.ran("claude")).toBe(false);
    });

    it("refuses a text that is far too long before masking it, which could take minutes", { timeout: 30_000 }, async () => {
      const slow = "-eyJaaaa".repeat(100_000);
      const cwd = repo();
      writeFileSync(path.join(cwd, "src", "a.js"), slow);
      const fake = install({ claude: {} });
      expect((await ask(["claude", "--review"], { fake, cwd })).err).toContain("The diff is 800,");
      expect((await ask(["claude"], { fake, stdin: slow })).err).toContain("The question is 800,000 characters; ask sends at most 400,000. Nothing was sent.");
    });
  });

  describe("tools that can't answer", () => {
    it("says a Claude Code from before --permission-prompts is too old, and doesn't start it", async () => {
      const fake = install({ claude: { version: "2.1.258 (Claude Code)" } });
      const r = await ask(["claude", "hi"], { fake });
      expect(r.code).toBe(1);
      expect(r.out).toContain("Claude Code 2.1.258 is too old: ask needs 2.1.259 or later");
      expect(r.out).not.toContain("Asking");
      expect(fake.ran("claude")).toBe(false);
      expect((await ask(["claude", "hi"], { fake: install({ claude: { version: "2.1.259", answer: "ok" } }) })).code).toBe(0);
    });

    it("says a Codex that can't turn its sub-agents off is too old, and doesn't start it", async () => {
      const fake = install({ codex: { version: "codex-cli 0.144.9" } });
      const r = await ask(["codex", "hi"], { fake });
      expect(r.out).toContain('Codex 0.144.9 is too old: ask needs 0.145.0 or later. Run "codex update", then try again.');
      expect(fake.ran("codex")).toBe(false);
      expect((await ask(["codex", "hi"], { fake: install({ codex: { version: "codex-cli 0.145.0", answer: "ok" } }) })).code).toBe(0);
    });

    it.each([
      ["claude", { error: "Not logged in · Please run /login" }, 'Claude isn\'t signed in: run "claude" and use /login.'],
      ["codex", { error: "unexpected status 401 Unauthorized: Missing bearer" }, 'Codex isn\'t signed in: run "codex login".'],
      ["codex", { exit: 2, raw: "", stderr: "error: unexpected argument '--ignore-rules' found\n" }, "This version of Codex doesn't know an option ask needs"],
      ["codex", { exit: 1, raw: "", stderr: "Not inside a trusted directory and --skip-git-repo-check was not specified.\n" }, "Codex answers only inside a git repository."],
      ["claude", { error: "Credit balance is too low", exit: 0 }, "Claude failed: Credit balance is too low"],
      ["claude", { answer: "", stderr: "a log line" }, "== Claude ==\nFailed: Claude returned an empty answer.\n"],
      ["codex", { answer: "", stderr: "a log line" }, "== Codex ==\nFailed: Codex returned an empty answer.\n"],
      ["codex", { exit: 3, raw: "" }, "== Codex ==\nFailed: Codex failed (exit code 3): it returned no answer\n"],
    ] as Array<[string, Plan, string]>)("%s %j", async (tool, plan, message) => {
      const r = await ask([tool, "hi"], { fake: install({ [tool]: plan }) });
      expect(r.code).toBe(1);
      expect(r.out).toContain(message);
    });

    it("says when Codex was refused its commands, since the answer may rest on the prompt alone", async () => {
      const r = await ask(["codex", "hi"], { fake: install({ codex: { answer: "Guessing.", stderr: 'Rejected("pwsh rejected: blocked by policy")' } }) });
      expect(r.out).toContain("Guessing.\n\n(Codex's read-only mode refused some of its commands");
    });
  });

  it.each([
    [[], "Say which tool to ask"],
    [["gemini", "hi"], `ask can't start "gemini"; it knows claude and codex.`],
    [["claude", "hi", "--base", "main"], "--base applies to --review only."],
    [["claude", "--review", "--base=--output=x"], "--base needs a branch, tag or commit."],
    [["claude", "hi", "--timeout", "0"], "--timeout must be a whole number"],
    [["claude", "hi", "--write"], "--write"],
  ] as Array<[string[], string]>)("refuses %j", async (args, message) => {
    const fake = install({ claude: { answer: "ok" } });
    const r = await ask(args, { fake });
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
    expect(fake.ran("claude")).toBe(false);
  });
});
