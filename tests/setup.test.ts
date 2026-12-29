// First-run setup (scripts/setup.mjs), the part of `npx opencadre` that comes after the hub starts, against a real hub.
// The connect command is a stand-in where a case is about what setup decides, and the repo's own CLI where it is about
// what connecting really did. Neither downloads the npm package a hub serves.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { childEnv as cliEnv, CLI, runNode, startHub } from "./helpers/device-hub.js";
import { tmpDir } from "./helpers/tmp.js";
import { childEnv, firstRun, npxScript, prompter, runConnect, typedFolder } from "../scripts/setup.mjs";

const ADMIN = "test-admin-token-for-setup";
const ENV = ["OPENCADRE_ADMIN_TOKEN", "SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "OPENCADRE_PUBLIC_APP_URL", "PATH", "CODEX_HOME", "XDG_CONFIG_HOME", "OPENCADRE_BILLING"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let hub: Awaited<ReturnType<typeof startHub>>;
let people = 0;
let email = "";

beforeAll(async () => {
  hub = await startHub();
  for (const k of ENV) delete process.env[k]; // OPENCADRE_BILLING too: the suite sells plans, a self-hosted hub does not
  process.env.OPENCADRE_ADMIN_TOKEN = ADMIN;
  process.env.PATH = ""; // the machine's own AI tools must not be found
}, 120_000); // loading the hub from source is slow when other suites share the disk
afterAll(async () => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await hub.close();
});
vi.setConfig({ testTimeout: 60_000 }); // these start processes and write to disk, which a busy disk can hold up for seconds
beforeEach(() => { email = `person${++people}@example.test`; });

const link = async () => {
  const res = await fetch(`${hub.url}/v1/admin/sign-in-links`, {
    method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ email }),
  });
  const { url } = await res.json() as { url: string };
  return `${hub.url}${new URL(url).pathname}${new URL(url).search}`;
};

/** What the hub holds for this person, read the way the console reads it. */
async function state() {
  const opened = await fetch(await link(), { redirect: "manual" });
  const cookie = opened.headers.getSetCookie().find((c) => c.startsWith("oc_session="))!.split(";")[0];
  const get = async (route: string, workspace = "") => (await fetch(`${hub.url}${route}`, { headers: { cookie, "x-opencadre-workspace": workspace } })).json();
  const { workspaces } = await get("/v1/auth/me") as { workspaces: { orgId: string; name: string }[] };
  const { policy } = await get("/v1/clearance-policy", workspaces[0].orgId) as { policy: { mode: string } };
  const { devices } = await get("/v1/org/devices", workspaces[0].orgId) as { devices: unknown[] };
  return { names: workspaces.map((w) => w.name), mode: policy.mode, devices: devices.length };
}

function homeWith(...tools: ("claude" | "codex")[]) {
  const home = tmpDir("oc-setup-");
  if (tools.includes("claude")) writeFileSync(path.join(home, ".claude.json"), "{}");
  if (tools.includes("codex")) mkdirSync(path.join(home, ".codex"));
  return home;
}

type Connect = { cliUrl: string; address: string; hub: string; code?: string; folder: string };
type Answers = { yes?: boolean[]; folders?: string[]; interactive?: boolean };
async function run({ yes = [], folders = [], interactive = true }: Answers, options: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const connects: Connect[] = [];
  const cwd = tmpDir("oc-setup-cwd-");
  const result = await firstRun({
    base: hub.url, address: hub.url, link: await link(), say: () => {}, cwd, fallback: cwd, home: homeWith("claude", "codex"),
    ask: {
      interactive,
      yes: async (q: string) => { asked.push(q); return yes.shift() ?? true; },
      text: async (q: string, fallback?: string) => { asked.push(q); return folders.shift() ?? fallback; },
    },
    connect: async (c: Connect) => { connects.push(c); return { ok: true, output: "", tools: ["claude-code", "codex"], project: "p", notes: [] }; },
    ...options,
  });
  return { ...result, notes: result.notes.join("\n"), asked, connects, cwd };
}

