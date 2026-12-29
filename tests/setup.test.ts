// First-run setup (scripts/setup.mjs), the part of `npx opencadre` that comes after the hub starts, against a real hub.
// Only the connect command itself is a stand-in: running the real one would install an npm package.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { startHub } from "./helpers/device-hub.js";
import { tmpDir } from "./helpers/tmp.js";
import { firstRun, npxEnv, prompter, runConnect } from "../scripts/setup.mjs";

const ADMIN = "test-admin-token-for-setup";
const ENV = ["OPENCADRE_ADMIN_TOKEN", "SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "OPENCADRE_PUBLIC_APP_URL", "PATH", "CODEX_HOME", "OPENCADRE_BILLING"] as const;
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

type Answers = { yes?: boolean[]; folder?: string };
async function run({ yes = [], folder }: Answers, options: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const connects: { command: string; cwd: string }[] = [];
  const cwd = tmpDir("oc-setup-cwd-");
  const result = await firstRun({
    base: hub.url, address: hub.url, link: await link(), say: () => {}, cwd, home: homeWith("claude", "codex"),
    ask: {
      yes: async (q: string) => { asked.push(q); return yes.shift() ?? true; },
      text: async (q: string, fallback: string) => { asked.push(q); return folder ?? fallback; },
    },
    connect: async (command: string, dir: string) => { connects.push({ command, cwd: dir }); return { ok: true, output: "" }; },
    ...options,
  });
  return { ...result, notes: result.notes.join("\n"), asked, connects, cwd };
}

describe("first-run setup", () => {
  it("creates the workspace, holds risky commands, and connects the tools it found in the chosen folder", async () => {
    const first = await run({});
    expect(first.connected).toEqual(["claude-code", "codex"]);
    expect(first.connects).toHaveLength(1);
    expect(first.connects[0].command).toMatch(/ connect --hub \S+ --code ocd_[A-Za-z0-9]{10}$/);
    expect(first.connects[0].cwd).toBe(first.cwd);
    expect(first.notes).toContain("Connected Claude Code and Codex");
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
    expect(other.notes).toContain("connected to https://other.example.test, so they were left alone");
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
    expect(named.connects[0].cwd).toBe(given);
    expect(named.asked.some((q) => q.includes("Which folder"))).toBe(false);
    const missing = await run({ folder: "no-such-folder" });
    expect(missing.connects).toEqual([]);
    expect(missing.notes).toContain("There is no folder at");
    const said: string[] = [];
    const failed = await run({}, { say: (s: string) => said.push(s), connect: async () => ({ ok: false, output: "npm said no" }) });
    expect(failed.connected).toEqual([]);
    expect(said).toContain("npm said no");
    expect(failed.notes).toContain("could not be connected");
    const broken = await run({}, { link: `${hub.url}/v1/auth/local?ticket=nope` });
    expect(broken.notes).toContain("Setup stopped early");
  });

  it("changes nothing on the computer when tools are not to be connected", async () => {
    const off = await run({}, { connectTools: false });
    expect(off.connects).toEqual([]);
    expect(await state()).toMatchObject({ names: ["My workspace"], devices: 0 });
  });
});

describe("the connect command", () => {
  it.each([
    "npx -y http://localhost:8787/cli/abc/opencadre-cli.tgz connect --hub http://localhost:8787 --code ocd_ABCDE12345 & calc",
    "npx -y https://elsewhere.example/cli/abc/opencadre-cli.tgz connect --hub http://localhost:8787 --code ocd_ABCDE12345",
    "npx -y http://localhost:8787/cli/../$(x)/opencadre-cli.tgz connect --hub http://localhost:8787 --code ocd_ABCDE12345",
  ])("is not run when it is not one this hub makes: %s", async (command) => {
    expect(await runConnect(command, tmpDir("oc-setup-"))).toEqual({ ok: false, output: "The hub gave an unexpected connect command." });
  });
});

it("the connect command does not inherit the npx or npm run that started setup, and keeps the person's npm settings", () => {
  const env = { npm_config_package: "./opencadre-1.0.0.tgz", npm_config_call: "x", npm_config_local_prefix: "/a", npm_config_registry: "https://r.example", PATH: "/bin" };
  expect(npxEnv(env)).toEqual({ npm_config_registry: "https://r.example", PATH: "/bin" });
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
