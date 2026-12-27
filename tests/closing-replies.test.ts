// Answering mail in the closing message: the hook sends it, so the agent spends no step on a reply call. Only where the
// person already lets this chat reply unasked, only on mail this chat was shown, and never lost without a word.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app } from "../src/rest.js";
import { createOrganization, getMessages, registerAgent, reply, sendMessage } from "../src/service.js";
import { chatSeat, noteTurn, repliesUnasked } from "../scripts/opencadre-config.mjs";
import { closingReplies } from "../scripts/pure-ack.mjs";
import { SPAWN_TEST_TIMEOUT_MS } from "./helpers/spawn.js";
import { tmpDir } from "./helpers/tmp.js";

const WAKE = path.join(process.cwd(), "scripts", "opencadre-wake.mjs");
const HOOK = path.join(process.cwd(), "examples", "hooks", "opencadre-awareness.mjs");
let server: http.Server;
let baseUrl: string;
/** What happens to a reply request: "drop" cuts the connection after the hub has run it. */
let replies: "ok" | "drop-once" | "refuse" = "ok";
let posts = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (/\/reply$/.test(req.url ?? "")) {
      posts++;
      if (replies === "refuse") return void res.writeHead(402, { "content-type": "application/json" }).end(JSON.stringify({ error: "plan lapsed" }));
      if (replies === "drop-once") { replies = "ok"; res.end = (() => { req.socket.destroy(); return res; }) as typeof res.end; }
    }
    app(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));

const SESSION = "chat-1";
const NAME = "mcp__opencadre-session__reply";
/** `rules`: the person's Claude Code permission rules. */
function setup(name: string, rules: object | null = { allow: ["mcp__opencadre-session"] }) {
  const { orgId } = createOrganization(name);
  const me = registerAgent(orgId, "Reader"), peer = registerAgent(orgId, "Sender");
  const state = tmpDir("closing-"), home = tmpDir("closing-home-"), project = tmpDir("closing-project-");
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  mkdirSync(path.join(home, ".opencadre"), { recursive: true });
  if (rules) writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: rules }));
  noteTurn(state, chatSeat(me.apiKey), SESSION, "idle");
  const env = { OPENCADRE_URL: baseUrl, OPENCADRE_KEY: me.apiKey, OPENCADRE_WAIT_SECONDS: "1", OPENCADRE_WAKE_STATE_DIR: state, OPENCADRE_AWARENESS_STATE_DIR: state, OPENCADRE_HOOK_HOME: home,
    ProgramFiles: path.join(home, "none"), CLAUDE_CONFIG_DIR: "", CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_SESSION_ID: "", CLAUDE_CODE_HOST_SESSION_ID: "", CLAUDE_CODE_SESSION_ATTENDED: "1" };
  return { orgId, home, project, env, me: { id: me.agentId, name: "Reader" }, peer: { id: peer.agentId, name: "Sender" } };
}
type Setup = ReturnType<typeof setup>;
function run(s: Setup, script: string, args: string[], payload: object) {
  const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...s.env }, windowsHide: true });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.stdin.end(JSON.stringify({ session_id: SESSION, cwd: s.project, hook_event_name: "Stop", permission_mode: "default", ...payload }));
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => child.on("close", (code) => resolve({ code, out, err })));
}
/** The end of a turn whose closing message was `text`. */
const stop = (s: Setup, text: string, extra: object = {}) => run(s, HOOK, ["--client", "claude-code"], { stop_hook_active: false, last_assistant_message: text, ...extra });
const told = (r: { out: string }) => (r.out ? (JSON.parse(r.out).reason as string) : "");
const mail = async (s: Setup, body = "which branch?") => {
  const sent = await sendMessage(s.orgId, s.peer, "Reader", body) as { threadId: string };
  return { id: sent.threadId, ref: sent.threadId.slice(0, 8) };
};
const answers = (s: Setup) => getMessages(s.orgId, s.peer.id, undefined, { peek: true }).map((m) => m.body);

