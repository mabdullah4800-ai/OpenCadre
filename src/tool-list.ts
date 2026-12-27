import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

// THE SHORT TOOL LIST. Many coding tools put every MCP tool's definition into every request they send, so the full list
// (63 tools, about 38,000 characters) was paid for on every step of every chat, whether or not the chat used OpenCadre.
// A chat is now shown the few tools that make up over 80% of real calls, in short words, plus `more_tools`, which runs any
// other by name. Nothing is removed: a hidden tool called by its own name still works, so a chat that already holds the
// old list keeps going, and more_tools goes through the same call path (validation, billing, retry ids) as a direct call.

/** Asks for every tool under its own name: this request header, or OPENCADRE_TOOL_LIST=full for the whole hub. */
export const TOOL_LIST_HEADER = "x-opencadre-tools";
export const MORE_TOOLS = "more_tools";

export function wantsFullToolList(header: unknown): boolean {
  return header === "full" || process.env.OPENCADRE_TOOL_LIST === "full";
}

const SHORT_DESCRIPTIONS: Record<string, string> = {
  get_messages: "Read your unread mail and mark it read (peek: leave it unread).",
  reply: "Answer on a message's thread, only if the sender needs an answer, a decision or a result: each reply starts a turn in their chat.",
  send_message: "Message another agent by name.",
  set_status: "Say what you're working on and the files you're changing. Warns if another agent is editing one.",
  wait_for_message: "Wait for mail, only when a teammate's reply blocks you. Each return costs a full step: use timeoutSeconds 280, and never loop it to stand by; end your turn instead.",
  get_active_agents: "Who is online, their task and files.",
  get_awareness: "What changed that matters to you. Before shared edits and commits.",
  request_approval: "Ask a person BEFORE a risky action (deploy, delete, force push, spending, external email). Only APPROVED means go; PENDING: wait_for_approval.",
  // Listed under its own name, not behind more_tools: it sends data to an outside address, so a person who allows
  // more_tools once must not have allowed this with it.
  register_webhook: "Set the URL called when mail arrives while you're offline; null clears it.",
};
/** Never run through more_tools: a listed tool a person blocked by name must stay blocked, and approvals are a person's. */
const OWN_NAME_ONLY = new Set([...Object.keys(SHORT_DESCRIPTIONS), "decide_approval", MORE_TOOLS]);
/** Options too rare to show on every step. They still work, and more_tools help: true lists them. */
const RARE_FIELDS: Record<string, string[]> = {
  get_messages: ["since", "afterId"],
  wait_for_message: ["afterId", "limit"],
  get_awareness: ["since"],
  request_approval: ["approver", "expiresInSeconds", "category", "notifyOnly"],
};
const SHORT_FIELDS: Record<string, string> = { requestId: "Retry key: same id runs once." };

type Schema = { type?: string; properties?: Record<string, Record<string, unknown>>; required?: string[]; [key: string]: unknown };

function shortTool(tool: Tool): Tool {
  const { $schema: _dialect, ...schema } = tool.inputSchema as Schema;
  const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([name]) => !RARE_FIELDS[tool.name]?.includes(name)).map(([name, field]) =>
    [name, SHORT_FIELDS[name] ? { ...field, description: SHORT_FIELDS[name] } : field]));
  return { ...tool, description: SHORT_DESCRIPTIONS[tool.name], inputSchema: { ...schema, properties } as Tool["inputSchema"] };
}

const signature = (tool: Tool) => {
  const required = (tool.inputSchema as Schema).required ?? [];
  return required.length ? `${tool.name}(${required.join(",")})` : tool.name;
};

/** One tool in full, for a chat that asked or whose arguments did not fit. */
function describeTool(tool: Tool): string {
  const { $schema: _dialect, ...schema } = tool.inputSchema as Schema;
  return `${tool.name}: ${tool.description}\nargs: ${JSON.stringify(schema)}`;
}

const text = (value: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: value }], ...(isError && { isError }) });

/** Shows this server's callers the short list. Call it after every tool is registered. */
export function installShortToolList(server: McpServer): void {
  type Handler = (request: unknown, extra: unknown) => Promise<unknown>;
  // The SDK keeps its own handlers here and offers no way to wrap them; tests/tool-list.test.ts fails if that changes.
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, Handler> })._requestHandlers;
  const listAll = handlers.get("tools/list")!;
  const callTool = handlers.get("tools/call")!;
  const all = async (extra: unknown) => ((await listAll({ method: "tools/list" }, extra)) as { tools: Tool[] }).tools;

  server.server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const tools = await all(extra);
    const hidden = tools.filter((t) => !OWN_NAME_ONLY.has(t.name));
    return {
      tools: [
        ...Object.keys(SHORT_DESCRIPTIONS).map((name) => shortTool(tools.find((t) => t.name === name)!)),
        {
          name: MORE_TOOLS,
          title: "More OpenCadre Tools",
          description: `Run any other OpenCadre tool. help: true explains any tool instead. Tools (required args): ${hidden.map(signature).join(" ")}`,
          inputSchema: { type: "object", properties: { tool: { type: "string" }, args: { type: "object", additionalProperties: true }, help: { type: "boolean" } }, required: ["tool"] },
          // The strictest of what it can run, so a coding tool that asks before a change still asks here.
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        } satisfies Tool,
      ],
    };
  });

  const Input = z.object({ tool: z.string(), args: z.union([z.record(z.string(), z.unknown()), z.string()]).nullish(), help: z.boolean().nullish() });
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (request.params.name !== MORE_TOOLS) return (await callTool(request, extra)) as CallToolResult;
    const input = Input.safeParse(request.params.arguments ?? {});
    if (!input.success) return text("Error: more_tools takes tool (a tool's name) and args (an object with its arguments).", true);
    const { help } = input.data;
    // In Cursor every OpenCadre tool is shown with this prefix, so a model there may write it here too.
    const name = input.data.tool.replace(/^opencadre_/, "");
    const tool = (await all(extra)).find((t) => t.name === name);
    if (!tool) return text(`Error: OpenCadre has no tool named "${name.slice(0, 60)}".`, true);
    if (help) return text(describeTool(tool));
    if (OWN_NAME_ONLY.has(name)) {
      return text(name === "decide_approval" ? "Error: a person decides approvals, in OpenCadre." : `Error: call ${name} itself, not through more_tools.`, true);
    }
    let args: unknown = input.data.args ?? {};
    // Some models write a nested object as a JSON string.
    if (typeof args === "string") {
      try { args = JSON.parse(args || "{}"); } catch { args = null; }
      if (!args || typeof args !== "object" || Array.isArray(args)) return text(`Error: args must be an object.\n${describeTool(tool)}`, true);
    }
    const result = (await callTool({ ...request, params: { ...request.params, name, arguments: args } }, extra)) as CallToolResult;
    const first = result.content?.[0];
    // Wrong arguments: say what they are in the same answer, so putting it right takes one step, not two.
    if (result.isError && first?.type === "text" && first.text.includes(`Input validation error: Invalid arguments for tool ${name}:`)) {
      return text(`${first.text}\n${describeTool(tool)}`, true);
    }
    return result;
  });
}