describe("first-run setup", () => {
  it("creates the workspace, holds risky commands, and connects the tools it found in the chosen folder", async () => {
    const first = await run({});
    expect(first.connected).toEqual(["claude-code", "codex"]);
    expect(first.connects).toHaveLength(1);
    expect(first.connects[0]).toMatchObject({ address: hub.url, folder: first.cwd, code: expect.stringMatching(/^ocd_[A-Za-z0-9]{10}$/), cliUrl: expect.stringMatching(/\/cli\/\S*opencadre-cli\.tgz$/) });
    expect(first.notes).toContain("Connected Claude Code and Codex");
    expect(first.notes).toContain("Risky commands there wait for your OK.");
    expect(first.notes).toContain("trust the OpenCadre hooks");
    expect(await state()).toMatchObject({ names: ["My workspace"], mode: "ask", devices: 1 });

    // Run again: the workspace is there, so nothing about it is asked or changed.
    const again = await run({ yes: [false] });
    expect(again.asked).toHaveLength(1);
    expect(again.asked[0]).toContain("Connect them?");
    expect(await state()).toMatchObject({ names: ["My workspace"], mode: "ask" });
  });

  it("does what the person says: record only, and leave the tools alone", async () => {
    const said = await run({ yes: [false, false] });
    expect(said.connects).toEqual([]);
    expect(said.notes).toContain("were not connected");
    expect(await state()).toMatchObject({ mode: "notify", devices: 0 });
  });

  it("leaves a computer connected to another hub alone, and asks nothing about it", async () => {
    const home = homeWith("claude");
    mkdirSync(path.join(home, ".opencadre"));
    const credential = `dev_${"0".repeat(48)}`;
    writeFileSync(path.join(home, ".opencadre", "credentials.json"), JSON.stringify({ computer: { hub: "https://other.example.test", credential, deviceId: "d" } }));
    const other = await run({}, { home });
    expect(other.connects).toEqual([]);
    expect(other.asked).toHaveLength(1); // the approval question only
    expect(other.notes).toContain("connected to https://other.example.test, so your AI tools were left alone");
    expect(other.notes).not.toContain(credential);

    // The same file naming this hub, with a credential the hub does not know (a deleted database), connects afresh.
    writeFileSync(path.join(home, ".opencadre", "credentials.json"), JSON.stringify({ computer: { hub: hub.url, credential, deviceId: "d" } }));
    expect((await run({}, { home })).connects).toHaveLength(1);
  });

  it("says what is wrong, and never throws, when there are no tools, no such folder, or a failed connect", async () => {
    const none = await run({}, { home: homeWith() });
    expect(none.connects).toEqual([]);
    expect(none.notes).toContain("No supported AI tool was found");
    const given = tmpDir("oc-setup-given-");
    const named = await run({}, { folder: given });
    expect(named.connects[0].folder).toBe(given);
    expect(named.asked.some((q) => q.includes("Which folder"))).toBe(false);
    const missing = await run({}, { folder: "no-such-folder" });
    expect(missing.connects).toEqual([]);
    expect(missing.notes).toContain("There is no folder at");
    // At the keyboard it asks again. With no folder to offer and nobody to ask, it connects nothing.
    const again = await run({ folders: ["no-such-folder", "", given] }, { fallback: undefined });
    expect(again.connects[0].folder).toBe(given);
    const nobody = await run({ interactive: false }, { fallback: undefined });
    expect(nobody.connects).toEqual([]);
    expect(nobody.notes).toContain("no folder was given");
    const said: string[] = [];
    const failed = await run({}, { say: (s: string) => said.push(s), connect: async () => ({ ok: false, output: "npm said no" }) });
    expect(failed.connected).toEqual([]);
    expect(said.join()).toContain("npm said no");
    expect(failed.notes).toContain("could not be connected");
    const broken = await run({}, { link: `${hub.url}/v1/auth/local?ticket=nope` });
    expect(broken.notes).toContain("Setup stopped early");
  });

  it("never says risky commands wait when no tool was connected", async () => {
    const other = homeWith("claude");
    mkdirSync(path.join(other, ".opencadre"));
    writeFileSync(path.join(other, ".opencadre", "credentials.json"), JSON.stringify({ computer: { hub: "https://other.example.test", credential: `dev_${"0".repeat(48)}`, deviceId: "d" } }));
    const cases = [
      { connectTools: false }, { home: homeWith() }, { home: other }, { folder: "no-such-folder" },
      { connect: async () => ({ ok: false, output: "" }) },
      { connect: async () => ({ ok: true, output: "", tools: ["claude-code"], project: null, notes: ["why"] }) },
    ];
    for (const options of cases) {
      const { notes, connected } = await run({}, { say: () => {}, ...options });
      expect(notes, JSON.stringify(options)).not.toContain("Risky commands there wait");
      expect(connected).toEqual([]);
    }
    const off = await run({}, cases.at(-1));
    expect(off.notes).toContain("risky commands there run without asking you");
    expect(off.notes).toContain("why");
  });

  it("does not take a folder OpenCadre could not tell apart", async () => {
    const given = tmpDir("oc-setup-given-");
    for (const name of ["我的项目", "проект", "🎬"]) {
      const folder = path.join(tmpDir("oc-setup-name-"), name);
      mkdirSync(folder);
      const refused = await run({}, { folder });
      expect(refused.connects).toEqual([]);
      expect(refused.notes).toContain("its name has no English letters or digits");
      // At the keyboard it is not offered, and typing it asks again.
      const asked = await run({ folders: ["", folder, given] }, { cwd: folder, fallback: folder });
      expect(asked.connects.map((c) => c.folder)).toEqual([given]);
    }
  });

  it("changes nothing on the computer when tools are not to be connected", async () => {
    const off = await run({}, { connectTools: false });
    expect(off.connects).toEqual([]);
    expect(await state()).toMatchObject({ names: ["My workspace"], devices: 0 });
  });
});

