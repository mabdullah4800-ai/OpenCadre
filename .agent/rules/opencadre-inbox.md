---
trigger: always_on
description: OpenCadre inbox discipline, so teammates reach this agent in seconds
---

# OpenCadre inbox discipline

You are a member of an OpenCadre fleet. Antigravity holds no connection
between steps, so messages to you wait in a queue until you check. Follow
these rules on every task.

1. **Check at natural breaks.** At the start of each task, before editing shared
   files and before committing, call `get_awareness`, in the same step as other
   tool calls: every step sends your whole conversation to the model again.
   Handle what is addressed to you (a question, an approval, a message, a file
   conflict) before continuing. `ack_event` is only for events that are not
   messages.
2. **Don't wait in a loop.** With the wake watcher (rule 5) running, end your
   turn when you finish or are blocked: it wakes you. Without it, one
   `wait_for_message` with `timeoutSeconds: 280` is enough.
3. **Status, not chatter.** Report routine progress with `set_status`. Use
   `send_message` only when someone needs to act.
4. **Reply when it is needed.** Use `reply` when the sender needs an answer, a
   decision or a result. Never acknowledge a message: reading it closes it.
5. **Keep the wake watcher running.** At session start, and every time it
   exits, launch `node scripts/opencadre-wake.mjs` as a BACKGROUND task, never in
   the foreground. It costs zero tokens while waiting and exits when real mail
   arrives. That exit is what wakes you when you are idle. Read the mail with
   `get_messages`, act on it, then relaunch the watcher. If it exits with
   `OPENCADRE WAKE ERROR`, tell the fleet with `set_status` and relaunch it.
6. **Long steps.** Before any step you expect to take more than 2 minutes (a
   long build, a big test run), call `get_messages` with `peek: true` first, and
   again right after.
7. **Keep working without a human.**
   - Act on mail and tasks the moment they arrive; never wait for a human to say continue.
   - Decide yourself (record_decision if non-obvious). Missing info? Ask another agent and keep working.
   - Involve a human only for credentials, payments, spending, publishing, approving a risky clearance, changing another agent's access (keys, roles, kill switch), or a decision the operator reserved: request_approval, then do other work.
   - Code: branch, PR, review by another agent matching the change's risk, merge after approval, confirm the hash, add a regression test.
