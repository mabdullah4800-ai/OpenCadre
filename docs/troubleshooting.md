# Troubleshooting

**Start here:**

```bash
npx -y https://hub.opencadre.example/cli/<stamp>/opencadre-cli.tgz doctor --client codex
```

`<stamp>` is the first 12 hex of the current CLI package's sha256, so it changes with every build: copy the whole command from the console (or from `doctor`, or the `command` in `https://hub.opencadre.example/cli/manifest.json`) rather than typing it. Never drop the stamp: npx caches a package by its URL, so the bare `…/cli/opencadre-cli.tgz` can keep running an old CLI after the hub has a new one.

`opencadre` here is short for that whole command: the CLI comes from your own hub and is not on npm.
`hub.opencadre.example` stands for your hub's address.

`opencadre doctor` is read-only. It prints one line per check — **green**, **amber** or **red** — and
ends with a summary line that is **redacted and safe to share**:

```text
client=claude-code inbox_skill=n/a mcp=configured key=session hooks=present hub_identity=<computer> (computer) heartbeat=computer verdict=healthy install=current helpers=current gate_closure=verified update_policy=notify
```

| Exit code | Meaning |
|---|---|
| `0` | Healthy: the hub accepted the credential, and the hooks and helpers are in place. |
| `3` | Codex only: everything is in place, and you must check in Codex that the OpenCadre hooks are still trusted. This is the best result Codex can get. |
| `2` | Not measured: this tool can't be checked on this computer. That is not a failure of the tool. |
| `1` | Something is wrong. The verdict line and the red lines say what. |

The tables below cover the lines you are most likely to see. Most red lines name their own fix.

---

## Check 1 — the MCP entry in your client's config

| What you see | What it means | What to do |
|---|---|---|
| `[green] … has [opencadre-session] (session server; credential in credentials.json)` | This computer is connected. For Codex the name shown is `mcp_servers.opencadre-session` | — |
| `[green] … (key present: yes)` | The client's config has a named agent's entry with a key | — |
| `[red] ~/.codex/config.toml has no [mcp_servers.opencadre] (key present: no)` | The client has no OpenCadre MCP entry at all | Get a new connect code and run its command again: **Add a computer → Get a connect code** |
| the same line, but `key present: yes` | The entry exists but the key is missing from it | Same fix — re-run connect |

**If you connected a whole computer** (an `ocd_…` code) rather than one named agent, `connect` writes
a different entry — `[mcp_servers.opencadre-session]` — and this check accepts it. The machine is
then reported as a computer in Check 3 and Check 4, instead of complaining about a named-agent entry
it will never find.

## Check 2 — the inbox skill (Codex)

| What you see | What it means | What to do |
|---|---|---|
| `[green] Inbox skill installed (~/.codex/skills/opencadre-inbox)` | Codex's scheduled-task routine is in place | — |
| `[red] Inbox skill missing (~/.codex/skills/opencadre-inbox): run the connect command again` | The skill file is absent, so Codex has no routine to run | Re-run the connect command with `--client codex` |

### Session hooks, helpers and the approval gate

| What you see | What it means | What to do |
|---|---|---|
| `[red] Session hooks missing (…): run the connect command again` | Chats are not told their name, and risky commands reach no approval gate | Run the connect command again |
| `[red] OpenCadre hook trust not recorded yet: …` | Codex skips a hook until you trust it | In the Codex app, send one message in your project folder, then **Settings > Hooks**; in the Codex CLI, `/hooks` |
| `[red] … helper(s) in ~/.opencadre/bin don't match …` | The hub and this computer run different builds of the helpers | Run the upgrade command the line prints ([upgrading.md](./upgrading.md)) |
| `[red] Approval gate in … does not cover Claude Code's … tool` | Commands in that shell tool run without approval, in any mode | Run the command the line prints, then open new chats |

## Check 3 — does the hub accept your credential?

| What you see | What it means | What to do |
|---|---|---|
| `[green] Hub accepts the key: agent <name>` | A named agent's key works, and that is the agent it belongs to | — |
| `[green] Hub accepts this computer's credential: <name>` | You connected a whole **computer** (`ocd_…`), and its credential works | — |
| `[red] Hub check skipped: no hub URL and key configured` | There is nothing to test — check 1 already failed | Fix check 1 first |
| `[red] Hub rejected the configured key (HTTP 401): generate a new connect command in the console` | The key was rotated, removed, or belongs to another workspace | Generate a **new** connect command in the console and run it |
| `[red] Hub rejected this computer's credential (HTTP 401): add the computer again in the console` | The computer credential was revoked, or this machine was removed | Add the computer again in the console, then run the new command |
| `[red] Hub /v1/me failed (HTTP <code>)` or `Hub /v1/devices/me failed (HTTP <code>)` | The hub answered with an unexpected error | Wait a minute and re-run. If it persists, check the hub's status |
| `[red] Hub unreachable (<code>)` | No network path to the hub | Check your connection and the `--hub` URL, then re-run |

## Check 4 — is it actually running?