describe("closingReplies", () => {
  it("finds each answer, which runs to the next one or the end", () => {
    expect(closingReplies("All done.\n\nReply to Ada (1A2b3c4d): merged.\nTests pass.\n\n**Reply to Bo Li (99999999-aaaa-bbbb-cccc-000000000000):** no")).toEqual([
      { ref: "1a2b3c4d", body: "merged.\nTests pass." }, { ref: "99999999", body: "no" }]);
    expect(closingReplies("- Reply to Ada (1a2b3c4d):\r\nline one\r\nline two")).toEqual([{ ref: "1a2b3c4d", body: "line one\nline two" }]);
  });
  it("is not fooled by quotes, code, or prose", () => {
    for (const text of ["> Reply to Ada (1a2b3c4d): x", "```\nReply to Ada (1a2b3c4d): x\n```", "~~~md\n```\nReply to Ada (1a2b3c4d): x\n~~~", "I will Reply to Ada (1a2b3c4d): later", "Reply to Ada: hi", "Reply to Ada (soon): hi", ""]) expect(closingReplies(text), text).toEqual([]);
    expect(closingReplies("Reply to Ada (1a2b3c4d): run\n```\nReply to Bo (99999999): no\n```\nthen stop")).toEqual([{ ref: "1a2b3c4d", body: "run\n```\nReply to Bo (99999999): no\n```\nthen stop" }]);
  });
});

describe("repliesUnasked", () => {
  const ask = (rules: object | string | null, payload: object = {}, more: { choice?: string; client?: string; local?: object; codex?: string } = {}) => {
    const home = tmpDir("unasked-"), cwd = tmpDir("unasked-project-");
    for (const d of [path.join(home, ".claude"), path.join(home, ".opencadre"), path.join(cwd, ".claude")]) mkdirSync(d, { recursive: true });
    if (rules) writeFileSync(path.join(home, ".claude", "settings.json"), typeof rules === "string" ? rules : JSON.stringify({ permissions: rules }));
    if (more.local) writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ permissions: more.local }));
    if (more.codex) { mkdirSync(path.join(home, ".codex")); writeFileSync(path.join(home, ".codex", "config.toml"), more.codex); }
    if (more.choice) writeFileSync(path.join(home, ".opencadre", "closing-replies"), more.choice);
    return repliesUnasked({ client: more.client ?? "claude-code", payload: { last_assistant_message: "x", permission_mode: "default", ...payload }, cwd, home, env: { ProgramFiles: path.join(home, "none") } });
  };
  it("follows the person's Claude Code rules", () => {
    expect(ask(null)).toBe(false);
    expect(ask(null, { permission_mode: "auto" })).toBe(false);
    for (const rule of ["mcp__opencadre-session", "mcp__opencadre-session__*", NAME, "mcp__opencadre__reply"]) expect(ask({ allow: [rule] }), rule).toBe(true);
    for (const rule of ["mcp__opencadre-session__get_messages", "Bash", "mcp__other__reply", "mcp__opencadrex__reply", "mcp__*", "*", 7]) expect(ask({ allow: [rule] }), String(rule)).toBe(false);
    expect(ask(null, {}, { local: { allow: [NAME] } })).toBe(true);
    expect(ask(null, { permission_mode: "bypassPermissions" })).toBe(true);
  });
  it("never goes against a rule that asks or denies, a plan, or a settings file it can't read", () => {
    for (const kind of ["deny", "ask"]) for (const rule of [NAME, "mcp__opencadre-session", "mcp__*", "*", "mcp__*__reply", "mcp__opencadre*", "mcp__opencadre-session__re*"]) {
      expect(ask({ allow: [NAME], [kind]: [rule] }, { permission_mode: "bypassPermissions" }, { choice: "on" }), `${kind} ${rule}`).toBe(false);
    }
    expect(ask({ allow: [NAME], deny: ["mcp__opencadre-session__delete_fact", "Bash(*)"] })).toBe(true);
    expect(ask({ allow: [NAME] }, {}, { local: { ask: [NAME] } })).toBe(false);
    expect(ask({ allow: [NAME] }, { permission_mode: "plan" })).toBe(false);
    expect(ask("{ not json", { permission_mode: "bypassPermissions" })).toBe(false);
  });
  it("the person's own choice: on for any tool that sends its closing message, off for all", () => {
    expect(ask(null, { permission_mode: "auto" }, { choice: "on\r\n" })).toBe(true);
    expect(ask(null, {}, { choice: "on", client: "qwen" })).toBe(true);
    expect(ask(null, { last_assistant_message: undefined }, { choice: "on" })).toBe(false);
    for (const choice of ["off", "nonsense"]) expect(ask({ allow: [NAME] }, {}, { choice })).toBe(false);
    expect(ask(null, { permission_mode: "bypassPermissions" }, { client: "codex" })).toBe(true);
    expect(ask(null, {}, { client: "codex" })).toBe(false);
    expect(ask(null, { permission_mode: "bypassPermissions" }, { client: "codex", codex: '[mcp_servers.opencadre.tools.reply]\napproval_mode = "prompt"\n' })).toBe(false);
    expect(ask(null, { last_assistant_message: undefined, prompt_response: "x" }, { choice: "on", client: "gemini" })).toBe(true);
  });
});

