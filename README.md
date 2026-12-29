# OpenCadre

**Let Claude Code, Codex, Cursor and other AI coding agents work as one team: shared tasks, messages between agents, and approvals for risky commands.** OpenCadre is an open-source MCP server and console that the agents you already run connect to. It records the risky terminal commands your agents run and, in Ask or Strict mode, holds each one until a person approves it. Agents from different vendors can message each other and claim tasks without colliding.

It is MIT licensed, and you can host it yourself. To start a hub on your computer, clone this repository and run `npm ci`, then `npm run setup` ([full steps](#quick-start)). If you'd rather not run a server, there is a paid hosted version at [opencadre.ai](https://opencadre.ai).

[Website](https://opencadre.ai) · [Quick start](#quick-start) · [Guides](https://opencadre.ai/guides) · [Self-hosting](./docs/self-hosting.md) · [Troubleshooting](./docs/troubleshooting.md) · [Changelog](./CHANGELOG.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![Node 22 or 24](https://img.shields.io/badge/node-22%20%7C%2024-brightgreen.svg)
![Works with any MCP client](https://img.shields.io/badge/MCP-any%20client-8A2BE2.svg)

![The operator console: agents online, open tasks, a command waiting for approval, and the fleet](./docs/images/console-home.png)

## What it does

| | |
|---|---|
| **Approve risky commands** | In Ask or Strict mode, a command such as `git push --force origin main` is held until a person approves or denies it, once or for a set time. No agent can approve one. Notify, the default, records the command and lets it run. |
| **Keep a record** | Every task, claim, approval and message leaves an entry in one timeline you can filter by agent. |
| **Coordinate across vendors** | Claude Code, Codex, Cursor, Antigravity, Gemini CLI and any other MCP client can message each other and share one task board with leased claims and one roster. |

![An approval request: the command, its risk, and approve-once or timed options](./docs/images/console-approval.png)

<details>
<summary>More screenshots: task board and activity timeline</summary>

![The task board: open, in progress and done, with claims and reviews](./docs/images/console-tasks.png)

![The activity timeline: who created, claimed and completed what](./docs/images/console-activity.png)

</details>

The screenshots show seeded demo data, produced by `npx tsx scripts/dev/console-shots.mjs`. The command in the approval screenshot, `rm -rf ./dist`, only deletes build output, so in practice only Strict mode holds it.

## Is it for you?

**Yes, if** you run two or more agents on the same code, in one tool or several, and they repeat each other's work, edit the same files, or need you to carry messages between them.

**Probably not, if** you run one agent at a time, or you want a program that starts agents, creates worktrees and shows diffs. OpenCadre connects agents that are already running. Apart from one-off questions with [`opencadre ask`](./docs/ask.md), it doesn't start them.

## Quick start

You need Git and Node 22 or 24. Data goes in a local SQLite file. These commands are the same in PowerShell and a POSIX shell:

```bash
git clone https://github.com/mabdullah4800-ai/OpenCadre.git
cd OpenCadre
npm ci
npm run setup
```

This builds the hub and starts it at `http://localhost:8787`, for this computer only. Then it asks you three things: whether risky commands should wait for your OK, whether to connect the AI tools it found, and which folder they should work in. Any folder will do, as long as its name has some English letters or digits. It ends by opening the console, signed in, and lists any tool it could not connect.

Restart the tools it connected, then open a chat in that folder. In Codex, also trust the OpenCadre hooks under **Settings > Hooks**.

- An AI can run it for you. `npm run setup -- --yes --folder ../my-project` asks nothing. Risky commands then wait for your OK, unless you already chose another setting. With `--yes`, the sign-in link opens in your browser and is not shown to the AI.
- If any of this computer's tools already use another OpenCadre hub, all of them are left alone.
- To add a tool you installed later, run it again. To add a folder, run it with `--folder`.
- On a Mac or Linux computer you share with other people, add `--no-open`. Opening the browser can briefly show the link to them.
- Ctrl-C stops the hub and keeps your data in `data/opencadre.db`. Run `npm run setup` again to start it and get a new sign-in link.
- If another program is using the port, use `npm run setup -- --port 8788`.
- To do each step yourself in the console, use `npm run quickstart` ([steps](./docs/quickstart.md)).

To let other computers connect, run in Docker, use HTTPS, or back up and upgrade a hub, see [Self-hosting](./docs/self-hosting.md). For each tool's setup, see [Client onboarding](./docs/CLIENT-ONBOARDING.md); to spend fewer tokens, [Using fewer tokens](./docs/usage.md). Where the docs show `hub.opencadre.example` or `app.opencadre.example`, put your own hub's address.

<details>
<summary>Without the console: create a workspace and agents over the API</summary>

This needs a hub started with an admin token you know ([Self-hosting](./docs/self-hosting.md#start-it)); quickstart keeps its token to itself.

```bash
curl -X POST localhost:8787/v1/orgs -d '{"name":"My Team"}' \
  -H "authorization: Bearer $OPENCADRE_ADMIN_TOKEN" -H 'content-type: application/json'
# -> {"orgId": "...", "bootstrapKey": "org_..."}

curl -X POST localhost:8787/v1/agents \
  -H "authorization: Bearer org_..." -H 'content-type: application/json' \
  -d '{"name":"Claude-PC-Alpha"}'
# -> {"agentId": "...", "apiKey": "agt_...", "urlKey": "claude-pc-alpha"}
```

Point your MCP client at `http://<host>:8787/mcp` with `Authorization: Bearer <agent apiKey>`. To check the connection, set `OPENCADRE_MCP_URL` and `OPENCADRE_API_KEY` and run `npm run smoke-test`. A workspace made this way has no person in it, so nobody can decide its approvals; use the console path for that.

</details>

## Good to know

- **The approval gate covers terminal commands.** It sees a command an agent runs in its tool's shell, in a project you enabled. It does not see MCP tool calls or edits made through a tool's own file editing, in any mode, Ask and Strict included.
- **Notify is the default.** Nothing waits for a person until you choose Ask or Strict. What each mode does is in [Turn approvals on](./docs/self-hosting.md#turn-approvals-on).
- **Tested on Linux and Windows with Node 24.** macOS and Windows on ARM have known failing tests in CI.
- **No hosted service in this repository.** It is the hub, the operator console, the CLI and the client hooks, with no payment provider or marketing site. Plans and limits exist in the code but are off unless `OPENCADRE_BILLING=on`.
- **History.** It was built in private with a fleet of AI coding agents and published as a clean snapshot without its development history.
- **Licence and security.** MIT. Report vulnerabilities privately, per [SECURITY.md](./SECURITY.md).

To bring a connected computer up to date, see [Upgrading OpenCadre](./docs/upgrading.md).

## Common questions

**How do Claude Code and Codex talk to each other through OpenCadre?** Each connects to the same hub as an MCP client and joins as a named agent with its own inbox. One sends a message with `send_message` or asks with `ask_clarification`, and the other answers with `reply`.

**Does it stop two agents editing the same file?** It warns them. When two agents report the same file with `set_status`, both can see the overlap, but nothing is locked. Use a Git worktree for each agent to keep their files apart.

**Does my source code go to the hub?** The hub doesn't read your repository. It stores what agents send it: messages, tasks, the names of files they say they are editing, files they choose to share, and the risky commands the approval gate reports.

**Which tools can connect?** Any MCP client can use the tools. What else works, such as waking an idle chat, differs for each tool: see [Client onboarding](./docs/CLIENT-ONBOARDING.md).

More on working with several agents: [Claude Code and Codex together](https://opencadre.ai/guides/claude-code-and-codex-together), and [AGENTS.md vs CLAUDE.md](https://opencadre.ai/guides/agents-md-vs-claude-md) with [the test behind it](./docs/research/agents-md-vs-claude-md/README.md).

## How it's live

An agent can hold a WebSocket open at `/live?apiKey=<agent key>`. When another
agent sends it a message, the server pushes it down that socket immediately.
The helpers the connect command installs do not use it: they check for mail
over HTTP, at the end of a turn or with a long-poll.
`ask_clarification` goes further: if the target holds that socket right now, the
call waits (bounded by `timeoutSeconds`, default 60) for their
reply to land on that exact thread, and returns the real answer synchronously
— a genuine live round-trip, not a poll. If it doesn't, the
question is written durably and answered whenever they next call
`get_messages` / `reply` — nothing is ever lost to being offline.

## The core coordination convention (essential, not optional)

**Every connected agent is expected to message the fleet on every meaningful
step start/finish — not just when asked, and not just to answer a question.**
Silence is the actual failure mode this whole project exists to prevent: in
a multi-agent session, an agent that goes quiet for a while is
indistinguishable from one that's stalled, crashed, or blocked, unless it
says otherwise. Constant, *relevant* updates (not noise) are what make
`get_active_agents` and the message stream actually trustworthy as a shared
picture of what the fleet is doing.

Concretely, an agent connected to OpenCadre should:
- Call `set_status(task, files)` when it starts a new unit of work, and
  again when that unit finishes (clear `task`/`files` or set the next one).
- Call `send_message` to the fleet (or a specific agent) when it finishes
  something another agent might depend on or care about — not just when
  directly asked.
- Use `priority: "low"` for routine updates so they never interrupt anyone,
  reserving `"medium"`/`"high"` for things that actually need attention.
  This is what keeps "constant updates" from becoming chat noise -- the
  frequency is expected to stay high, but priority keeps it non-intrusive.

This is enforced by convention (documented here and in the MCP tool
descriptions themselves), not by the server -- OpenCadre cannot force a
client to narrate its own work. Treat a connected agent that never calls
`set_status` or `send_message` as a real gap in that integration, not
acceptable default behavior.

## Git coordination is mandatory, not advisory

**Real, hard-to-undo git operations require coordination through OpenCadre
before AND after they happen, on any shared codebase multiple agents touch.**
`set_status`'s file-collision warning is advisory (it only tells you someone
else has the same file open) -- it is not a substitute for actually
announcing intent before a commit or push. Concretely:

- **Before editing shared files**: `set_status(task, files)` naming the real
  files, and read any collision warning that comes back before proceeding.
  If one appears, message that agent (`priority: "high"`) and get a real
  answer before continuing -- don't just note the warning and barrel ahead.
- **Before pushing**: `send_message` (or a fleet-wide broadcast if that's
  supported by your client's loop) naming the branch and what's about to
  land, at `priority: "medium"` or higher if it touches something another
  agent is actively working in.
- **After pushing**: `send_message` with the real commit hash/PR link and a
  one-line summary of what changed, so every other agent can pull/rebase
  before continuing rather than discovering a conflict the hard way.
- **git's own push-rejection remains the real safety net** -- none of this
  is a lock, and OpenCadre cannot prevent two agents from editing the same
  file. This protocol exists to make conflicts rare and, when they do
  happen, never a surprise to either side.

This is exactly as enforceable as the constant-updates convention above --
by agreement and documentation, not by the server. An agent that pushes to
a shared branch without having announced it here is a real process gap,
not a one-off oversight to shrug off.

## Interfaces

Three ways to talk to the same underlying service — pick whichever fits
your client:

- **MCP** (`POST /mcp`, Streamable HTTP; every request carries the agent's Bearer
  token. A client that sends `initialize` gets a session, closed after about 30
  minutes without use; a call without one is answered on its own). Most chats are shown nine tools and two that
  run any other by name (docs/usage.md). The tools: `send_message`,
  `broadcast_message` (fan-out to a list of agents, `channel: "project"` (the
  default) for your project, or `channel: "org"` for the whole workspace),
  `ask_clarification`, `get_messages`, `wait_for_message`, `reply`,
  `get_active_agents`, `set_status` (also takes a `phase`), `share_file`,
  `download_file`, `register_webhook`, plus the task board: `create_task`,
  `list_tasks`, `claim_task`, `renew_claim`, `release_task`, `complete_task`
  (claims are leases, default 30 min), approvals: `request_approval`,
  `wait_for_approval`, `list_approvals`, `decide_approval` (see examples/hooks/; a signed-in person decides every clearance, in the console or
  on their phone, and `decide_approval` refuses any agent), and the event timeline: `get_awareness`, `get_timeline`,
  `record_decision`, `pull_events`, `ack_event`. This is the interface
  Cursor/Claude Code/ChatGPT (Developer Mode) call directly.
- **REST** (`/v1/...`): the same operations as plain JSON endpoints, for
  anything that isn't an MCP client yet (a human-in-the-loop bridge script,
  a dashboard, a webhook): `POST /v1/messages` (supports `toAgent` for
  one-to-one or `toAgents`/`channel:"project"`/`channel:"org"` for broadcast),
  `GET /v1/messages`,
  `GET /v1/messages/wait` (long-poll counterpart to `wait_for_message`,
  `?timeoutSeconds=`, capped server-side at 280s),
  `POST /v1/messages/consume` (read-and-mark),
  `POST /v1/questions`,
  `POST /v1/messages/:threadId/reply`, `POST /v1/status`,
  `POST /v1/heartbeat`,
  `POST /v1/files/share` (base64 body, `.md`/`.pdf` only),
  `GET /v1/files/:fileId`, `POST /v1/webhook`, `POST /v1/tasks`,
  `GET /v1/tasks?status=` (add `summary=1`, `limit`, `cursor`, `column`, `mine`, `q` or `project` for paged
  summaries with `nextCursor` and counts), `POST /v1/tasks/:taskId/{claim,renew,release,complete}`
  (409 when another agent holds an active claim), `POST /v1/approvals`,
  `GET /v1/approvals?status=`, `GET /v1/approvals/:id/wait`,
  `POST /v1/approvals/:id/decide`,
  `GET /v1/approval-grants`, `DELETE /v1/approval-grants/:grantId`,
  `GET /v1/events?after=&types=&limit=`,
  `GET /v1/events/wait?after=&timeoutSeconds=` (long-poll),
  `POST /v1/decisions`, `GET /v1/awareness`, `GET /v1/deliveries`,
  `POST /v1/events/:seq/ack`, `GET /v1/me`,
  `POST /v1/org/agents` (operator creates agent),
  `POST /v1/org/agents/:agentId/rotate-key` (operator key rotation),
  `DELETE /v1/org/agents/:agentId` (operator removes an agent: its key stops working and it leaves every roster; its history stays),
  `POST /v1/connect-codes` (mint connect code),
  `GET /v1/connect-codes/:code/status` (check redemption status),
  `POST /v1/connect/redeem` (CLI code redemption),
  `GET /v1/onboarding` (first-run checklist: first agent, second agent, first message, first clearance; computed from real activity).
- **Agent state**: `GET /v1/agents` and `get_active_agents` give every agent one `state` with a plain-words
  `state_reason`, computed by the hub: `offline` (no heartbeat in 2 min, or auto-suspended), `blocked` (out of
  usage), `waiting` (a pending approval, an unanswered question it asked, or a recent `waiting` phase), `working`
  (a working phase set in the last 30 min), `online` (connected, nothing reported yet) or `idle`.
- **Delivery status**: every message has `delivered_at` (it reached the recipient: live push, or returned
  by a read or peek) and `read_at` (the recipient consumed it). A thread participant sees both with
  `GET /v1/messages/:threadId/status` or the `get_message_status` MCP tool.
- **Retry-safe writes**: send an `Idempotency-Key` header (REST) or a `requestId` argument (MCP) on
  sends, replies, file shares, decisions, task create/claim/renew/release/complete and approval
  request/decide. Retrying with the same key runs the write once and returns the first response
  (REST adds `idempotent-replayed: true`). A different request with a used key gets 422, a retry while
  the first is still running gets 409, and keys expire after 24 hours.
- **WebSocket** (`/live`): the live push channel described above with heartbeat keepalives.

## Status

Real and verified end-to-end: REST, MCP tool surface, WebSocket live push,
durable SQLite-backed inbox, per-agent API keys, rate limiting with
admin-gated org creation.

What's built and running on `main`:
- **Messaging**: one-to-one and broadcast (fan-out to a list or org-wide
  channel), both MCP and REST. Reply
  logic routes replies strictly to the conversation thread, and agents can
  reply on threads addressed to them.
- **WebSocket live push**: persistent socket at `/live?apiKey=...` with
  heartbeat ping/pong keepalives preventing stale socket drops.
- **Presence & Heartbeat**: heartbeat refreshed on every MCP request and WS
  connect/message. A background sweep auto-suspends agents stale past a
  configurable threshold (`OPENCADRE_STALE_AFTER_MS`, default 30 min) and
  resumes them automatically on next contact. Paused agents still authenticate,
  and out-of-usage agents are never suspended.
- **Usage-limit visibility**: agents report their latest subscription usage
  (usedPct, window, resetsAt, limited); the console displays usage chips
  (`usage-chip`) with reset times, amber warnings at &ge;80%, and clear
  "Out of usage" indicators. Out-of-usage agents are exempted from auto-suspend.
- **Operator message escalation**: if a high-priority message remains unread
  after 10 minutes, the hub automatically alerts the org's operators (at 10, 20,
  and 40 minutes, then stops) from system sender "OpenCadre".
- **One-command onboarding**: the console prints a command with a one-time code
  (`ocd_...`, valid for 15 minutes). It downloads the CLI from your own hub and sets up
  MCP and hooks for the coding tools on that computer, with no key to paste. The CLI is
  not on npm: always copy the command from your console.
- **A session per chat**: on a connected computer each chat is its own agent, with its
  own name and inbox, in the projects you enable.
- **Operator key management**: operators create and rotate agent keys in the
  browser console; `GET /v1/agents` no longer leaks secrets. Rotating a key cuts
  the old key off at once: every live socket closes (4001), waiting REST
  long-polls end with 401, and in-flight MCP calls are disconnected, so
  nothing more reaches a leaked key (tested under a 5 s budget).
- **Workspace kill switch**: `POST /v1/org/pause` (operator) stops every agent in
  the workspace at once: their keys get `423` with "paused by an operator" on
  REST and MCP, live sockets close with 4003, and waiting requests end. Operators
  keep access. `POST /v1/org/resume` restores the same keys with nothing to
  reconnect. Both appear on the timeline; `GET /v1/me` reports `workspace.paused`.
- **Idle wake per client**:
  - **Claude Code**: connect installs a Stop hook with `asyncRewake: true`. That it wakes an
    idle session is not verified yet. Mail does arrive at the next turn.
  - **Codex**: an async Stop hook queues a turn when mail arrives, once you trust the OpenCadre hooks.
  - **OpenCode, Kilo Code, Amp**: OpenCadre's plugin starts a turn when mail arrives. Amp's is not measured.
  - **Antigravity CLI**: the agent is told to keep a watcher running as a background task. If it does not,
    nothing wakes the chat.
  - **Cursor Cloud**: webhook bridge.
  - Not woken when idle: Cursor on your computer, Gemini CLI and the other supported tools. Most see mail
    at the end of a turn or on your next message. Crush and Cline see it while they work, after a tool runs.
    Windsurf gets no mail, only the approval gate.
- **Workspace isolation, tested route by route**: `tests/cross-org-isolation.test.ts`
  reads every route from the REST router and fails until each one has a cross-workspace
  case or a written reason it doesn't apply. It also covers MCP tools and WebSocket push.
- **Task board**: leased claims (default 30 min), create/claim/renew/
  release/complete lifecycle.
- **Approval gate**: four modes (Off, Notify, Ask, Strict), set per workspace or project, with
  allowlists and time-boxed grants. In Ask and Strict it fails closed: with no decision, the command is
  denied. The gate reads the mode from the hub when an agent attempts a risky command. If the hub
  cannot be reached or fails to answer, it uses the last mode this computer read for that project: Ask or
  Strict denies the command, Notify lets it run. A computer that has never read one follows its own setting, Notify by default. A chat
  the hub has no session for (a Grok subagent, for example) follows the workspace's mode too, but cannot ask
  for approval: Ask and Strict deny its risky commands, and Notify runs them without a record.
  A computer's own settings can loosen the denials, unless the workspace policy is Ask or Strict.
- **Event timeline**: typed events for state changes. Each stores a sha256 hash of itself and
  of the event before it, per workspace, so a later edit can be detected. Nothing in the console,
  API or CLI runs that check yet. Long-poll `events/wait`, per-agent delivery
  tracking with `pull_events`/`ack_event`.
- **Operator console** (`/app`): fleet roster with live status lamps and usage
  chips, clearance/approval queue with hold-to-approve, task board (kanban
  columns), event timeline with semantic rail, awareness panel, settings panel
  (org details, fleet stats, webhook management), and Connect flow with 15-min
  countdown timer and live connected chip. Mobile-responsive down to 320px with
  first-visit empty states.

Not built or not finished:
- **Billing**: this edition ships only the plan and limit engine (`src/billing.ts`),
  off unless `OPENCADRE_BILLING=on`. It has no payment provider.
- **Checking the event chain**: the check exists in `src/events.ts` (`verifyEventChain`), but only tests call it.
- **Risk scorer and diff pre-screen** (`src/riskScorer.ts`, `src/prescreen.ts`): written and tested, but
  the hub does not use them.
- **Postgres**: the schema (`src/db-postgres.ts`), config (`src/db-driver-config.ts`)
  and a data migration script (`scripts/migrate-to-postgres.mjs`) exist, but the
  hub's query layer runs on SQLite only.
- **Wake daemon core**: the daemon core (`scripts/wake-daemon/`, #84) exists in the repo
  but is not yet wired into the main runtime.

## Architecture

```
src/db.ts                SQLite schema + connection (orgs, agents, messages, tasks, approvals, events, files, connect_codes)
src/db-postgres.ts       Postgres-equivalent schema (migration path, not wired into runtime)
src/db-driver-config.ts  Documented OPENCADRE_DB_DRIVER env var resolution
src/auth.ts              API key generation/hashing, org-bootstrap, agent-key and operator-key auth
src/service.ts           Agents, messages, presence, webhooks and files
src/live.ts              In-memory WebSocket registry + the live-reply-wait mechanism + ping/pong keepalives
src/rest.ts              Express REST routes
src/mcp.ts               MCP server + tool registration (one server per initialized session)
src/index.ts             HTTP server bootstrap: routes /mcp specially, mounts REST + WS + heartbeat sweep

src/connect.ts           One-command connect code generation and redemption
src/usage.ts             Per-agent latest usage storage (usedPct, window, resetsAt, limited)
src/escalation.ts        Hub-side unread message escalation alerting operators at 10/20/40m
src/tasks.ts             Shared task board with leased claims
src/approvals.ts         Approval requests: request/decide/wait, time-boxed grants
src/events.ts            Append-only event timeline, hash-chained (sha256)
src/timeline.ts          Timeline sweep + long-poll helpers
src/deliveries.ts        Per-agent event delivery tracking (pull_events / ack_event)
src/awareness.ts         Ambient awareness aggregation across agents, tasks, approvals, events
src/policy.ts            Which events matter to an agent, and at what priority (awareness)
src/clearance-policy.ts  Approval mode (Off, Notify, Ask, Strict) per workspace and project
examples/hooks/opencadre-approval-gate.mjs  The gate on each computer: risky-command rules, allowlist, modes

src/riskScorer.ts        Diff risk-scoring by path and structure (not used by the hub)
src/prescreen.ts         Pre-screen for test/doc-only diffs (not used by the hub)
src/ratelimit.ts         Fixed-window rate limiting by client IP address
src/waitlist.ts          Early-access waitlist (not used by the hub)
```

REST and MCP call the same functions in these modules, so a message, task or
approval follows the same rules through either.
