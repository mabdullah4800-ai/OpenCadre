// A chat the hub has no session for (a Grok subagent, say) still runs in a workspace with a mode. The hub names that mode
// beside its "no session" answer, so the approval gate enforces it instead of whatever this computer last read. Every hook
// payload here is simulated; the gate and the hub are the real ones, except where a test says it stands in for an older hub.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { listApprovals } from "../src/approvals.js";
import { setClearancePolicy, type ClearanceMode } from "../src/clearance-policy.js";
import { db } from "../src/db.js";
import { app } from "../src/rest.js";
import { createOrganization, registerAgent } from "../src/service.js";
import { AMBIGUOUS_SESSION_ERROR, NO_SESSION_ERROR, projectHeaders } from "../scripts/opencadre-config.mjs";
import { GATE_TEST_ENV, SPAWN_TEST_TIMEOUT_MS } from "./helpers/spawn.js";

const HOOK = path.join(process.cwd(), "examples", "hooks", "opencadre-approval-gate.mjs");
const REMOTE = "github.com/acme/widgets";

let server: http.Server;
let baseUrl: string;
const listen = async (s: http.Server) => {
  await new Promise<void>((resolve) => s.listen(0, resolve));
  const addr = s.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
};
beforeAll(async () => {
  server = http.createServer(app);
  baseUrl = await listen(server);
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** Codes are redeemed at a limited rate per address, so each computer has its own. */
let computers = 0;
/** A connected computer, and a folder whose project the workspace has enabled. */
async function computer(name: string, { remote }: { remote?: string } = {}) {
  const { orgId } = createOrganization(name);
  const operator = registerAgent(orgId, "Operator", { role: "operator", system: true });
  const auth = { authorization: `Bearer ${operator.apiKey}`, "content-type": "application/json" };
  const { code } = await (await fetch(`${baseUrl}/v1/org/devices`, { method: "POST", headers: auth, body: JSON.stringify({ name: "PC", client: "auto" }) })).json();
  const { deviceCredential } = await (await fetch(`${baseUrl}/v1/connect/redeem`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `10.9.0.${++computers}` }, body: JSON.stringify({ code }) })).json();
  expect(deviceCredential).toMatch(/^dev_/);
  const home = mkdtempSync(path.join(tmpdir(), "gate-no-session-"));
  if (remote) {
    // Not the sync call: it would freeze the hub in this process, and a slow start would outlast its idle connections.
    const git = promisify(execFile);
    await git("git", ["init", "-q", "-b", "feature-x"], { cwd: home });
    await git("git", ["remote", "add", "origin", `https://${remote}.git`], { cwd: home });
  }
  mkdirSync(path.join(home, ".opencadre"));
  const connectTo = (hub: string) => writeFileSync(path.join(home, ".opencadre", "credentials.json"), JSON.stringify({ computer: { hub, credential: deviceCredential } }));
  connectTo(baseUrl);
  const project = projectHeaders(home) as Record<string, string>;
  const enable = (enabled: boolean) => fetch(`${baseUrl}/v1/org/projects`, { method: "PUT", headers: auth, body: JSON.stringify({ projectKey: project["x-opencadre-project"], enabled }) });
  expect((await enable(true)).status).toBe(200);
  const cacheFile = path.join(home, ".opencadre", "clearance-policy-cache.json");
  return {
    orgId, home, connectTo, enable, project, deviceCredential,
    setMode: (mode: ClearanceMode, forProject = "") => setClearancePolicy(orgId, { id: operator.agentId, name: "Operator" }, forProject, mode),
    cacheMode: (mode: string, hub = baseUrl) => writeFileSync(cacheFile, JSON.stringify({ [`${hub} ${remote ?? ""}`]: { mode } })),
    cachedMode: (hub = baseUrl) => (existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8"))[`${hub} ${remote ?? ""}`]?.mode : undefined),
    sessions: () => (db.prepare(`SELECT COUNT(*) AS n FROM agents WHERE org_id = ? AND kind = 'session'`).get(orgId) as { n: number }).n,
    join: (session: string, client: string) => fetch(`${baseUrl}/v1/sessions/join`, { method: "POST", headers: { authorization: `Bearer ${deviceCredential}`, "x-opencadre-session": session, "x-opencadre-client": client, ...project } }),
    readPolicy: (headers: Record<string, string> = {}, query = "") => fetch(`${baseUrl}/v1/clearance-policy${query}`, {
      headers: { authorization: `Bearer ${deviceCredential}`, "x-opencadre-session": "subagent", "x-opencadre-resolve-only": "1", ...project, ...headers },
    }),
  };
}

/** One Grok hook call from a chat the hub has never seen. */
function gate(home: string, { mode = "", client = "grok", args = [] as string[] } = {}): Promise<{ code: number | null; out: string; denied: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK, "--client", client, ...args], {
      cwd: home,
      env: {
        ...process.env, ...GATE_TEST_ENV, HOME: home, USERPROFILE: home, OPENCADRE_HOOK_HOME: home, OPENCADRE_URL: "", OPENCADRE_KEY: "",
        CLAUDE_CODE_SESSION_ID: "", CLAUDE_CODE_HOST_SESSION_ID: "", GROK_SESSION_ID: "", OPENCADRE_GATE_CONFIG: "", OPENCADRE_GATE_MODE: mode, OPENCADRE_APPROVAL_WAIT: "1",
      },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out, denied: /"deny"/.test(out) }));
    child.stdin.end(JSON.stringify(client === "grok"
      ? { hook_event_name: "PreToolUse", hookEventName: "pre_tool_use", session_id: "subagent", sessionId: "subagent", workspaceRoot: home, cwd: home, tool_name: "run_terminal_command", tool_input: { command: "terraform destroy" } }
      : { hook_event_name: "PreToolUse", session_id: "subagent", cwd: home, tool_name: "Bash", tool_input: { command: "terraform destroy" } }));
  });
}
const expectRan = (r: { code: number | null; out: string }) => expect(r).toMatchObject({ code: 0, out: "" });