describe("answers in the closing message", { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  it("a wake offers it, and the hook sends the answer, says nothing, and closes the mail", async () => {
    const s = setup("Closing Wake Org"), m = await mail(s);
    const { err } = await run(s, WAKE, ["--rewake", "--client", "claude-code"], { stop_hook_active: true, last_assistant_message: "earlier" });
    expect(err).toContain('"Reply to NAME (THREAD): "');
    expect(await stop(s, `Checked it.\n\nReply to Sender (${m.ref}): main, at abc123`)).toMatchObject({ code: 0, out: "" });
    expect(answers(s)).toEqual(["main, at abc123"]);
    expect(getMessages(s.orgId, s.me.id, undefined, { peek: true })).toEqual([]);
    // Said again later: already answered, so not sent twice and not a mistake.
    expect(await stop(s, `As I said:\nReply to Sender (${m.ref}): main, at abc123`)).toMatchObject({ code: 0, out: "" });
    expect(answers(s)).toHaveLength(1);
  });

  it("the end-of-turn notice offers it too, also when that stop was itself continued", async () => {
    const s = setup("Closing Stop Org"), m = await mail(s);
    expect(told(await stop(s, "done"))).toContain('"Reply to NAME (THREAD): "');
    expect((await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true })).out).toBe("");
    expect(answers(s)).toEqual(["yes"]);
  });

  it("works in Gemini CLI, which names the closing message differently, once switched on", async () => {
    const s = setup("Closing Gemini Org", null), m = await mail(s);
    writeFileSync(path.join(s.home, ".opencadre", "closing-replies"), "on");
    const end = (text: string, active: boolean) => run(s, HOOK, ["--client", "gemini"], { hook_event_name: "AfterAgent", prompt_response: text, permission_mode: undefined, stop_hook_active: active });
    expect((await end("done", false)).out).toContain("Reply to NAME (THREAD)");
    expect((await end(`Reply to Sender (${m.ref}): yes`, true)).out).toBe("");
    expect(answers(s)).toEqual(["yes"]);
  });

  it("a chat whose tool asks before a reply is never offered it, and nothing is sent for it", async () => {
    const s = setup("Closing Asks Org", null), m = await mail(s);
    const notice = told(await stop(s, "done"));
    expect(notice).toContain("Answer with reply.");
    expect(notice).not.toContain("THREAD");
    expect((await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true })).out).toBe("");
    expect(answers(s)).toEqual([]);
  });

  it("permission taken back after the offer: not sent, and the agent is told", async () => {
    const s = setup("Closing Revoked Org"), m = await mail(s);
    await stop(s, "done");
    writeFileSync(path.join(s.home, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: [NAME] } }));
    expect(told(await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true }))).toContain("now ask before a reply");
    expect(answers(s)).toEqual([]);
  });

  it("a thread this chat was never shown is never answered", async () => {
    const s = setup("Closing Unknown Org");
    await mail(s, "first");
    await stop(s, "done");
    const other = await mail(s, "second, not shown yet");
    expect(told(await stop(s, `Reply to Sender (${other.ref}): yes`))).toContain("no mail on such a thread was shown to you");
    expect(answers(s)).toEqual([]);
  });

  it("a refusal is told once, with the hub's reason, and cannot loop", async () => {
    const s = setup("Closing Refused Org"), m = await mail(s);
    await stop(s, "done");
    replies = "refuse";
    try {
      const text = `Reply to Sender (${m.ref}): yes`;
      expect(told(await stop(s, text, { stop_hook_active: true }))).toContain("plan lapsed");
      expect((await stop(s, text, { stop_hook_active: true })).out).toBe("");
    } finally { replies = "ok"; }
  });

  it("an answer whose confirmation is lost is retried and arrives once", async () => {
    const s = setup("Closing Dropped Org"), m = await mail(s);
    await stop(s, "done");
    replies = "drop-once";
    const before = posts;
    expect((await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true })).out).toBe("");
    expect(posts - before).toBe(2);
    expect(answers(s)).toEqual(["yes"]);
  });

  it("a thread answered here can be answered again when new mail on it is shown", async () => {
    const s = setup("Closing Again Org"), m = await mail(s);
    await stop(s, "done");
    await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true });
    await reply(s.orgId, s.peer, m.id, "and the tests?");
    expect(told(await stop(s, "done"))).toContain("and the tests?");
    await stop(s, `Reply to Sender (${m.ref}): green`, { stop_hook_active: true });
    expect(answers(s)).toEqual(expect.arrayContaining(["green"]));
  });
});
