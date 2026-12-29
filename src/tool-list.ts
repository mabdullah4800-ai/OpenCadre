import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

// THE SHORT TOOL LIST. Many coding tools put every MCP tool's definition into every request they send, so the full list
// (63 tools, about 38,000 characters) was paid for on every step of every chat, whether or not the chat used OpenCadre.
// A chat is now shown the few tools that make up over 80% of real calls, in short words, plus two that run any other by
// name. Nothing is removed: a hidden tool called by its own name still works, so a chat that already holds the old list
// keeps going, and both go through the same call path (validation, billing, retry ids) as a direct call.
//
// TWO, NOT ONE, because a coding tool decides from a tool's hints whether to ask a person first. Codex asks for anything
// marked destructive, so one entry marked that way would hold every read, and one not marked would let set_fact through
// unasked. more_tools runs the tools whose own hints are neither destructive nor open-world; more_tools_overwrite the rest.

/** Asks for every tool under its own name: this request header, or OPENCADRE_TOOL_LIST=full for the whole hub. */
export const TOOL_LIST_HEADER = "x-opencadre-tools";
const MORE = "more_tools";
const MORE_OVERWRITE = "more_tools_overwrite";

export function wantsFullToolList(header: unknown): boolean {
  return header === "full" || process.env.OPENCADRE_TOOL_LIST === "full";
}
/** These load a server's tools only when a chat needs them, and find them by name, so the short list would save them next
 * to nothing and hide the names: Codex (measured on 0.157.0: no difference), Cursor, OpenCode 2, Antigravity, Factory
 * Droid, Mistral Vibe and Grok (their docs or source, checked 2026-12-27). Not Claude Code: it does too, but not behind a
 * model proxy, where it sends every tool; nor Copilot CLI, where it depends on the model. */
const loadsOnDemand = (client: unknown) => typeof client === "string" && /^(codex|cursor|opencode|antigravity|droid|vibe|grok)/i.test(client);

const SHORT_DESCRIPTIONS: Record<string, string> = {
  get_messages: "Read your unread mail and mark it read (peek: leave it unread).",
  reply: "Answer on a message's thread, only if the sender needs an answer, a decision or a result: each reply starts a turn in their chat.",
  send_message: "Message another agent by name.",
  set_status: "Say what you're working on and the files you're changing, as paths from the repo root. Warns if another agent is editing one.",
  wait_for_message: "Wait for mail, only when a teammate's reply blocks you. Each return costs a full step: use timeoutSeconds 280 (in a code cell, one long yield), and never loop it to stand by. End your turn instead; if mail isn't delivered to you on its own, call get_messages when your next turn starts.",
  get_active_agents: "Who is online, their task and files.",
  get_awareness: "What changed that matters to you. Before shared edits and commits.",
  request_approval: "Ask a person BEFORE a risky action (deploy, delete, force push, spending, external email). Only APPROVED means go; PENDING: wait_for_approval.",
  // Listed under its own name: it sends data to an outside address, so a person who always allows more_tools_overwrite
  // must not have allowed this with it.
  register_webhook: "Set the URL called when mail arrives while you're offline; null clears it.",
};
/** Never run through another tool: a listed tool a person blocked by name must stay blocked, and approvals are a person's. */
const OWN_NAME_ONLY = new Set([...Object.keys(SHORT_DESCRIPTIONS), "decide_approval", MORE, MORE_OVERWRITE]);
/** Options too rare to show on every step. They still work, and more_tools help: true lists them. */
const RARE_FIELDS: Record<string, string[]> = {
  get_messages: ["since", "afterId"],
  wait_for_message: ["afterId", "limit"],
  get_awareness: ["since"],
  request_approval: ["approver", "expiresInSeconds", "category", "notifyOnly"],
};
/** Options a caller must know about: without toAgents a broadcast goes to everyone in the project. */
export const NAMED_OPTIONS: Record<string, string[]> = { broadcast_message: ["toAgents", "channel"], create_task: ["description"], complete_task: ["summary"], list_tasks: ["status"] };

type Schema = { properties?: Record<string, Record<string, unknown>>; required?: string[]; [key: string]: unknown };
const schemaOf = (tool: Tool): Schema => {
  const { $schema: _dialect, ...schema } = tool.inputSchema as Schema;
  return schema;
};

function shortTool(tool: Tool): Tool {
  const schema = schemaOf(tool);
  const properties = Object.fromEntries(Object.entries(schema.properties ?? {})
    .filter(([name]) => !RARE_FIELDS[tool.name]?.includes(name))
    .map(([name, field]) => [name, name === "requestId" ? { ...field, description: "Retry key: same id runs once." } : field]));
  return { ...tool, description: SHORT_DESCRIPTIONS[tool.name], inputSchema: { ...schema, properties } as Tool["inputSchema"] };
}

const signature = (tool: Tool) => {
  const args = [...(schemaOf(tool).required ?? []), ...(NAMED_OPTIONS[tool.name] ?? []).map((o) => `${o}?`)];
  return args.length ? `${tool.name}(${args.join(",")})` : tool.name;
};
const overwrites = (tool: Tool) => Boolean(tool.annotations?.destructiveHint || tool.annotations?.openWorldHint);

