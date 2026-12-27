#!/usr/bin/env node
// Which instruction files reach the model? Runs the real Claude Code and Codex programs against a local server that
// stands in for the model and looks for a marker word from each file. Made-up keys, empty user configuration, a new
// Git repository per case: nothing is sent to a vendor's model, and your own settings are not read.
//
//   node run.mjs <claude program>[,<another version>] <codex program> [case text]
//
// Pass "-" to skip a tool, and a case text such as "subfolder" to run only the cases whose name contains it. Results are printed and saved under ./runs. Run it outside any folder with an AGENTS.md or
// CLAUDE.md of its own above it.
import http from "node:http";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const [claudePrograms, codexProgram, only = ""] = process.argv.slice(2);
if (!claudePrograms || !codexProgram) {
  console.error("usage: node run.mjs <claude program>[,<another version>] <codex program> [case text]   (\"-\" skips a tool)");
  process.exit(1);
}

const AGENTS = "Project rule MARK_AGENTS: use tabs.\n";
const CLAUDE = "Project rule MARK_CLAUDE: use spaces.\n";
const NAMES = { MARK_AGENTS: "AGENTS.md", MARK_CLAUDE: "CLAUDE.md", MARK_LOCAL: "CLAUDE.local.md", MARK_OVERRIDE: "AGENTS.override.md" };

/** Each case: the files in the project, and the folder the tool starts in (the project root unless named). */
const CASES = [
  { name: "AGENTS.md only", files: { "AGENTS.md": AGENTS } },
  { name: "CLAUDE.md only", files: { "CLAUDE.md": CLAUDE } },
  { name: "both files", files: { "AGENTS.md": AGENTS, "CLAUDE.md": CLAUDE } },
  { name: "both, CLAUDE.md imports @AGENTS.md", files: { "AGENTS.md": AGENTS, "CLAUDE.md": `@AGENTS.md\n\n${CLAUDE}` } },
  { name: "AGENTS.md and CLAUDE.local.md", files: { "AGENTS.md": AGENTS, "CLAUDE.local.md": "My rule MARK_LOCAL.\n" } },
  { name: "AGENTS.md and AGENTS.override.md", files: { "AGENTS.md": AGENTS, "AGENTS.override.md": "Rule MARK_OVERRIDE.\n" } },
  { name: "root AGENTS.md, started in an empty subfolder", start: "sub", files: { "AGENTS.md": AGENTS, "sub/x.txt": "x\n" } },
  { name: "root AGENTS.md, started in a subfolder with CLAUDE.md", start: "sub", files: { "AGENTS.md": AGENTS, "sub/CLAUDE.md": CLAUDE } },
  { name: "root CLAUDE.md, started in a subfolder with AGENTS.md", start: "sub", files: { "CLAUDE.md": CLAUDE, "sub/AGENTS.md": AGENTS } },
];
const named = (name) => CASES.find((c) => c.name === name);

const ROOT = path.resolve("runs", new Date().toISOString().replace(/[:.]/g, "-"));
// The parent's own agent settings and keys are removed, so each tool sees only what this script gives it.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC_|CODEX_|OPENAI_|OPENCADRE_|MCP_)/i.test(k)));

/** A local server that answers one short turn in the tool's own format and notes which markers it was sent. */
function fakeModel(tool) {
  const seen = new Set();
  let requests = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method !== "POST" || !/\/(messages|responses)(\?|$)/.test(req.url)) {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end("{}");
      }
      requests++;
      for (const mark of Object.keys(NAMES)) if (body.includes(mark)) seen.add(mark);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (data) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
      if (tool === "claude") {
        send({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
        send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } });
        send({ type: "content_block_stop", index: 0 });
        send({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
        send({ type: "message_stop" });
      } else {
        send({ type: "response.created", response: { id: "r" } });
        send({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "i", role: "assistant", content: [{ type: "output_text", text: "ok" }] } });
        send({ type: "response.completed", response: { id: "r", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      }
      res.end();
    });
  });
  return new Promise((ready) => server.listen(0, "127.0.0.1", () => ready({ server, seen, port: server.address().port, requests: () => requests })));
}