describe("approval gate: a chat with no session follows the workspace's mode", { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  for (const mode of ["ask", "strict"] as const) {
    for (const cached of ["notify", undefined] as const) {
      it(`${mode} blocks the command when this computer ${cached ? `last read ${cached}` : "has never read a mode"}`, async () => {
        const c = await computer(`No Session ${mode} ${cached}`);
        c.setMode(mode);
        if (cached) c.cacheMode(cached);
        const r = await gate(c.home);
        expect(r.denied).toBe(true);
        expect(r.out).toMatch(/this chat has no OpenCadre session yet/);
        // It is remembered, so the hub going down next does not reopen the gap; and looking it up creates no agent.
        expect(c.cachedMode()).toBe(mode);
        expect(c.sessions()).toBe(0);
      });
    }
  }

  for (const cached of ["notify", "ask", undefined] as const) {
    it(`notify lets the command run when this computer ${cached ? `last read ${cached}` : "has never read a mode"}`, async () => {
      const c = await computer(`No Session Notify ${cached}`);
      c.setMode("notify");
      if (cached) c.cacheMode(cached);
      expectRan(await gate(c.home));
      expect(c.sessions()).toBe(0);
      expect(listApprovals(c.orgId)).toHaveLength(0);
    });
  }

  it("a workspace that never chose a mode lets the command run, and a stricter local mode still holds it", async () => {
    const c = await computer("No Session Default");
    expectRan(await gate(c.home));
    expect((await gate(c.home, { mode: "ask" })).denied).toBe(true);
  });

  it("the project's own mode wins over the workspace default", async () => {
    const c = await computer("No Session Project Mode", { remote: REMOTE });
    c.setMode("notify");
    c.setMode("ask", REMOTE);
    expect((await gate(c.home)).denied).toBe(true);
    c.setMode("strict");
    c.setMode("notify", REMOTE);
    expectRan(await gate(c.home));
  });

  it("a project the workspace has not enabled stays untouched", async () => {
    const c = await computer("No Session Not Enabled");
    c.setMode("strict");
    expect((await c.enable(false)).status).toBe(200);
    expectRan(await gate(c.home));
  });

  it("a post-execution report never prints or blocks", async () => {
    const c = await computer("No Session Report");
    c.setMode("strict");
    expectRan(await gate(c.home, { client: "claude-code", args: ["--report"] }));
  });

  it("Codex: more than one live session it could be is held too, instead of using the cached mode", async () => {
    const c = await computer("Ambiguous Session");
    c.setMode("ask");
    c.cacheMode("notify");
    for (const s of ["one", "two"]) expect((await c.join(s, "codex")).status).toBe(201);
    const r = await gate(c.home, { client: "codex" });
    expect(r.denied).toBe(true);
    expect(listApprovals(c.orgId)).toHaveLength(0);
    c.setMode("notify");
    expectRan(await gate(c.home, { client: "codex" }));
  });

  for (const [limit, set, clear] of [
    ["this computer's session limit", () => { process.env.OPENCADRE_MAX_SESSIONS_PER_DEVICE = "1"; }, () => { delete process.env.OPENCADRE_MAX_SESSIONS_PER_DEVICE; }],
    ["the plan's agent limit", (orgId: string) => db.prepare(`UPDATE organizations SET plan = 'trial', trial_ends_at = '2099-01-01T00:00:00.000Z' WHERE id = ?`).run(orgId), () => {}],
  ] as Array<[string, (orgId: string) => unknown, () => void]>) {
    // Both open a session for a risky command: Copilot after hearing "no session", OpenCode with its first request.
    for (const client of ["copilot", "opencode"]) {
      it(`${client}: a chat refused a session by ${limit} follows the mode too`, async () => {
        const c = await computer(`No Room ${client} ${limit}`);
        c.setMode("strict");
        c.cacheMode("notify");
        set(c.orgId);
        try {
          let refused = 0;
          for (let n = 0; !refused && n < 50; n++) {
            const { status } = await c.join(`filler-${n}`, "codex");
            if (status !== 201) refused = status;
          }
          expect([402, 429]).toContain(refused);
          const before = c.sessions();
          expect((await gate(c.home, { client })).denied).toBe(true);
          expect(c.sessions()).toBe(before);
          c.setMode("notify");
          expectRan(await gate(c.home, { client }));
        } finally {
          clear();
        }
      });
    }
  }

  it("a workspace whose bill lapsed holds nothing, even where this computer last read ask", async () => {
    const c = await computer("No Session Lapsed");
    c.setMode("ask");
    expect((await gate(c.home)).denied).toBe(true);
    db.prepare(`UPDATE organizations SET plan = 'trial', trial_ends_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(c.orgId);
    expectRan(await gate(c.home));
    const res = await c.readPolicy();
    expect(res.status).toBe(402);
    expect(await res.json()).not.toHaveProperty("policy");
  });

  // The other half of "either side may be updated first": what a hub from before this change answers.
  describe("against a hub that names no mode", () => {
    async function withHub(body: unknown, run: (hub: string) => Promise<void>, laterStatus = 401) {
      let asked = 0;
      const old = http.createServer((_req, res) => {
        res.writeHead(asked++ ? laterStatus : 401, { "content-type": "application/json" });
        res.end(asked > 1 && laterStatus !== 401 ? "{}" : JSON.stringify(body));
      });
      const hub = await listen(old);
      try {
        await run(hub);
      } finally {
        await new Promise<void>((resolve) => old.close(() => resolve()));
      }
    }

    it("the last mode read still applies", async () => {
      const c = await computer("Old Hub");
      await withHub({ error: NO_SESSION_ERROR }, async (hub) => {
        c.connectTo(hub);
        expectRan(await gate(c.home));
        c.cacheMode("notify", hub);
        expectRan(await gate(c.home));
        c.cacheMode("strict", hub);
        expect((await gate(c.home)).denied).toBe(true);
      });
    });

    it("the mode named first still holds when the request after opening a session fails", async () => {
      const c = await computer("Retry Fails");
      await withHub({ error: NO_SESSION_ERROR, policy: { mode: "strict" } }, async (hub) => {
        c.connectTo(hub);
        c.cacheMode("notify", hub);
        expect((await gate(c.home, { client: "copilot" })).denied).toBe(true);
        expect(c.cachedMode(hub)).toBe("strict");
      }, 500);
      // The hub is now down altogether: the next command is held by the mode just heard, not the older one.
      expect((await gate(c.home, { client: "copilot" })).denied).toBe(true);
    });

    it("a mode the gate does not know blocks the command, like any malformed policy", async () => {
      const c = await computer("Unknown Mode");
      await withHub({ error: NO_SESSION_ERROR, policy: { mode: "later" } }, async (hub) => {
        c.connectTo(hub);
        c.cacheMode("notify", hub);
        const r = await gate(c.home);
        expect(r.denied).toBe(true);
        expect(r.out).toMatch(/malformed/);
        expect(c.cachedMode(hub)).toBe("notify");
      });
    });
  });
});

describe("GET /v1/clearance-policy for a computer whose chat has no session", () => {
  it("keeps the refusal an older gate recognises, and adds the mode", async () => {
    const c = await computer("Policy Beside Refusal");
    c.setMode("ask");
    const res = await c.readPolicy();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: NO_SESSION_ERROR, policy: { project: "", mode: "ask", source: "workspace" } });
    expect(c.sessions()).toBe(0);

    for (const s of ["one", "two"]) await c.join(s, "codex");
    const ambiguous = await c.readPolicy({ "x-opencadre-client": "codex", "x-opencadre-adopt-live": "1" });
    expect(ambiguous.status).toBe(409);
    expect(await ambiguous.json()).toMatchObject({ error: AMBIGUOUS_SESSION_ERROR, policy: { mode: "ask" } });
  });

  it("adds it to no other route and no other refusal", async () => {
    const c = await computer("Policy Nowhere Else");
    c.setMode("ask");
    const headers = { authorization: `Bearer ${c.deviceCredential}`, "x-opencadre-session": "subagent", "x-opencadre-resolve-only": "1", ...c.project };
    expect(await (await fetch(`${baseUrl}/v1/me`, { headers })).json()).toEqual({ error: NO_SESSION_ERROR });
    const unknown = await c.readPolicy({ authorization: `Bearer dev_${"0".repeat(48)}` });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).not.toHaveProperty("policy");
    await c.enable(false);
    const off = await c.readPolicy();
    expect(off.status).toBe(403);
    expect(await off.json()).not.toHaveProperty("policy");
  });

  it("with project isolation on, answers for the chat's own project whatever ?project= names", async () => {
    const c = await computer("Policy Isolated", { remote: REMOTE });
    c.setMode("ask", REMOTE);
    c.setMode("strict", "github.com/acme/secret");
    const isolation = (on: number) => db.prepare(`UPDATE organizations SET project_isolation = ? WHERE id = ?`).run(on, c.orgId);
    const read = async () => (await (await c.readPolicy({}, "?project=github.com/acme/secret")).json()).policy;
    isolation(1);
    expect(await read()).toMatchObject({ project: REMOTE, mode: "ask" });
    isolation(0);
    expect(await read()).toMatchObject({ project: "github.com/acme/secret", mode: "strict" });
  });
});