describe("what was already there", () => {
  const configs = {
    "claude-code": (home: string, url: string) => writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { opencadre: { type: "http", url, headers: { Authorization: "Bearer example" } } } })),
    codex: (home: string, url: string) => { mkdirSync(path.join(home, ".codex"), { recursive: true }); writeFileSync(path.join(home, ".codex", "config.toml"), `[mcp_servers.opencadre]\nurl = "${url}"\n`); },
  };
  it.each(["claude-code", "codex"] as const)("a %s agent with its own key on another hub means no tool is touched", async (tool) => {
    const home = homeWith("claude");
    configs[tool](home, "https://other.example.test/mcp");
    const other = await run({}, { home });
    expect(other.connects).toEqual([]);
    expect(other.notes).toContain("connected to https://other.example.test, so your AI tools were left alone");
    // The same entry naming this hub does not stop it.
    configs[tool](home, `${hub.url}/mcp`);
    expect((await run({}, { home })).connects).toHaveLength(1);
  });

  it("keeps a mode someone chose and says what it is; one never chosen is asked about", async () => {
    await run({ yes: [false, false] });
    const kept = await run({ interactive: false });
    expect(kept.notes).toContain("Risky commands there are recorded and run");
    expect((await state()).mode).toBe("notify");

    email = `person${++people}@example.test`;
    const opened = await fetch(await link(), { redirect: "manual" });
    const cookie = opened.headers.getSetCookie().find((c) => c.startsWith("oc_session="))!.split(";")[0];
    await fetch(`${hub.url}/v1/workspaces`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "From quickstart" }) });
    const never = await run({ yes: [true, false] });
    expect(never.asked[0]).toContain("wait for your OK?");
    expect(await state()).toMatchObject({ names: ["From quickstart"], mode: "ask" });
  });
});