function run(program, args, options) {
  return new Promise((done) => {
    const child = spawn(program, args, { ...options, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 45_000);
    child.on("error", (err) => { clearTimeout(timer); done({ exit: -1, stderr: String(err) }); });
    child.on("exit", (exit) => { clearTimeout(timer); done({ exit, stderr }); });
  });
}

let count = 0;
async function measure(tool, program, version, testCase, extra = {}) {
  const dir = path.join(ROOT, `case-${++count}`);
  const project = path.join(dir, "project"), home = path.join(dir, "home"), tmp = path.join(dir, "tmp");
  for (const d of [project, home, tmp]) mkdirSync(d, { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  for (const [file, text] of Object.entries(testCase.files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  const model = await fakeModel(tool);
  const url = `http://127.0.0.1:${model.port}`;
  const env = { ...cleanEnv, TEMP: tmp, TMP: tmp, TMPDIR: tmp, ...extra.env };
  let args;
  if (tool === "claude") {
    Object.assign(env, { CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "made-up-key", DISABLE_AUTOUPDATER: "1" });
    args = ["-p", "hello", "--strict-mcp-config"];
    if (extra.settings) {
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify(extra.settings));
      args.push("--settings", path.join(dir, "settings.json"));
    }
  } else {
    const trusted = process.platform === "win32" ? project.toLowerCase() : project;
    writeFileSync(path.join(home, "config.toml"), `model = "made-up"\nmodel_provider = "local"\napproval_policy = "never"\nsandbox_mode = "read-only"\n${extra.toml ?? ""}\n[model_providers.local]\nname = "local"\nbase_url = "${url}/v1"\nenv_key = "LOCAL_KEY"\nwire_api = "responses"\n\n[projects.'${trusted}']\ntrust_level = "trusted"\n`);
    Object.assign(env, { CODEX_HOME: home, LOCAL_KEY: "made-up-key" });
    args = ["exec", "--json", "hello"];
  }
  // Claude Code's docs say AGENTS.md support can start with the second session after an upgrade, so record the second.
  let result;
  for (let i = 0; i < (tool === "claude" ? 2 : 1); i++) {
    model.seen.clear();
    result = await run(program, args, { cwd: path.join(project, testCase.start ?? ""), env });
  }
  model.server.close();
  return {
    version, case: testCase.name + (extra.label ? ` (${extra.label})` : ""),
    received: [...model.seen].map((m) => NAMES[m]).sort(), modelRequests: model.requests(), exit: result.exit,
    ...(result.exit ? { stderr: result.stderr.slice(0, 300) } : {}),
  };
}

const jobs = [];
const CHOSEN = CASES.filter((c) => c.name.includes(only));
const versionOf = (program) => execFileSync(program, ["--version"], { encoding: "utf8" }).trim();
for (const program of claudePrograms === "-" ? [] : claudePrograms.split(",")) {
  const version = `Claude Code ${versionOf(program).split(" ")[0]}`;
  for (const c of CHOSEN) jobs.push(() => measure("claude", program, version, c));
  if (only) continue; // the settings cases belong to a full run
  jobs.push(() => measure("claude", program, version, named("AGENTS.md only"), { label: "telemetry off", env: { DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } }));
  for (const plugin of ["agents-md@builtin", "cc-plugin-agents-md@builtin"]) {
    jobs.push(() => measure("claude", program, version, named("both files"), { label: `read-both setting under ${plugin}`, settings: { pluginConfigs: { [plugin]: { options: { instructionFiles: "claude-md-and-agents-md" } } } } }));
  }
}
if (codexProgram !== "-") {
  const version = `Codex CLI ${versionOf(codexProgram).split(" ").pop()}`;
  for (const c of CHOSEN) jobs.push(() => measure("codex", codexProgram, version, c));
  if (!only) jobs.push(() => measure("codex", codexProgram, version, named("CLAUDE.md only"), { label: "CLAUDE.md as a fallback filename", toml: 'project_doc_fallback_filenames = ["CLAUDE.md"]' }));
}

mkdirSync(ROOT, { recursive: true });
const results = [];
await Promise.all(Array.from({ length: 4 }, async () => { while (jobs.length) { results.push(await jobs.shift()()); console.error(`${results.length} done`); } }));
results.sort((a, b) => `${a.version}|${a.case}`.localeCompare(`${b.version}|${b.case}`));
writeFileSync(path.join(ROOT, "results.json"), JSON.stringify(results, null, 1) + "\n");
for (const r of results) console.log(`| ${r.version} | ${r.case} | ${r.received.join(", ") || "nothing"} |${r.exit || !r.modelRequests ? ` FAILED exit=${r.exit} requests=${r.modelRequests} ${r.stderr ?? ""}` : ""}`);
console.log(`${results.length} runs, saved in ${ROOT}`);
