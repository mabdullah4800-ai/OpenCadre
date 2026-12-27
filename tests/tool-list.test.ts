import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { handleMcpRequest } from "../src/mcp.js";
import { db } from "../src/db.js";
import { createOrganization, registerAgent } from "../src/service.js";
import { NAMED_OPTIONS } from "../src/tool-list.js";

// Most coding tools send every listed tool's definition with every request, so the list's size is a cost on every step
// of every chat (src/tool-list.ts). These hold it down, and prove a chat can still reach every tool.
let server: http.Server;
let url: URL;
const clients: Client[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      (req as unknown as { body: unknown }).body = raw ? JSON.parse(raw) : undefined;
      void handleMcpRequest(req, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await new Promise<void>((r) => server.close(() => r()));
});

async function connect(apiKey: string, headers: Record<string, string> = {}, name = "tool-list-test") {
  const client = new Client({ name, version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${apiKey}`, ...headers } } }));
  clients.push(client);
  return client;
}
const agent = (org: string) => registerAgent(createOrganization(org).orgId, "Ada").apiKey;
const said = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text;
const failed = (result: unknown) => Boolean((result as { isError?: boolean }).isError);
/** What a model is sent for these tools. */
const size = (tools: Array<{ name: string; description?: string; inputSchema: unknown }>) =>
  tools.reduce((n, t) => n + JSON.stringify({ name: t.name, description: t.description, input_schema: t.inputSchema }).length, 0);

describe("the short tool list", () => {
  it("costs a chat an eighth or less of the full one, and names every tool it leaves out", async () => {
    const key = agent("Short List Org");
    const short = (await (await connect(key)).listTools()).tools;
    const full = (await (await connect(key, { "x-opencadre-tools": "full" })).listTools()).tools;
    expect(short.map((t) => t.name)).toEqual(["get_messages", "reply", "send_message", "set_status", "wait_for_message", "get_active_agents", "get_awareness", "request_approval", "register_webhook", "more_tools", "more_tools_overwrite"]);
    expect(size(short)).toBeLessThan(4_750);
    expect(size(full) / size(short)).toBeGreaterThan(8);
    // Some model providers are reported to refuse a longer one, which would fail the whole request.
    for (const tool of short) expect(tool.description!.length, tool.name).toBeLessThan(1_024);
    const named = short.slice(-2).flatMap((t) => (t.inputSchema.properties as Record<string, { description: string }>).tool.description.split(" ").map((s) => s.replace(/\(.*/, "")));
    const reachable = new Set(named);
    expect(reachable.size).toBe(named.length);
    const shown = new Set(short.map((t) => t.name));
    // decide_approval is a person's: the hub refuses it for every agent, so nothing points a model at it.
    expect(full.map((t) => t.name).filter((n) => !shown.has(n) && !reachable.has(n))).toEqual(["decide_approval"]);
    expect(full.map((t) => t.name)).not.toContain("more_tools");
    for (const [name, options] of Object.entries(NAMED_OPTIONS)) for (const option of options) expect(full.find((t) => t.name === name)!.inputSchema.properties, name).toHaveProperty(option);
  });

  it("leaves the full list to coding tools that load tools only when needed, and to no other", async () => {
    const key = agent("On Demand Org");
    expect((await (await connect(key, {}, "codex-mcp-client")).listTools()).tools).toHaveLength(63);
    for (const client of ["codex", "cursor", "opencode", "antigravity", "droid", "vibe", "grok"]) expect((await (await connect(key, { "x-opencadre-client": client })).listTools()).tools, client).toHaveLength(63);
    for (const client of ["claude-code", "gemini", "qwen", "kilo", "cline", "goose", "crush", "copilot"]) expect((await (await connect(key, { "x-opencadre-client": client })).listTools()).tools, client).toHaveLength(11);
  });

  it("keeps each short tool's required arguments, title and hints as they are in the full list", async () => {
    const key = agent("Same Tools Org");
    const short = (await (await connect(key)).listTools()).tools;
    const full = new Map((await (await connect(key, { "x-opencadre-tools": "full" })).listTools()).tools.map((t) => [t.name, t]));
    for (const tool of short.filter((t) => !t.name.startsWith("more_tools"))) {
      const whole = full.get(tool.name)!;
      expect(tool.inputSchema.required ?? [], tool.name).toEqual(whole.inputSchema.required ?? []);
      expect(tool.annotations, tool.name).toEqual(whole.annotations);
      expect(tool.title, tool.name).toBe(whole.title);
      for (const name of Object.keys(tool.inputSchema.properties ?? {})) expect(whole.inputSchema.properties, `${tool.name}.${name}`).toHaveProperty(name);
      for (const name of (whole.inputSchema.required ?? [])) expect(tool.inputSchema.properties, `${tool.name}.${name}`).toHaveProperty(name);
    }
  });

  it("is off for the whole hub with OPENCADRE_TOOL_LIST=full", async () => {
    process.env.OPENCADRE_TOOL_LIST = "full";
    try {
      expect((await (await connect(agent("Full Hub Org"))).listTools()).tools).toHaveLength(63);
    } finally {
      delete process.env.OPENCADRE_TOOL_LIST;
    }
  });
});

describe("more_tools", () => {
  it("runs a hidden tool exactly as a direct call does", async () => {
    const client = await connect(agent("Run Org"));
    const made = said(await client.callTool({ name: "more_tools", arguments: { tool: "create_task", args: { title: "Ship it" } } }));
    expect(made).toContain("Ship it");
    expect(said(await client.callTool({ name: "more_tools", arguments: { tool: "list_tasks" } }))).toContain("Ship it");
    // Cursor shows every tool with a prefix, so its models write it here too.
    expect(said(await client.callTool({ name: "more_tools", arguments: { tool: "opencadre_list_tasks" } }))).toContain("Ship it");
    // A chat that still holds the old list keeps working.
    expect(said(await client.callTool({ name: "list_tasks", arguments: {} }))).toContain("Ship it");
  });

  it("takes arguments a model wrote as JSON text", async () => {
    const client = await connect(agent("Text Args Org"));
    expect(said(await client.callTool({ name: "more_tools_overwrite", arguments: { tool: "set_fact", args: JSON.stringify({ key: "port", value: "8080" }) } }))).toContain("port");
    expect(said(await client.callTool({ name: "more_tools", arguments: { tool: "get_fact", args: { key: "port" } } }))).toContain("8080");
    const bad = await client.callTool({ name: "more_tools", arguments: { tool: "get_fact", args: "port" } });
    expect(failed(bad)).toBe(true);
    expect(said(bad)).toContain("args must be an object");
  });

  it("replays a retried write instead of running it twice", async () => {
    const client = await connect(agent("Retry Org"));
    const call = { name: "more_tools", arguments: { tool: "create_task", args: { title: "Only once", requestId: "retry-key-1" } } };
    const first = said(await client.callTool(call));
    expect(said(await client.callTool(call))).toBe(first);
    expect(said(await client.callTool({ name: "list_tasks", arguments: {} })).match(/Only once/g)).toHaveLength(1);
  });

  it("answers wrong arguments with the right ones, in the same step", async () => {
    const client = await connect(agent("Wrong Args Org"));
    const result = await client.callTool({ name: "more_tools", arguments: { tool: "claim_task", args: { leaseSeconds: "soon" } } });
    expect(failed(result)).toBe(true);
    expect(said(result)).toContain("taskId is required");
    expect(said(result)).toContain('"leaseSeconds"');
  });

  it("refuses an argument the tool does not have, instead of dropping it", async () => {
    const { orgId } = createOrganization("Misspelled Org");
    const [ada, bob, cy] = ["Ada", "Bob", "Cy"].map((name) => registerAgent(orgId, name));
    const client = await connect(ada.apiKey);
    // Dropped, this would have gone to the whole project.
    const lost = await client.callTool({ name: "more_tools", arguments: { tool: "broadcast_message", args: { body: "for Bob", agents: ["Bob"] } } });
    expect(failed(lost)).toBe(true);
    expect(said(lost)).toContain('no argument "agents"');
    expect(said(lost)).toContain('"toAgents"');
    // Put beside args instead of inside it, an argument still counts.
    const sent = said(await client.callTool({ name: "more_tools", arguments: { tool: "broadcast_message", args: { body: "for Bob" }, toAgents: ["Bob"] } }));
    expect(sent).toContain("1 agent(s)");
    expect(said(await (await connect(cy.apiKey)).callTool({ name: "get_messages", arguments: {} }))).not.toContain("for Bob");
    expect(said(await (await connect(bob.apiKey)).callTool({ name: "get_messages", arguments: {} }))).toContain("for Bob");
    // Gemini CLI adds this field to every call; it is not the model's mistake.
    expect(said(await client.callTool({ name: "more_tools", arguments: { tool: "create_task", args: { title: "From Gemini" }, wait_for_previous: true } }))).toContain("From Gemini");
    const twice = { name: "more_tools", arguments: { tool: "create_task", args: { title: "One task" }, requestId: "retry-key-9" } };
    expect(said(await client.callTool(twice))).toBe(said(await client.callTool(twice)));
  });

  it("refuses a lapsed workspace's writes and keeps its reads, as a direct call does", async () => {
    const { orgId } = createOrganization("Lapsed Org");
    const client = await connect(registerAgent(orgId, "Ada").apiKey);
    const before = process.env.OPENCADRE_BILLING;
    process.env.OPENCADRE_BILLING = "on";
    db.prepare("UPDATE organizations SET plan = 'trial', trial_ends_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), orgId);
    try {
      const direct = await client.callTool({ name: "create_task", arguments: { title: "No" } });
      expect(failed(direct)).toBe(true);
      expect(await client.callTool({ name: "more_tools", arguments: { tool: "create_task", args: { title: "No" } } })).toEqual(direct);
      expect(failed(await client.callTool({ name: "more_tools", arguments: { tool: "list_tasks" } }))).toBe(false);
    } finally {
      if (before === undefined) delete process.env.OPENCADRE_BILLING; else process.env.OPENCADRE_BILLING = before;
    }
  });

  it("explains a tool without running it", async () => {
    const client = await connect(agent("Help Org"));
    const help = said(await client.callTool({ name: "more_tools", arguments: { tool: "create_task", args: { title: "Not made" }, help: true } }));
    expect(help).toContain('"title"');
    expect(said(await client.callTool({ name: "list_tasks", arguments: {} }))).not.toContain("Not made");
    // The options the short list leaves out can be looked up too.
    expect(said(await client.callTool({ name: "more_tools", arguments: { tool: "request_approval", help: true } }))).toContain('"notifyOnly"');
  });

  it("is no way around a listed tool a person blocked by name, and cannot decide approvals", async () => {
    const key = agent("Blocked Org");
    const client = await connect(key);
    const listed = (await client.listTools()).tools.map((t) => t.name);
    for (const tool of [...listed, "decide_approval"]) {
      const result = await client.callTool({ name: "more_tools", arguments: { tool, args: { toAgent: "Ada", body: "hi", url: "https://example.com" } } });
      expect(failed(result), tool).toBe(true);
    }
  });

  it("runs each tool only through the entry whose hints fit it, so a coding tool that asks before an overwrite still asks", async () => {
    const key = agent("Hints Org");
    const client = await connect(key);
    const [more, overwrite] = (await client.listTools()).tools.slice(-2);
    expect(more).toMatchObject({ name: "more_tools", title: expect.any(String), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } });
    expect(overwrite).toMatchObject({ name: "more_tools_overwrite", title: expect.any(String), annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } });
    const shown = new Set((await client.listTools()).tools.map((t) => t.name));
    for (const tool of (await (await connect(key, { "x-opencadre-tools": "full" })).listTools()).tools) {
      if (shown.has(tool.name) || tool.name === "decide_approval") continue;
      const strict = Boolean(tool.annotations!.destructiveHint || tool.annotations!.openWorldHint);
      const [right, wrong] = strict ? ["more_tools_overwrite", "more_tools"] : ["more_tools", "more_tools_overwrite"];
      const refused = await client.callTool({ name: wrong, arguments: { tool: tool.name, args: {} } });
      expect(failed(refused), tool.name).toBe(true);
      expect(said(refused), tool.name).toContain(`runs through ${right}`);
      // Every hidden tool is really reached: this argument is refused by the right entry, naming the tool's own.
      expect(said(await client.callTool({ name: right, arguments: { tool: tool.name, args: { zz: 1 } } })), tool.name).toContain(`${tool.name} has no argument "zz"`);
    }
  });

  it("says plainly when a tool does not exist", async () => {
    const client = await connect(agent("Unknown Org"));
    for (const tool of ["nope", "__proto__", "constructor", "toString"]) {
      const result = await client.callTool({ name: "more_tools", arguments: { tool } });
      expect(failed(result), tool).toBe(true);
      expect(said(result)).toContain("no tool named");
    }
    expect(failed(await client.callTool({ name: "more_tools", arguments: {} }))).toBe(true);
  });
});
