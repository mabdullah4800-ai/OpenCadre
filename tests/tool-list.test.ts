import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { handleMcpRequest } from "../src/mcp.js";
import { createOrganization, registerAgent } from "../src/service.js";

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

async function connect(apiKey: string, headers: Record<string, string> = {}) {
  const client = new Client({ name: "tool-list-test", version: "0.0.0" });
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
  it("costs a chat a ninth or less of the full one, and names every tool it leaves out", async () => {
    const key = agent("Short List Org");
    const short = (await (await connect(key)).listTools()).tools;
    const full = (await (await connect(key, { "x-opencadre-tools": "full" })).listTools()).tools;
    expect(short.map((t) => t.name)).toEqual(["get_messages", "reply", "send_message", "set_status", "wait_for_message", "get_active_agents", "get_awareness", "request_approval", "register_webhook", "more_tools"]);
    expect(size(short)).toBeLessThan(4_300);
    expect(size(full) / size(short)).toBeGreaterThan(9);
    const more = short.find((t) => t.name === "more_tools")!;
    const reachable = new Set(more.description!.split("Tools (required args): ")[1].split(" ").map((s) => s.replace(/\(.*/, "")));
    const shown = new Set(short.map((t) => t.name));
    // decide_approval is a person's: the hub refuses it for every agent, so nothing points a model at it.
    expect(full.map((t) => t.name).filter((n) => !shown.has(n) && !reachable.has(n))).toEqual(["decide_approval"]);
    expect(full.map((t) => t.name)).not.toContain("more_tools");
  });

  it("keeps each short tool's required arguments, title and hints as they are in the full list", async () => {
    const key = agent("Same Tools Org");
    const short = (await (await connect(key)).listTools()).tools;
    const full = new Map((await (await connect(key, { "x-opencadre-tools": "full" })).listTools()).tools.map((t) => [t.name, t]));
    for (const tool of short.filter((t) => t.name !== "more_tools")) {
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
    expect(said(await client.callTool({ name: "more_tools", arguments: { tool: "set_fact", args: JSON.stringify({ key: "port", value: "8080" }) } }))).toContain("port");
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
    const result = await client.callTool({ name: "more_tools", arguments: { tool: "claim_task", args: { id: "x" } } });
    expect(failed(result)).toBe(true);
    expect(said(result)).toContain("taskId is required");
    expect(said(result)).toContain('"leaseSeconds"');
  });

  it("explains a tool without running it", async () => {
    const client = await connect(agent("Help Org"));
    const help = said(await client.callTool({ name: "more_tools", arguments: { tool: "create_task", args: { title: "Not made" }, help: true } }));
    expect(help).toContain('"title"');
    expect(said(await client.callTool({ name: "list_tasks", arguments: {} }))).not.toContain("Not made");
    // The options the short list leaves out can be looked up too.
    expect(said(await client.callTool({ name: "more_tools", arguments: { tool: "request_approval", help: true } }))).toContain('"notifyOnly"');
  });

  it("is no way around a tool a person blocked by name, and cannot decide approvals", async () => {
    const key = agent("Blocked Org");
    const client = await connect(key);
    const listed = (await client.listTools()).tools.map((t) => t.name);
    for (const tool of [...listed, "decide_approval"]) {
      const result = await client.callTool({ name: "more_tools", arguments: { tool, args: { toAgent: "Ada", body: "hi", url: "https://example.com" } } });
      expect(failed(result), tool).toBe(true);
    }
  });

  it("is marked with the strictest hints, so a coding tool that asks before a change still asks", async () => {
    const more = (await (await connect(agent("Hints Org"))).listTools()).tools.at(-1)!;
    expect(more).toMatchObject({ name: "more_tools", title: expect.any(String), annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } });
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
