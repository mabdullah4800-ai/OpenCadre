// Answering mail in the closing message: the hook sends it, so the agent spends no step on a reply call. Only where the
// person already lets this chat reply unasked, only on mail this chat was shown, and never lost without a word.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db } from "../src/db.js";
import { app } from "../src/rest.js";
import { createOrganization, getMessages, registerAgent, reply, sendMessage } from "../src/service.js";
import { chatSeat, closingText, mailSeat, noteMailShown, noteTurn, repliesUnasked } from "../scripts/opencadre-config.mjs";
import { closingReplies } from "../scripts/pure-ack.mjs";
import { SPAWN_TEST_TIMEOUT_MS } from "./helpers/spawn.js";
import { tmpDir } from "./helpers/tmp.js";

const WAKE = path.join(process.cwd(), "scripts", "opencadre-wake.mjs");
const HOOK = path.join(process.cwd(), "examples", "hooks", "opencadre-awareness.mjs");
let server: http.Server;
let baseUrl: string;
/** What happens to a reply request: "drop-once" cuts the connection after the hub has run it, "hang" never answers. */
let replies: "ok" | "drop-once" | "refuse" | "hang" = "ok";
let posts = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (/\/reply$/.test(req.url ?? "")) {
      posts++;
      if (replies === "hang") return;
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
  return { orgId, home, project, env, state, me: { id: me.agentId, name: "Reader" }, peer: { id: peer.agentId, name: "Sender" } };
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
/** Everything this chat's agent has sent, read or not. */
const answers = (s: Setup) => (db.prepare("SELECT body FROM messages WHERE org_id = ? AND from_agent_id = ? ORDER BY rowid").all(s.orgId, s.me.id) as { body: string }[]).map((m) => m.body);

describe("closingReplies", () => {
  const found = (text: string) => closingReplies(text).replies;
  it("finds each answer, which runs to the next one or the end", () => {
    expect(closingReplies("All done.\n\nReply to Ada (1A2b3c4d): merged.\nTests pass.\n\n**Reply to Bo Li (99999999-aaaa-bbbb-cccc-000000000000):** no")).toEqual({ replies: [
      { ref: "1a2b3c4d", body: "merged.\nTests pass." }, { ref: "99999999", body: "no" }], missed: [] });
    expect(found("- Reply to Ada (1a2b3c4d):\r\nline one\r\nline two")).toEqual([{ ref: "1a2b3c4d", body: "line one\nline two" }]);
  });
  it("takes the ways an agent writes the line", () => {
    for (const line of ["Reply to Ada (laptop) (1a2b3c4d): x", "Reply to Ada (`1a2b3c4d`): x", "Reply to Ada (thread 1a2b3c4d): x", "### Reply to Ada (1a2b3c4d): x", "1. Reply to Ada (1a2b3c4d): x", "*Reply to Ada (1a2b3c4d)*: x"]) expect(found(line), line).toEqual([{ ref: "1a2b3c4d", body: "x" }]);
    expect(found("```npm test``` passes.\nReply to Ada (1a2b3c4d): x")).toHaveLength(1);
  });
  it("never sends quotes, code or prose; what looks meant as an answer is named instead", () => {
    for (const text of ["> Reply to Ada (1a2b3c4d): x", "I will Reply to Ada (1a2b3c4d): later", "I replied to Ada.", ""]) expect(closingReplies(text), text).toEqual({ replies: [], missed: [] });
    for (const text of ["```\nReply to Ada (1a2b3c4d): x\n```", "~~~md\n```\nReply to Ada (1a2b3c4d): x\n~~~", "- ```\n  Reply to Ada (1a2b3c4d): x\n  ```", "    Reply to Ada (1a2b3c4d): x", "Reply to Ada: hi", "Reply to Ada (soon): hi", "Reply to Ada [1a2b3c4d]: hi"]) {
      expect(closingReplies(text).replies, text).toEqual([]);
      expect(closingReplies(text).missed, text).toHaveLength(1);
    }
    expect(found("Reply to Ada (1a2b3c4d): run\n```\nReply to Bo (99999999): no\n```\nthen stop")).toEqual([{ ref: "1a2b3c4d", body: "run\n```\nReply to Bo (99999999): no\n```\nthen stop" }]);
  });
  it("an answer meant for someone else is not sent to the agent above it", () => {
    expect(closingReplies("Reply to Ada (1a2b3c4d): yes\nReply to Bo [99999999]: the secret")).toEqual({ replies: [{ ref: "1a2b3c4d", body: "yes" }], missed: ["Reply to Bo [99999999]: the secret"] });
    // Words that only mention a reply and a commit are part of the answer.
    const body = "Two things:\nReply to PR 12 about deadbeef is posted.\nBlocker: do NOT merge main.";
    expect(closingReplies(`Reply to Ada (1a2b3c4d): ${body}`)).toEqual({ replies: [{ ref: "1a2b3c4d", body }], missed: [] });
  });
  it("stays fast on hostile text", () => {
    const start = Date.now();
    closingReplies(`Reply to ${"(1a2b3c4".repeat(20_000)}\n`.repeat(3) + " ".repeat(100_000));
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("repliesUnasked", () => {
  const ask = (rules: object | string | null, payload: object = {}, more: { choice?: string; client?: string; local?: object; above?: object; managed?: object; codex?: string; settings?: object; files?: Record<string, string>; transcript?: string | null } = {}) => {
    const home = tmpDir("unasked-"), repo = tmpDir("unasked-project-"), cwd = path.join(repo, "sub");
    if (more.above) { mkdirSync(path.join(repo, ".claude"), { recursive: true }); writeFileSync(path.join(repo, ".claude", "settings.local.json"), JSON.stringify({ permissions: more.above })); }
    if (more.managed) { mkdirSync(path.join(home, "none", "ClaudeCode"), { recursive: true }); writeFileSync(path.join(home, "none", "ClaudeCode", "managed-settings.json"), JSON.stringify(more.managed)); }
    for (const d of [path.join(home, ".claude"), path.join(home, ".opencadre"), path.join(cwd, ".claude")]) mkdirSync(d, { recursive: true });
    if (rules) writeFileSync(path.join(home, ".claude", "settings.json"), typeof rules === "string" ? rules : JSON.stringify({ permissions: rules }));
    if (more.local) writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ permissions: more.local }));
    if (more.codex) { mkdirSync(path.join(home, ".codex")); writeFileSync(path.join(home, ".codex", "config.toml"), more.codex); }
    if (more.choice) writeFileSync(path.join(home, ".opencadre", "closing-replies"), more.choice);
    if (more.settings) writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify(more.settings));
    for (const [name, text] of Object.entries(more.files ?? {})) { mkdirSync(path.dirname(path.join(home, name)), { recursive: true }); writeFileSync(path.join(home, name), text); }
    const transcript_path = path.join(home, "chat.jsonl");
    if (more.transcript !== null) writeFileSync(transcript_path, more.transcript ?? "");
    return repliesUnasked({ client: more.client ?? "claude-code", payload: { last_assistant_message: "x", permission_mode: "default", transcript_path, ...payload }, cwd, home, env: { ProgramFiles: path.join(home, "none"), ProgramData: path.join(home, "none") } });
  };
  /** A transcript in which a call of `tool` failed with `text`. */
  const failedCall = (tool: string, text: string) => [{ message: { content: [{ type: "tool_use", id: "t1", name: tool, input: {} }] } },
    { message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: text }] } }].map((l) => JSON.stringify(l)).join("\n");
  // The words of Claude Code 2.1.277.
  const REFUSED = "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Unsanctioned Communication].";
  // These write transcripts of many megabytes, which a slow disk needs time for.
  it("is on by default in auto mode, until auto mode refuses an OpenCadre call in that chat", { timeout: 60_000 }, () => {
    const auto = { permission_mode: "auto" };
    expect(ask(null, auto)).toBe(true);
    expect(ask(null, auto, { transcript: failedCall(NAME, REFUSED) })).toBe(false);
    expect(ask(null, auto, { transcript: failedCall(NAME, REFUSED), choice: "on" })).toBe(false);
    for (const tool of ["Bash", "mcp__opencadre-session__get_messages"]) expect(ask(null, auto, { transcript: failedCall(tool, REFUSED) }), "a refusal that isn't of a message").toBe(true);
    expect(ask(null, auto, { transcript: failedCall(NAME, "The user doesn't want to proceed with this tool use. The tool use was rejected") }), "the person's own no").toBe(false);
    expect(ask(null, auto, { transcript: Array(3).fill(failedCall("Bash", REFUSED)).join("\n") }), "auto mode now asks the person").toBe(false);
    expect(ask(null, auto, { transcript: failedCall(NAME, "HTTP 402: plan lapsed. The auto mode page has more.") }), "another failure").toBe(true);
    // Held because auto mode could not check it: off until an OpenCadre call gets through again.
    const held = failedCall(NAME, "claude-sonnet-5 is temporarily unavailable, so auto mode cannot determine the safety of this right now.");
    const passed = [{ type: "tool_use", id: "t3", name: NAME, input: {} }, { type: "tool_result", tool_use_id: "t3", content: "Reply sent." }].map((c) => JSON.stringify({ message: { content: [c] } })).join("\n");
    expect(ask(null, auto, { transcript: held })).toBe(false);
    expect(ask(null, auto, { transcript: `${held}\n${passed}` })).toBe(true);
    expect(ask(null, auto, { transcript: `${failedCall(NAME, REFUSED)}\n${passed}` }), "a refusal stands").toBe(false);
    const quoted = JSON.stringify({ message: { content: [{ type: "tool_result", tool_use_id: "t2", content: REFUSED }] } });
    expect(ask(null, auto, { transcript: quoted }), "the words in a file it read").toBe(true);
    const filler = `${"x".repeat(1_000_000)}\n`;
    expect(ask(null, auto, { transcript: `${filler.repeat(5)}${failedCall(NAME, REFUSED)}` }), "a long chat").toBe(false);
    expect(ask(null, auto, { transcript: `${filler.repeat(17)}${failedCall(NAME, REFUSED)}\n${filler.repeat(20)}` }), "a refusal long ago").toBe(false);
    expect(ask(null, auto, { transcript: `${filler.repeat(17)}${failedCall("Bash", REFUSED)}\n${filler.repeat(20)}` })).toBe(true);
    // The end that is always read begins between a call and its refusal.
    for (const [tool, expected] of [["Bash", true], [NAME, false]] as const) {
      const [call, refusal] = failedCall(tool, REFUSED).split("\n");
      expect(ask(null, auto, { transcript: `${filler.repeat(6)}${call}\n${"y".repeat(500_000)}\n${refusal}\n${filler.repeat(3)}${"z".repeat(700_000)}\n` }), `${tool}, cut`).toBe(expected);
    }
    const no = failedCall(NAME, "The user doesn't want to proceed with this tool use. The tool use was rejected");
    expect(ask(null, {}, { choice: "on", transcript: no }), "their no, with the switch on").toBe(false);
    const many = JSON.stringify({ message: { content: [{ type: "tool_result", tool_use_id: "t9", content: `${REFUSED} `.repeat(16_000) }] } }), before = Date.now();
    expect(ask(null, auto, { transcript: `${many}\n${filler.repeat(6)}` })).toBe(true);
    expect(Date.now() - before).toBeLessThan(15_000); // it was over a minute when every mention read the line again
    expect(ask(null, auto, { transcript: null }), "no transcript to look in").toBe(false);
    for (const kind of ["deny", "ask"]) expect(ask({ [kind]: [NAME] }, auto), kind).toBe(false);
    expect(ask(null, auto, { settings: { autoMode: { soft_deny: ["$defaults", "Never message other agents"] } } }), "their own rule for auto mode").toBe(false);
    expect(ask(null, auto, { settings: { autoMode: { soft_deny: ["$defaults", "Never touch the billing folder"] } } })).toBe(true);
    for (const mode of ["default", "acceptEdits", "dontAsk", "plan"]) expect(ask(null, { permission_mode: mode }), mode).toBe(false);
  });
  it("reads a chat's history once, then only what is new, a subagent's too", { timeout: 60_000 }, () => {
    const home = tmpDir("unasked-"), transcript_path = path.join(home, "chat.jsonl"), sub = path.join(home, "chat", "subagents", "agent-1.jsonl");
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    const now = () => repliesUnasked({ client: "claude-code", payload: { session_id: "h1", last_assistant_message: "x", permission_mode: "auto", transcript_path }, cwd: home, home, env: { ProgramFiles: home } });
    const filler = `${"x".repeat(1_000_000)}\n`;
    writeFileSync(transcript_path, filler.repeat(20));
    expect(now()).toBe(true);
    // More than the end that is always read arrives between two turns, with a refusal at its start.
    writeFileSync(transcript_path, `${filler.repeat(20)}${failedCall(NAME, REFUSED)}\n${filler.repeat(8)}`);
    expect(now()).toBe(false);
    writeFileSync(transcript_path, "");
    expect(now(), "it stands for the rest of the chat").toBe(false);
    rmSync(path.join(home, ".opencadre"), { recursive: true });
    expect(now()).toBe(true);
    mkdirSync(path.dirname(sub), { recursive: true }); writeFileSync(sub, failedCall(NAME, REFUSED));
    expect(now()).toBe(false);
  });
  it("Qwen Code and Grok: the same, with their own rules and their own word for a refusal", () => {
    const heard = { PermissionDenied: [{ hooks: [{ command: 'node "/h/opencadre-awareness.mjs" --client x' }] }] }, watched = JSON.stringify({ hooks: heard });
    const qwen = (mode: string, settings: object = {}) => ask(null, { permission_mode: mode }, { client: "qwen", files: { ".qwen/settings.json": JSON.stringify({ hooks: heard, ...settings }) } });
    for (const mode of ["auto", "yolo"]) expect(qwen(mode), mode).toBe(true);
    for (const mode of ["default", "auto_edit", "plan"]) expect(qwen(mode), mode).toBe(false);
    expect(qwen("yolo", { permissions: { ask: ["mcp__opencadre-session"] } })).toBe(false);
    expect(qwen("yolo", { tools: { exclude: [NAME] } })).toBe(false);
    expect(qwen("yolo", { mcpServers: { "opencadre-session": { excludeTools: ["reply"] } } })).toBe(false);
    expect(ask(null, { permission_mode: "auto" }, { client: "qwen" }), "an install that can't hear of a refusal").toBe(false);
    expect(qwen("auto", { hooks: { PermissionDenied: [{ hooks: [{ command: "node my-log.mjs" }] }] } }), "someone else's hook").toBe(false);
    const grok = (mode: string, config = "") => ask(null, { permission_mode: undefined, permissionMode: mode }, { client: "grok", files: { ".grok/hooks/opencadre.json": watched, ".grok/config.toml": config } });
    for (const mode of ["auto", "always-approve", "bypassPermissions"]) expect(grok(mode), mode).toBe(true);
    expect(grok("default")).toBe(false);
    expect(grok("auto", 'permission.rules = [\n { action = "ask", tool = "MCPTool" },\n]')).toBe(false);
    expect(grok("auto", '[permission]\nrules = [\n { action = "deny", tool = "MCPTool" },\n]')).toBe(false);
    expect(grok("auto", '[permission]\nrules = [\n { action = "deny", tool = "bash", pattern = "rm -rf *" },\n]')).toBe(true);
  });
  it("follows the person's Claude Code rules", () => {
    expect(ask(null)).toBe(false);
    for (const rule of ["mcp__opencadre-session", "mcp__opencadre-session__*", NAME, "mcp__opencadre__reply"]) expect(ask({ allow: [rule] }), rule).toBe(true);
    for (const rule of ["mcp__opencadre-session__get_messages", "Bash", "mcp__other__reply", "mcp__opencadrex__reply", "mcp__*", "*", 7, "mcp__opencadre-session__reply(priority:low)"]) expect(ask({ allow: [rule] }), String(rule)).toBe(false);
    expect(ask(null, {}, { local: { allow: [NAME] } })).toBe(true);
    expect(ask(null, { permission_mode: "bypassPermissions" })).toBe(true);
  });
  it("never goes against a rule that asks or denies, a plan, or a settings file it can't read", () => {
    for (const kind of ["deny", "ask"]) for (const rule of [NAME, "mcp__opencadre-session", "mcp__*", "*", "mcp__*__reply", "mcp__opencadre*", "mcp__opencadre-session__re*"]) {
      expect(ask({ allow: [NAME], [kind]: [rule] }, { permission_mode: "bypassPermissions" }, { choice: "on" }), `${kind} ${rule}`).toBe(false);
    }
    expect(ask({ allow: [NAME], deny: ["mcp__opencadre-session__delete_fact", "Bash(*)"] })).toBe(true);
    expect(ask({ allow: [NAME] }, {}, { local: { ask: [NAME] } })).toBe(false);
    expect(ask({ allow: [NAME] }, {}, { above: { deny: [NAME] } }), "a rule at the repository's root").toBe(false);
    expect(ask(null, {}, { above: { allow: [NAME] } }), "an allow rule there is not Claude Code's for this folder").toBe(false);
    expect(ask({ allow: [NAME] }, { permission_mode: "plan" })).toBe(false);
    expect(ask("{ not json", { permission_mode: "bypassPermissions" })).toBe(false);
  });
  it("a git worktree also follows its main checkout's rules", () => {
    const home = tmpDir("unasked-"), main = tmpDir("unasked-main-"), tree = tmpDir("unasked-tree-");
    mkdirSync(path.join(main, ".claude")); writeFileSync(path.join(main, ".claude", "settings.local.json"), JSON.stringify({ permissions: { deny: [NAME] } }));
    writeFileSync(path.join(tree, ".git"), `gitdir: ${main.replaceAll("\\", "/")}/.git/worktrees/tree\n`);
    expect(repliesUnasked({ client: "claude-code", payload: { last_assistant_message: "x", permission_mode: "bypassPermissions" }, cwd: tree, home, env: { ProgramFiles: home } })).toBe(false);
  });
  it.runIf(process.platform === "win32")("an organization that allows only its own rules is followed", () => {
    expect(ask({ allow: [NAME] }, {}, { managed: { allowManagedPermissionRulesOnly: true }, choice: "on" })).toBe(false);
    expect(ask(null, {}, { managed: { allowManagedPermissionRulesOnly: true, permissions: { allow: [NAME] } } })).toBe(true);
  });
  it("the person's own choice: on for any tool that sends its closing message, off for all", () => {
    expect(ask(null, { permission_mode: "auto" }, { choice: "on\r\n" })).toBe(true);
    expect(ask(null, {}, { choice: "on", client: "qwen" })).toBe(true);
    expect(ask(null, { last_assistant_message: undefined }, { choice: "on" })).toBe(false);
    for (const choice of ["off", "nonsense"]) expect(ask({ allow: [NAME] }, {}, { choice })).toBe(false);
    expect(ask(null, { permission_mode: "bypassPermissions" }, { client: "codex" })).toBe(true);
    // Codex asks before a connected tool only when the tool's own hints or a rule say so (its core/src/mcp_tool_call.rs).
    expect(ask(null, {}, { client: "codex" })).toBe(true);
    expect(ask(null, {}, { client: "codex", codex: '[mcp_servers.other]\ndefault_tools_approval_mode = "prompt"\n' })).toBe(true);
    expect(ask(null, {}, { client: "codex", codex: 'mcp_servers = { opencadre = { default_tools_approval_mode = "prompt" } }\n' })).toBe(false);
    expect(ask(null, {}, { client: "codex", choice: "on", codex: 'mcp_servers = { opencadre-session = { default_tools_approval_mode = "prompt" } }\n' }), "on does not beat a rule").toBe(false);
    expect(ask(null, {}, { client: "codex", codex: '[mcp_servers.opencadre-session.tools.delete_fact]\napproval_mode = "approve"\n[apps.mail.tools.send]\napproval_mode = "prompt"\n' }), "what they allowed, and another app's rule").toBe(true);
    expect(ask(null, {}, { client: "codex", files: { ".codex/requirements.toml": 'allowed_approvals_reviewers = ["auto_review"]\n' } })).toBe(false);
    expect(ask(null, { permission_mode: "bypassPermissions" }, { client: "codex", codex: '[mcp_servers.opencadre.tools.reply]\napproval_mode = "prompt"\n' })).toBe(false);
    expect(ask(null, {}, { client: "codex", choice: "on", codex: '[mcp_servers.opencadre]\ndisabled_tools = ["reply"]\n' })).toBe(false);
    expect(ask(null, {}, { client: "codex", choice: "on", codex: '[mcp_servers.other]\ndisabled_tools = ["x"]\n' })).toBe(true);
    expect(ask(null, {}, { client: undefined, choice: "on" }), "client defaults to Claude Code in this helper").toBe(true);
    expect(repliesUnasked({ payload: { last_assistant_message: "x", permission_mode: "bypassPermissions" } }), "a hook that doesn't know its tool").toBe(false);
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
    // Said again later: already sent, so not sent twice and not a mistake.
    expect(await stop(s, `As I said:\nReply to Sender (${m.ref}): main, at abc123`)).toMatchObject({ code: 0, out: "" });
    expect(answers(s)).toHaveLength(1);
  });

  it("the end-of-turn notice offers it too, also when that stop was itself continued", async () => {
    const s = setup("Closing Stop Org"), m = await mail(s);
    expect(told(await stop(s, "done"))).toContain('"Reply to NAME (THREAD): "');
    expect((await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true })).out).toBe("");
    expect(answers(s)).toEqual(["yes"]);
  });

  it("a refusal Qwen Code or Grok reports turns it off for that chat only", async () => {
    await Promise.all(([["qwen", ".qwen/settings.json", { hook_event_name: "PermissionDenied", tool_name: NAME }], ["grok", ".grok/hooks/opencadre.json", { hook_event_name: "permission_denied", hookEventName: "permission_denied", toolName: "opencadre-session__reply" }]] as const).map(async ([client, file, denied]) => {
      const s = setup(`Closing Refused ${client} Org`, null);
      mkdirSync(path.dirname(path.join(s.home, file)), { recursive: true }); writeFileSync(path.join(s.home, file), '{"hooks":{"PermissionDenied":[{"hooks":[{"command":"node opencadre-awareness.mjs"}]}]}}');
      await mail(s);
      const end = (session: string) => run(s, HOOK, ["--client", client], { session_id: session, permission_mode: "auto", permissionMode: "auto", last_assistant_message: "done", reason: "end_turn" });
      expect((await run(s, HOOK, ["--client", client], { permission_mode: "auto", ...denied })).out).toBe("");
      expect((await end(SESSION)).out, client).not.toContain("Reply to NAME (THREAD)");
      await mail(s, "and the docs?");
      expect((await end("chat-2")).out, client).toContain("Reply to NAME (THREAD)");
    }));
  });

  it("works in auto mode with nothing set", async () => {
    const s = setup("Closing Auto Org", null), m = await mail(s), transcript_path = path.join(s.home, "chat.jsonl");
    writeFileSync(transcript_path, "");
    const auto = (text: string, extra: object = {}) => stop(s, text, { permission_mode: "auto", transcript_path, ...extra });
    expect(told(await auto("done"))).toContain("Reply to NAME (THREAD)");
    expect((await auto(`Reply to Sender (${m.ref}): yes`, { stop_hook_active: true })).out).toBe("");
    expect(answers(s)).toEqual(["yes"]);
  });

  // Each tool's own end-of-turn input, as its vendor documents it (closingText).
  const ends: Record<string, (text: string, active: boolean) => object> = {
    gemini: (text, active) => ({ hook_event_name: "AfterAgent", prompt_response: text, stop_hook_active: active }),
    qwen: (text, active) => ({ last_assistant_message: text, permission_mode: "yolo", stop_hook_active: active }),
    grok: (text, active) => ({ lastAssistantMessage: text, permissionMode: "bypassPermissions", reason: "end_turn", stopHookActive: active }),
    goose: (text) => ({ hook_event_name: undefined, event: "Stop", last_assistant_message: text }),
    vibe: (text) => ({ hook_event_name: "post_agent", response_text: text }),
  };
  it.each(Object.keys(ends))("works in %s once switched on", async (client) => {
    const s = setup(`Closing ${client} Org`, null), m = await mail(s);
    const end = (text: string, active: boolean) => run(s, HOOK, ["--client", client], { permission_mode: undefined, last_assistant_message: undefined, ...ends[client](text, active) });
    writeFileSync(path.join(s.home, ".opencadre", "closing-replies"), "on");
    const notice = (await end("done", false)).out;
    expect(notice).toContain("Reply to NAME (THREAD)");
    expect((await end(`Reply to Sender (${m.ref}): yes`, true)).out).toBe("");
    expect(answers(s)).toEqual(["yes"]);
    expect(getMessages(s.orgId, s.me.id, undefined, { peek: true })).toEqual([]);
  });

  it("without the switch, a tool that doesn't say how it is allowed to work is told to use the reply tool", async () => {
    const out = await Promise.all(["gemini", "goose", "vibe"].map(async (client) => {
      const s = setup(`Closing Off ${client} Org`, null);
      await mail(s);
      return (await run(s, HOOK, ["--client", client], { permission_mode: undefined, last_assistant_message: undefined, ...ends[client]("done", false) })).out;
    }));
    for (const text of out) { expect(text).toContain("Answer with reply."); expect(text).not.toContain("THREAD"); }
  });

  it("works in Cursor, whose closing message comes to a hook of its own", async () => {
    const s = setup("Closing Cursor Org", null), m = await mail(s);
    writeFileSync(path.join(s.home, ".opencadre", "closing-replies"), "on");
    const cursor = (generation: string, event: string, extra: object) => run(s, HOOK, ["--client", "cursor"], { hook_event_name: event, conversation_id: SESSION, generation_id: generation, permission_mode: undefined, workspace_roots: [s.project], ...extra });
    const said = (generation: string, text: string) => cursor(generation, "afterAgentResponse", { text });
    const end = async (generation: string, loop_count: number) => (JSON.parse((await cursor(generation, "stop", { status: "completed", loop_count })).out || "{}") as { followup_message?: string }).followup_message ?? "";
    await said("g1", "Something private.");
    expect(readdirSync(path.join(s.home, ".opencadre", "state")).map((f) => readFileSync(path.join(s.home, ".opencadre", "state", f), "utf8")).join()).not.toContain("private");
    expect(await end("g1", 0)).toContain("Reply to NAME (THREAD)");
    await said("g2", `Done.\nReply to Sender (${m.ref}): yes`);
    expect(await end("g2", 1)).toBe("");
    expect(answers(s)).toEqual(["yes"]);
    // An earlier message of the turn came first, and the last one's hook runs while `stop` does.
    await reply(s.orgId, s.peer, m.id, "and the docs?");
    await said("g2b", "done");
    expect(await end("g2b", 0)).toContain("and the docs?");
    await said("g2c", "Let me check.");
    const [atStop] = await Promise.all([end("g2c", 1), new Promise((r) => setTimeout(r, 150)).then(() => said("g2c", `Reply to Sender (${m.ref}): written`))]);
    expect(atStop).toBe("");
    expect(answers(s)).toEqual(["yes", "written"]);
    // Offered, but the closing message of the next turn never arrives: said, not lost.
    await reply(s.orgId, s.peer, m.id, "and the tests?");
    await said("g3", "done");
    expect(await end("g3", 0)).toContain("and the tests?");
    expect(await end("g4", 1)).toContain("did not pass on your closing message");
    // A Cursor that never sent one is not offered it.
    const old = setup("Closing Old Cursor Org", null);
    writeFileSync(path.join(old.home, ".opencadre", "closing-replies"), "on");
    await mail(old);
    expect((await run(old, HOOK, ["--client", "cursor"], { hook_event_name: "stop", conversation_id: SESSION, generation_id: "g1", status: "completed", loop_count: 0, last_assistant_message: undefined })).out).not.toContain("THREAD");
  });

  it("Grok cuts a very long closing message at its end, where the answers are: then it is not used", () => {
    expect(closingText({ lastAssistantMessage: "x".repeat(32_768) })).toBeNull();
    expect(closingText({ lastAssistantMessage: "x" })).toBe("x");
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
    expect(told(await stop(s, `Reply to Sender (${other.ref}): yes`))).toContain("no mail on that thread was shown to you");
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
    await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true });
    expect(answers(s), "the same words, for a new question").toEqual(["yes", "yes"]);
  });

  it("an offer is good for one turn: a later draft is not sent, and the agent is told, without a loop", async () => {
    const s = setup("Closing Later Org"), m = await mail(s);
    await stop(s, "done");
    await stop(s, "Looking into it.", { stop_hook_active: true });
    const draft = `Draft for you to check:\nReply to Sender (${m.ref}): we will pay 500`;
    expect(told(await stop(s, draft))).toContain("no mail on that thread was shown to you this turn");
    for (const again of [draft, `${draft} at most`]) expect((await stop(s, again, { stop_hook_active: true })).out).toBe("");
    expect(answers(s)).toEqual([]);
  });

  it("mentioning an answer that just went out does not keep the chat going", async () => {
    const s = setup("Closing Recap Org"), m = await mail(s);
    await stop(s, "done");
    await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true });
    const again = async (text: string) => stop(s, `Reply to Sender (${m.ref}): ${text}`, { stop_hook_active: true });
    expect((await again("yes")).out).toBe("");
    // Other words may be a new answer, so the agent hears once that they did not go out.
    expect(told(await again("NO, do not deploy"))).toContain("already went out, and this different text did not");
    for (const recap of ["already sent", "sent earlier: yes"]) expect((await again(recap)).out).toBe("");
    expect(answers(s)).toEqual(["yes"]);
  });

  it("an empty answer can be filled in at the next stop", async () => {
    const s = setup("Closing Refill Org"), m = await mail(s);
    await stop(s, "done");
    expect(told(await stop(s, `Reply to Sender (${m.ref}):`, { stop_hook_active: true }))).toContain("the answer was empty");
    expect((await stop(s, `Reply to Sender (${m.ref}): main`, { stop_hook_active: true })).out).toBe("");
    expect(answers(s)).toEqual(["main"]);
  });

  it("a short answer goes out even when the interim reply contains the same letters", async () => {
    const s = setup("Closing Short Org"), m = await mail(s, "is it green?");
    await stop(s, "done");
    await reply(s.orgId, s.me, m.id, "Not sure yet, looking now.");
    await stop(s, `Reply to Sender (${m.ref}): No`, { stop_hook_active: true });
    expect(answers(s)).toEqual(["Not sure yet, looking now.", "No"]);
  });

  it("the same short words for later mail that was not shown whole are reported, not dropped", async () => {
    const s = setup("Closing Same Words Org"), m = await mail(s);
    await stop(s, "done");
    await stop(s, `Reply to Sender (${m.ref}): Done.`, { stop_hook_active: true });
    await reply(s.orgId, s.peer, m.id, "x".repeat(3000));
    const file = path.join(s.state, readdirSync(s.state, { recursive: true }).map(String).find((f) => /mail-shown.*\.json$/.test(f))!);
    const note = JSON.parse(readFileSync(file, "utf8"));
    note.answered.sent[m.ref].at -= 60_000; // a minute later
    writeFileSync(file, JSON.stringify(note));
    expect(told(await stop(s, `Reply to Sender (${m.ref}): Done.`))).toContain("no mail on that thread was shown to you this turn");
  });

  it("the final answer goes out after an interim one with the reply tool", async () => {
    const s = setup("Closing Interim Org"), m = await mail(s, "is it green?");
    await stop(s, "done");
    await reply(s.orgId, s.me, m.id, "Looking, will report.");
    await stop(s, `Reply to Sender (${m.ref}): No, it is RED. Do not merge.`, { stop_hook_active: true });
    expect(answers(s)).toEqual(["Looking, will report.", "No, it is RED. Do not merge."]);
  });

  it("a wrong thread, an empty answer or a line in a code block is told once, never dropped, and cannot loop", async () => {
    const s = setup("Closing Wrong Org"), m = await mail(s);
    for (const text of ["Reply to Sender (00000000): yes", `Reply to Sender (${m.ref}):`, `\`\`\`\nReply to Sender (${m.ref}): yes\n\`\`\``]) {
      await reply(s.orgId, s.peer, m.id, `again ${text.length}`);
      expect(told(await stop(s, "done"))).toContain("Reply to NAME");
      expect(told(await stop(s, text, { stop_hook_active: true })), text).toContain("did not send 1 of the answers");
      expect((await stop(s, text, { stop_hook_active: true })).out).toBe("");
    }
    expect(answers(s)).toEqual([]);
  });

  it("an answer already given with the reply tool is not given again", async () => {
    const s = setup("Closing Both Org"), m = await mail(s);
    await stop(s, "done");
    await reply(s.orgId, s.me, m.id, "merged at abc123");
    expect((await stop(s, `- Reply to Sender (${m.ref}): Merged at  abc123`, { stop_hook_active: true })).out).toBe("");
    expect(answers(s)).toEqual(["merged at abc123"]);
  });

  it("a hub that hangs is reported inside the 10 seconds a coding tool gives a hook", async () => {
    const s = setup("Closing Hang Org"), m = await mail(s);
    await stop(s, "done");
    replies = "hang";
    try {
      const start = Date.now();
      expect(told(await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true }))).toContain("may or may not have arrived");
      expect(Date.now() - start).toBeLessThan(9000);
    } finally { replies = "ok"; }
  });

  it("a hook stopped in the middle of sending leaves a note, and the next one says so", async () => {
    const s = setup("Closing Killed Org"), m = await mail(s);
    await stop(s, "done");
    noteMailShown(s.state, mailSeat(s.env.OPENCADRE_KEY), SESSION, { offers: {}, sending: { [m.id]: Date.now() - 60_000 } });
    expect(told(await stop(s, "next"))).toContain("was stopped while sending it");
    expect((await stop(s, "next")).out).toBe("");
  });

  it("while the hub refuses the chat, an answer is reported rather than dropped", async () => {
    const s = setup("Closing Throttled Org"), m = await mail(s);
    await stop(s, "done");
    const tag = createHash("sha256").update(JSON.stringify([s.env.OPENCADRE_URL, s.env.OPENCADRE_KEY, "claude-code", SESSION, s.project])).digest("hex");
    writeFileSync(path.join(s.state, `opencadre-identity-retry-${tag}.json`), JSON.stringify({ kind: "throttle", retryAt: Date.now() + 60_000 }));
    expect(told(await stop(s, `Reply to Sender (${m.ref}): yes`, { stop_hook_active: true }))).toContain("refusing this chat for now");
  });
});