/** One tool in full, for a chat that asked or whose arguments did not fit. */
const describeTool = (tool: Tool) => `${tool.name}: ${tool.description}\nargs: ${JSON.stringify(schemaOf(tool))}`;

/** An entry that runs `tools` by name. The names sit on the `tool` argument, not in the description: some model providers
 * are reported to refuse a description over 1,024 characters. */
const runner = (name: string, title: string, description: string, tools: Tool[], strict: boolean): Tool => ({
  name,
  title,
  description,
  inputSchema: {
    type: "object",
    properties: {
      tool: { type: "string", description: tools.map(signature).join(" ") },
      args: { type: "object", additionalProperties: true },
      ...(name === MORE && { help: { type: "boolean" } }),
    },
    required: ["tool"],
  },
  annotations: { readOnlyHint: false, destructiveHint: strict, idempotentHint: false, openWorldHint: strict },
});

const text = (value: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: value }], ...(isError && { isError }) });

/** Gemini CLI adds this to every tool it offers and sends it on with the call: its own, never an argument of ours. */
const CLIENT_FIELDS = ["wait_for_previous"];

const Input = z.object({ tool: z.string(), args: z.union([z.record(z.string(), z.unknown()), z.string()]).nullish(), help: z.boolean().nullish() }).loose();

/** Shows this server's callers the short list. Call it after every tool is registered. */
export function installShortToolList(server: McpServer, client: unknown): void {
  type Handler = (request: unknown, extra: unknown) => Promise<unknown>;
  // The SDK keeps its own handlers here and offers no way to wrap them; tests/tool-list.test.ts fails if that changes.
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, Handler> })._requestHandlers;
  const listAll = handlers.get("tools/list")!;
  const callTool = handlers.get("tools/call")!;
  const all = async (extra: unknown) => ((await listAll({ method: "tools/list" }, extra)) as { tools: Tool[] }).tools;

  server.server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const tools = await all(extra);
    if (loadsOnDemand(client) || loadsOnDemand(server.server.getClientVersion()?.name)) return { tools };
    const hidden = tools.filter((t) => !OWN_NAME_ONLY.has(t.name));
    return {
      tools: [
        ...Object.keys(SHORT_DESCRIPTIONS).map((name) => shortTool(tools.find((t) => t.name === name)!)),
        runner(MORE, "More OpenCadre Tools", "Run any other OpenCadre tool by name. help: true explains any tool instead.", hidden.filter((t) => !overwrites(t)), false),
        runner(MORE_OVERWRITE, "More OpenCadre Tools (Overwrite)", "The same, for tools that replace or remove something.", hidden.filter(overwrites), true),
      ],
    };
  });

  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const via = request.params.name;
    if (via !== MORE && via !== MORE_OVERWRITE) return (await callTool(request, extra)) as CallToolResult;
    const input = Input.safeParse(request.params.arguments ?? {});
    if (!input.success) return text(`Error: ${via} takes tool (a tool's name) and args (an object with its arguments).`, true);
    const { tool: asked, args: given, help, ...beside } = input.data;
    // In Cursor every OpenCadre tool is shown with this prefix, so a model there may write it here too.
    const name = asked.replace(/^opencadre_/, "");
    const tool = (await all(extra)).find((t) => t.name === name);
    if (!tool) return text(`Error: OpenCadre has no tool named "${name.slice(0, 60)}".`, true);
    if (help) return text(describeTool(tool));
    if (OWN_NAME_ONLY.has(name)) {
      return text(name === "decide_approval" ? "Error: a person decides approvals, in OpenCadre." : `Error: call ${name} itself, not through ${via}.`, true);
    }
    // The person's coding tool judged the call by the entry it came through, so each tool runs only through its own.
    const right = overwrites(tool) ? MORE_OVERWRITE : MORE;
    if (via !== right) return text(`Error: ${name} runs through ${right}.`, true);
    let args: unknown = given ?? {};
    // Some models write a nested object as a JSON string.
    if (typeof args === "string") {
      try { args = JSON.parse(args || "{}"); } catch { args = null; }
      if (!args || typeof args !== "object" || Array.isArray(args)) return text(`Error: args must be an object.\n${describeTool(tool)}`, true);
    }
    // Arguments put beside `args` instead of inside it count too.
    for (const field of CLIENT_FIELDS) delete beside[field];
    const merged = { ...beside, ...(args as Record<string, unknown>) };
    // The caller may not have seen this tool's options, so a wrong one is an error here, never dropped: a broadcast that
    // lost its misspelled recipients would go to the whole project.
    const known = schemaOf(tool).properties ?? {};
    const unknown = Object.keys(merged).filter((key) => !Object.hasOwn(known, key));
    if (unknown.length) return text(`Error: ${name} has no argument ${unknown.slice(0, 5).map((k) => `"${k.slice(0, 40)}"`).join(", ")}, so it was not run.\n${describeTool(tool)}`, true);
    const result = (await callTool({ ...request, params: { ...request.params, name, arguments: merged } }, extra)) as CallToolResult;
    const first = result.content?.[0];
    // Wrong values: say what fits in the same answer, so putting it right takes one step, not two.
    if (result.isError && first?.type === "text" && first.text.includes(`Input validation error: Invalid arguments for tool ${name}:`)) {
      return text(`${first.text}\n${describeTool(tool)}`, true);
    }
    return result;
  });
}