describe("with the real connect", { timeout: 120_000 }, () => {
  const real = (home: string) => async ({ address, code, folder }: Connect) => {
    const ran = await runNode(CLI, ["connect", "--hub", address, ...(code ? ["--code", code] : []), "--folder", folder, "--json"], cliEnv(home));
    if (ran.code !== 0) return { ok: false, output: ran.err };
    const { tools, folder: project, notes } = JSON.parse(ran.out.trim().split("\n").at(-1)!) as { tools: string[]; folder: string | null; notes: string[] };
    return { ok: true, output: "", tools, project, notes };
  };
  /** The console, as this person. */
  const console_ = async () => {
    const opened = await fetch(await link(), { redirect: "manual" });
    const cookie = opened.headers.getSetCookie().find((c) => c.startsWith("oc_session="))!.split(";")[0];
    return async (method: string, route: string, body?: unknown, workspace = "") => {
      const res = await fetch(`${hub.url}${route}`, { method, headers: { cookie, "content-type": "application/json", "x-opencadre-workspace": workspace }, body: body ? JSON.stringify(body) : undefined });
      expect(res.ok, `${method} ${route}: ${res.status}`).toBe(true);
      return res.json();
    };
  };

  it("says what each tool needs first on every run, and gives a repository its own setting", async () => {
    const home = homeWith("claude", "codex");
    await run({}, { home, connect: real(home) });
    const again = await run({}, { home });
    expect(again.notes).toContain("already connected");
    expect(again.notes).toContain("Until you do, risky commands in Codex do not wait for your OK.");
    expect(again.notes).toContain("A project with its own setting");

    const repo = tmpDir("oc-setup-repo-");
    mkdirSync(path.join(repo, ".git"));
    writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/loose.git\n');
    const call = await console_();
    const { workspaces } = await call("GET", "/v1/auth/me") as { workspaces: { orgId: string }[] };
    await call("PUT", "/v1/clearance-policy", { project: "https://github.com/example/loose.git", mode: "notify" }, workspaces[0].orgId);
    const loose = await run({}, { home, folder: repo, connect: real(home) });
    expect(loose.connected).toEqual(["claude-code", "codex"]);
    expect(loose.notes).toContain("Risky commands there are recorded and run");
    expect(loose.notes).not.toContain("Risky commands there wait");
  });

  it("connect says so when the folder it ran in could not be turned on", async () => {
    const home = homeWith("claude");
    const folder = path.join(tmpDir("oc-setup-name-"), "我的项目");
    mkdirSync(folder);
    const straight = await run({}, { home, connect: (c: Connect) => real(home)({ ...c, folder }) });
    expect(straight.connected).toEqual([]);
    expect(straight.notes).toContain("could not be turned on");
    expect(straight.notes).toContain("its name has no English letters or digits");
  });

  it("reports and sets the workspace this computer is in, not another of the person's", async () => {
    const home = homeWith("claude");
    await run({ yes: [false, true] }, { home, connect: real(home) });
    const call = await console_();
    const { workspace } = await call("POST", "/v1/workspaces", { name: "Acme" }) as { workspace: { orgId: string } };
    const again = await run({ interactive: false }, { home });
    expect(again.asked).toEqual([]);
    expect(again.notes).toContain("Claude Code is already connected");
    expect(again.notes).toContain("Risky commands there are recorded and run");
    expect((await call("GET", "/v1/clearance-policy", undefined, workspace.orgId) as { policy: { source: string } }).policy.source).toBe("default");

    // Someone else's computer connection: nothing of theirs or this person's is touched.
    email = `person${++people}@example.test`;
    const stranger = await run({}, { home });
    expect(stranger.connects).toEqual([]);
    expect(stranger.notes).toContain("a workspace on this hub that you are not in");
  });

  it("sets up again a computer whose tools are listed while no folder is on", async () => {
    const home = homeWith("claude");
    await run({}, { home, connect: real(home) });
    const call = await console_();
    const { workspaces } = await call("GET", "/v1/auth/me") as { workspaces: { orgId: string }[] };
    const { projects } = await call("GET", "/v1/org/projects", undefined, workspaces[0].orgId) as { projects: { projectKey: string; enabled: boolean }[] };
    for (const p of projects.filter((p) => p.enabled)) await call("PUT", "/v1/org/projects", { projectKey: p.projectKey, enabled: false }, workspaces[0].orgId);
    const again = await run({}, { home, connect: real(home) });
    expect(again.connected).toEqual(["claude-code"]);
    expect(again.notes).toContain("Risky commands there wait for your OK.");
  });

  it("knows this hub by its other local address, and sets it up again under the one in use", async () => {
    const home = homeWith("claude");
    await run({}, { home, connect: real(home) });
    const file = path.join(home, ".opencadre", "credentials.json");
    const other = hub.url.includes("127.0.0.1") ? hub.url.replace("127.0.0.1", "localhost") : hub.url.replace("localhost", "127.0.0.1");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll(hub.url, other));
    const again = await run({}, { home, folder: tmpDir("oc-setup-other-") });
    expect(again.connects).toMatchObject([{ address: hub.url, hub: other, code: undefined }]);
    // Another port on this computer may be this hub, started differently, so it says what to do.
    writeFileSync(file, readFileSync(file, "utf8").replaceAll(other, "http://localhost:9"));
    const moved = await run({}, { home });
    expect(moved.connects).toEqual([]);
    expect(moved.notes).toContain("on another port, start it on that port again");
  });

  it("names only the tools it set up, picks up a new one next time, and finishes a connect that was cut short", async () => {
    const home = homeWith("claude");
    mkdirSync(path.join(home, ".config", "kilo"), { recursive: true });
    writeFileSync(path.join(home, ".config", "kilo", "kilo.json"), "{\n  // mine\n}\n");
    const folder = path.join(tmpDir("oc-setup-real-"), "R&D 100% (new)");
    mkdirSync(folder);
    const first = await run({}, { home, folder, connect: real(home) });
    expect(first.connected).toEqual(["claude-code"]);
    expect(first.notes).toContain("Connected Claude Code in");
    expect(first.notes).toContain("Not connected: Kilo Code. Risky commands there do not wait for your OK.");
    expect(first.notes).toContain("Kilo Code was not set up.");
    expect(first.notes).not.toContain("no record of which revision"); // there was no install to have one
    expect(JSON.stringify(JSON.parse(readFileSync(path.join(home, ".opencadre", "project-allowlist.json"), "utf8")))).toContain("local:r");

    mkdirSync(path.join(home, ".codex"));
    const second = await run({}, { home, connect: real(home) });
    expect(second.asked.join()).toContain("Codex");
    expect(second.connected).toContain("codex");
    expect(existsSync(path.join(home, ".codex", "hooks.json"))).toBe(true);
    expect(await state()).toMatchObject({ devices: 1 }); // the same computer, not a second one
  });

  it("a computer with everything connected is left alone, unless it is given another folder", async () => {
    const home = homeWith("claude");
    await run({}, { home, connect: real(home) });
    const again = await run({}, { home });
    expect(again.connects).toEqual([]);
    expect(again.notes).toContain("Claude Code is already connected, in the folders turned on");
    const other = tmpDir("oc-setup-other-");
    expect((await run({}, { home, folder: other })).connects).toMatchObject([{ folder: other, code: undefined }]);
  });
});