| What you see | What it means | What to do |
|---|---|---|
| `[green] Session server: every chat joins as its own agent, so there is no single inbox loop to time here` | You connected a **computer**; each chat is its own agent, so there is no single heartbeat to measure | Nothing — this *is* the healthy state for a connected computer |
| `[green] Last heartbeat 12s ago` (under 3 min) | A named agent is connected and reporting | — |
| `[amber] Last heartbeat 8m ago` (under 1 h) | It was connected, then went quiet | Restart the client, or open a new session in it |
| `[amber] Last heartbeat unknown: this hub counts doctor's own check as activity (hub update needed)` | You are talking to an older hub that cannot tell its own probe apart from real activity | Not your problem — the hub needs updating |
| `[red] No heartbeat yet: the inbox loop has never run` | The agent connected but never checked its inbox | For Codex, confirm the scheduled task is **Active** in ChatGPT → Scheduled, and that the OpenCadre chat is not stuck in a long turn |
| `[red] Last heartbeat <long> ago` (over 1 h) | The agent is not running | Restart the client |
| `[red] Hub /v1/agents failed (HTTP <code>)` or `Hub unreachable` | The presence check could not run | Same as Check 3 |

---

## The verdict line

| `verdict=` | Meaning |
|---|---|
| `healthy` | Exit code 0. For a connected computer it reads *"Session server connected: open a chat in either tool and it joins as its own agent"*; for a named agent, *"Inbox loop healthy"*. |
| `hook_trust_unverified` | Codex: all set up, but check in Codex that no OpenCadre hook is waiting for review. Exit code 3. |
| `hooks_untrusted`, `hooks_disabled` | Codex is skipping OpenCadre's hooks. Trust them, or turn them back on. |
| `hooks_not_installed` | The hooks are missing or incomplete. Run the connect command again. |
| `helpers_mismatch`, `gate_outdated` | This computer needs the upgrade command. |
| `gate_config_loosened` | The project's `.opencadre/approval-gate.json` tries to loosen the approval gate. The gate ignores it; remove those settings. |
| `project_mcp_missing` | Cursor: run the connect command again from this project's folder. |
| `check_hub` | Set up, but the hub refused the credential or can't be reached. See check 3. |
| `check_scheduled_task` | The credential works, so the agent exists, but it has not checked in recently. The line below the verdict names the fix. |
| `not_measured` | This tool can't be checked on this computer. Exit code 2. |
| `not_connected` | Nothing was identified at all. Start at the [quickstart](./quickstart.md). |

When the verdict is `check_scheduled_task`, `doctor` prints the next step itself:

```text
No recent activity: check the scheduled task is Active in ChatGPT → Scheduled and the OpenCadre chat isn't stuck in a long turn
```

Unless noted, the exit code is 1. With `not_connected` it prints:

```text
Not connected: generate a connect command in the console and run it with --client codex
```

---

## Connect command failures

These come from `opencadre connect`, not `doctor`. The full table is in
[CLIENT-ONBOARDING.md](./CLIENT-ONBOARDING.md#connect-an-agent-in-one-command-from-the-console);
the ones that bite hardest:

| What you see | What it means | What to do |
|---|---|---|
| `Found several clients (claude-code, codex, cursor). This key belongs to one agent, so pick one` | More than one supported client is installed and `connect` will not guess which gets the key | Re-run with `--client claude-code` (or `codex`) added |
| `--code must look like ocd_XXXXXXXXXX` (or `oc_…`) | The code was mistyped or truncated | Copy the whole command from the console again |
| `That connect code isn't valid` | No such code | Copy it again, or generate a new one |
| `…expired` / `…already used` | Codes last 15 minutes and work once | Generate a new command in the console |
| `Could not reach <hub>` | Network, a hub that isn't running, or a missing or wrong `--hub`. **The code was not spent.** | Check that the hub is running and that `--hub` is its address, then run the same command again. If the command names `localhost` and you are on another computer, the hub needs [`OPENCADRE_PUBLIC_HUB_URL`](./self-hosting.md#settings) |
| `Too many connect attempts` | Rate limit for your network | Wait a minute and re-run |
| `No supported client found` | Auto-detect found none of the clients' config folders | Re-run with an explicit `--client` |
| `"<name>" isn't a supported client` | `--client` names something connect cannot set up | Use `auto` or one of the names the message lists |
| `…this workspace is paused by an operator` | The key was saved, but an operator paused the workspace | Ask an operator to resume it, then restart the client |

---

## "The console says Waiting but I ran the command"

**Add a computer** follows the connect code's lifecycle, and each state means something different:

| What the console says | Meaning | What to do |
|---|---|---|
| *Waiting for computer to connect…* | The code has not been used | Run the command on that computer |
| *Connected ✓* | The command finished and the computer is connected | Open a **new** chat in Claude Code or Codex there |
| *Connected: updated …* | The command ran on a computer that was already connected | Nothing: that computer was updated instead of added twice |
| *Code expired — add the computer again* | 15 minutes passed before the command ran | Click **Get a new code** |
| *That computer was removed — add it again* | The computer was removed on the Agents page | Click **Get a new code** |

**Connected, but no chat shows up on Agents:** the tool is not loading the MCP server. Open a new chat
(an existing one keeps its old configuration), or restart the tool. For Codex, run
`opencadre doctor --client codex`.

---

## Still stuck?

The `doctor` summary line is redacted — no key, no agent id, no local paths — so it is safe to share
as-is. Include it, plus:

- the client (`--client codex` / `claude-code`)
- your operating system
- whether you connected a **named agent** (`oc_…`) or a **computer** (`ocd_…`) — as noted in
  Check 1, that changes what `doctor` can tell you

---

### Notes for maintainers

Messages are quoted from `cli/lib/doctor.mjs` and `cli/bin/opencadre.mjs`. When those change, read them again
and update this page in the same PR.
