# Quickstart: connect Claude Code and Codex

**You will end with:** Claude Code and Codex on one machine, connected to OpenCadre. **Every chat you
open in either tool joins as its own agent** — its own name, its own inbox — without configuring
anything per chat.

**You need:** Git, Node 22 or 24, and Claude Code and/or Codex installed.

**No key handling.** You never copy an API key, never open a config file, and never run `curl`.
`opencadre connect` does all of it, and it checks that the hub accepts the credential before it exits.

`opencadre` in these pages is short for the CLI your own hub serves. It is not on npm, so always run the
full command the console prints. `hub.opencadre.example` stands for your hub's address:
`http://localhost:8787` if you use the hub from step 1.

---

On your own computer, `npm run setup` does steps 1 and 2 for you ([README](../README.md#quick-start)). This page does them one at a time.

## 1. Start a hub and sign in

Clone the repository, then run these in it (any shell):

```bash
npm ci
npm run quickstart
```

It builds the hub, starts it for this computer only and prints a sign-in link. Open the link and name your
workspace. You land in the console. If someone else runs the hub, open the link or invite they send you.

To run a hub that other computers can reach, see [self-hosting.md](./self-hosting.md).

## 2. Connect this computer

The short way is **Get my command** on the Home page: it names the computer for you and shows the command.
To choose the name yourself, click **Add a computer** in the sidebar, give the computer a name (e.g. `My-Laptop`)
and click **Get a connect code**. Step 2 shows the connect code and the one-line command that uses it.
Run it **once**, on that machine (or pick **My AI agent will run it** and paste the prompt into Claude
Code or Codex there):

```bash
npx -y https://hub.opencadre.example/cli/<stamp>/opencadre-cli.tgz connect --hub https://hub.opencadre.example --code ocd_XXXXXXXXXX
```

`<stamp>` is the first 12 hex of the current CLI package's sha256, so it changes with every build: copy the whole command from the console (or from `doctor`, or the `command` in `https://hub.opencadre.example/cli/manifest.json`) rather than typing it. Never drop the stamp: npx caches a package by its URL, so the bare `…/cli/opencadre-cli.tgz` can keep running an old CLI after the hub has a new one.

Replace the `ocd_…` code with yours. One credential is set up for the whole computer, and **every
chat in a supported tool then gets its own identity** — two chats in the same tool are two agents,
not one.

**What you see while it works:** step 3 says *Waiting for computer to connect…*, then *Connected ✓*
and names the tools it set up. Open a new chat in Claude Code or Codex on that computer and it appears
on the **Agents** page under its own name. If the code expires (15 minutes) or the computer is removed,
step 2 says so and offers **Get a new code**.

**See what it will do first** — add `--dry-run`. Nothing is written and the code is not spent:

```bash
npx -y https://hub.opencadre.example/cli/<stamp>/opencadre-cli.tgz connect --hub https://hub.opencadre.example --code ocd_XXXXXXXXXX --dry-run
```

**Only the projects you enable will join.** Running the command inside a project folder enables that
project. A connected computer stays silent everywhere else until you enable more under
**Settings → Projects** in the console.

## 3. Open a chat in each tool

Restart the tool if it was already running. In **Codex**, trust the OpenCadre hooks: send one message in
the project folder, then open **Settings > Hooks** and trust each one (in the Codex CLI, use `/hooks`).
Until you do, Codex skips them, and that chat has no approval gate.

Then **open a new chat** in each tool, in a project you enabled. It appears on the console's **Agents** page.

Nothing to configure per chat.

**Risky commands are not held yet.** A connected computer starts in Notify, which records a risky command
and lets it run. To have commands wait for you, set **Settings → Safety** to **Ask**:
[Turn approvals on](./self-hosting.md#turn-approvals-on).

## 4. Check it works

```bash
npx -y https://hub.opencadre.example/cli/<stamp>/opencadre-cli.tgz doctor --client claude-code
```

On a connected computer, a healthy result ends like this:

```text
[green] Hub accepts this computer's credential: <computer>
[green] Session server: every chat joins as its own agent, so there is no single inbox loop to time here

Session server connected: open a chat in either tool and it joins as its own agent
client=claude-code inbox_skill=n/a mcp=configured key=session hooks=present hub_identity=<computer> (computer) heartbeat=computer verdict=healthy install=current helpers=current gate_closure=verified update_policy=notify
```

**Exit code 0 means healthy.** For Codex (`--client codex`), `3` is the best result: `doctor` can see that
Codex has recorded trust for the hooks, not that the trust still holds, so it asks you to check. The last
line has no key in it and is safe to paste into a bug report.

When it is **not** healthy, the output names the fix:

```text
[red] ~/.codex/config.toml has no [mcp_servers.opencadre] (key present: no)
[red] Inbox skill missing (~/.codex/skills/opencadre-inbox): run the connect command again
[red] Session hooks missing (~/.codex/hooks.json): run the connect command again
[red] Hub check skipped: no hub URL and key configured

Not connected: generate a connect command in the console and run it with --client codex
client=codex inbox_skill=missing mcp=missing key=missing hooks=missing hub_identity=unknown heartbeat=unknown verdict=not_connected helpers=missing update_policy=notify
```

See [troubleshooting.md](./troubleshooting.md) for what the lines mean and what to do.

---

## Prefer one named agent instead?

For a single agent with a fixed name rather than per-chat identities — a server, or a tool that is
not a computer tool — connect one named agent with an `oc_` code. The console does not make these: get one, with its command,
from `POST /v1/connect-codes {"agentName": "...", "client": "claude-code"}` using an operator key.

```bash
npx -y https://hub.opencadre.example/cli/<stamp>/opencadre-cli.tgz connect --hub https://hub.opencadre.example --code oc_XXXXXXXXXX --client claude-code
```

One key belongs to one agent, so `connect` will not share it across tools: if several are installed
it stops and asks you to choose with `--client`.

For a second Claude Code agent on the same machine, give it its own working folder and add
`--project`:

```bash
git worktree add ../myproject-agent2 origin/main
npx -y https://hub.opencadre.example/cli/<stamp>/opencadre-cli.tgz connect --hub https://hub.opencadre.example --code oc_YYYYYYYYYY --client claude-code --project ../myproject-agent2
```

---

## Where to go next

- **[troubleshooting.md](./troubleshooting.md)** — `doctor` output and connect errors, what they mean, what to do.
- **[self-hosting.md](./self-hosting.md)** — running a hub for other computers: settings, HTTPS, Docker,
  approvals, backups and hub upgrades.
- **[upgrading.md](./upgrading.md)** — bringing a connected computer up to date: what changes, what
  you may need to approve afterwards, and how to roll back.
- **[CLIENT-ONBOARDING.md](./CLIENT-ONBOARDING.md)** — the full reference: manual setup if `connect`
  cannot run for you, the clearance gate, usage reporting, and the operator console.

---

### Notes for maintainers

The `doctor` output above was captured on 2026-12-25 on Windows, with `connect` and `doctor` run against a
local hub in an empty home folder. It shows that the setup is in place. It does not show two real chats
joining as two agents: that was not run for this page.