describe("running the connect command", () => {
  const address = "http://localhost:8787";
  const cliUrl = `${address}/cli/abc/opencadre-cli.tgz`;
  /** A stand-in for npx: `body` runs in it, with the arguments it was given. */
  const standIn = (body: string) => {
    const file = path.join(tmpDir("oc-setup-npx-"), "npx-cli.js");
    writeFileSync(file, `const fs = require("node:fs"); const [,, ...args] = process.argv;\n${body}`);
    return file;
  };

  it("passes the folder as it is, and none of the hub's own settings", async () => {
    process.env.OPENCADRE_DB_PATH_FOR_TEST = "x";
    const npx = standIn(`console.log("noise"); console.log(JSON.stringify({ tools: args, notes: [process.cwd(), ...Object.keys(process.env).filter((k) => /^OPENCADRE_/i.test(k) && k !== "OPENCADRE_HOOK_HOME")] }));`);
    const folder = path.join("C:", 'a & b "c" 100%');
    const ran = await runConnect({ cliUrl, address, code: "ocd_ABCDE12345", folder }, { npx });
    delete process.env.OPENCADRE_DB_PATH_FOR_TEST;
    expect(ran).toEqual({ ok: true, output: "", project: undefined, tools: ["-y", cliUrl, "connect", "--hub", address, "--code", "ocd_ABCDE12345", "--folder", folder, "--json"], notes: [process.cwd()] });
  });

  it("does not run a package from anywhere but this hub", async () => {
    const npx = standIn(`console.log(JSON.stringify({ tools: ["ran"], notes: [] }));`);
    for (const from of ["https://elsewhere.example/cli/abc/opencadre-cli.tgz", `${address}.example/cli/x.tgz`, undefined]) {
      expect(await runConnect({ cliUrl: from as string, address, folder: "." }, { npx })).toEqual({ ok: false, output: "The hub gave an unexpected connect command." });
    }
  });

  it("says why it failed, including when it does not say what it set up", async () => {
    expect(await runConnect({ cliUrl, address, folder: "." }, { npx: standIn(`console.error("no network"); process.exit(3);`) })).toMatchObject({ ok: false, output: "no network" });
    expect(await runConnect({ cliUrl, address, folder: "." }, { npx: standIn(`console.log("done");`) })).toMatchObject({ ok: false, output: expect.stringContaining("did not say") });
  });

  it("stops it and everything it started when it takes too long, and when setup is stopped", async () => {
    const dir = tmpDir("oc-setup-tree-");
    const tree = standIn(`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`const fs=require("fs");setInterval(()=>fs.writeFileSync(${JSON.stringify(path.join(dir, "alive"))},String(Date.now())),50)`)}], { stdio: "inherit" }); setInterval(() => {}, 1000);`);
    const silent = async () => {
      await new Promise((r) => setTimeout(r, 300)); // let a last write land
      const before = readFileSync(path.join(dir, "alive"), "utf8");
      await new Promise((r) => setTimeout(r, 500));
      return readFileSync(path.join(dir, "alive"), "utf8") === before;
    };
    const slow = await runConnect({ cliUrl, address, folder: "." }, { npx: tree, timeoutMs: 6000 });
    expect(slow).toMatchObject({ ok: false, output: expect.stringContaining("took longer than 6 seconds") });
    expect(await silent()).toBe(true);

    const last = readFileSync(path.join(dir, "alive"), "utf8");
    const others = process.listeners("SIGINT");
    const stopped = runConnect({ cliUrl, address, folder: "." }, { npx: tree, timeoutMs: 60_000 });
    while (readFileSync(path.join(dir, "alive"), "utf8") === last) await new Promise((r) => setTimeout(r, 50));
    for (const listener of process.listeners("SIGINT").filter((l) => !others.includes(l))) listener("SIGINT");
    expect((await stopped).ok).toBe(false);
    expect(await silent()).toBe(true);
    expect(process.listeners("SIGINT")).toEqual(others);
  }, 60_000);
});

it("a started program gets the person's npm settings, and neither the hub's token nor npm's own command line", () => {
  const env = {
    npm_config_package: "./opencadre-1.0.0.tgz", npm_config_call: "x", npm_config_local_prefix: "/a", npm_config_registry: "https://r.example", PATH: "/bin",
    OPENCADRE_ADMIN_TOKEN: "t", opencadre_admin_token: "t", OPENCADRE_DB_PATH: "d", PORT: "1", OPENCADRE_HOOK_HOME: "/h",
  };
  const { NoDefaultCurrentDirectoryInExePath: _, ...rest } = childEnv(env) as Record<string, string>;
  expect(rest).toEqual({ npm_config_registry: "https://r.example", PATH: "/bin", OPENCADRE_HOOK_HOME: "/h" });
});

it.skipIf(process.platform === "win32")("finds npx through PATH when npm is not next to node", () => {
  const dir = realpathSync(tmpDir("oc-setup-path-"));
  for (const d of ["bin", "node", "npm"]) mkdirSync(path.join(dir, d));
  writeFileSync(path.join(dir, "npm", "npx-cli.js"), "");
  symlinkSync(path.join(dir, "npm", "npx-cli.js"), path.join(dir, "bin", "npx"));
  expect(npxScript({ PATH: `relative:${path.join(dir, "bin")}` }, path.join(dir, "node", "node"))).toBe(path.join(dir, "npm", "npx-cli.js"));
  expect(npxScript({ PATH: "relative" }, path.join(dir, "node", "node"))).toBeUndefined();
});

it("reads a folder the way people paste one", () => {
  const base = path.resolve("/work");
  const home = path.resolve("/home/me");
  expect(typedFolder("my videos", base, home)).toBe(path.join(base, "my videos"));
  expect(typedFolder(`"${path.join(base, "my videos")}"`, "/", home)).toBe(path.join(base, "my videos"));
  expect(typedFolder("~/clips", base, home)).toBe(path.join(home, "clips"));
  expect(typedFolder("~", base, home)).toBe(home);
  expect(typedFolder("~clips", base, home)).toBe(path.join(base, "~clips"));
  if (process.platform !== "win32") expect(typedFolder("my\\ videos/", base, home)).toBe(path.join(base, "my videos"));
});

it("with nobody to ask, every question takes its default", async () => {
  const ask = prompter({ interactive: false });
  expect(await ask.yes("Hold?")).toBe(true);
  expect(await ask.text("Folder?", "here")).toBe("here");
});

describe("at the keyboard", () => {
  function keyboard() {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    output.resume();
    let stopped = 0;
    return { input, stops: () => stopped, ask: prompter({ interactive: true, input: input as never, output: output as never, onCtrlC: () => { stopped++; } }) };
  }

  it.each([["n\r", false], ["No\r", false], ["\r", true], ["y\r", true]])("reads %j as %s", async (typed, expected) => {
    const { ask, input } = keyboard();
    const answer = ask.yes("Hold?");
    input.write(typed);
    expect(await answer).toBe(expected);
  });

  it("takes a typed folder, and Enter for the one shown", async () => {
    const { ask, input } = keyboard();
    const typed = ask.text("Folder?", "here");
    input.write("my videos\r");
    expect(await typed).toBe("my videos");
    const shown = ask.text("Folder?", "here");
    input.write("\r");
    expect(await shown).toBe("here");
  });

  it("Ctrl-C at a question stops the hub", async () => {
    const { ask, input, stops } = keyboard();
    void ask.yes("Hold?").catch(() => {});
    input.write("\u0003");
    await new Promise((r) => setTimeout(r, 100));
    expect(stops()).toBe(1);
  });
});
