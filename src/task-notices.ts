import { asData } from "./agent-text.js";
import { db } from "./db.js";
import { SYSTEM_SENDER } from "./escalation.js";
import { log } from "./log.js";
import { canSee } from "./scope.js";
import { isOnline, sendMessage, type Priority } from "./service.js";
import type { TaskRecord } from "./tasks.js";

/** Tells the agent a task's outcome concerns, as a message from the hub. An event can't do it: the wake watchers poll
 * only for messages, so an idle agent would never learn of it. Medium priority, so several notices close together
 * share one wake (the watcher's cooldown). Call these after the task's own transaction has committed: a notice that
 * can't be sent (the agent was removed, or its chat ended) never undoes the work it reports. */

const TITLE_CHARS = 120;
const TEXT_CHARS = 600;
const named = (task: TaskRecord) => `${asData(task.title, TITLE_CHARS)} (task ${task.id})`;

function notify(task: TaskRecord, agentId: string | null, body: string, priority: Priority = "medium"): void {
  // An agent that has lost access to the task's project is not told about its work.
  if (!agentId || !canSee({ orgId: task.org_id, agentId }, task.project_key)) return;
  // The message row is written before sendMessage first yields, so the notice exists when the caller answers.
  sendMessage(task.org_id, SYSTEM_SENDER, agentId, body, priority, null, { skipDuplicateCheck: true })
    // A removed agent or an ended chat can't be told, which is expected.
    .then((sent) => { if (!sent.ok) log.info("task notice not sent", { taskId: task.id, reason: sent.error }); })
    .catch((err: unknown) => log.warn("task notice failed", { taskId: task.id, error: err }));
}

/** To the creator: the work is done and waits for a review. Nothing when the creator did it. */
export function noticeCompleted(task: TaskRecord): void {
  if (task.created_by_agent_id === task.claimed_by_agent_id) return;
  const said = task.completion_summary ? ` Its summary: ${asData(task.completion_summary, TEXT_CHARS)}.` : "";
  notify(task, task.created_by_agent_id,
    `${task.claimed_by_agent_name} finished a task you created: ${named(task)}.${said} Check the work, then call accept_task, or reject_task with a note.`);
}

/** To the agent that did the work: it was sent back, and the claim is its own again. */
export function noticeRejected(task: TaskRecord, reviewerName: string): void {
  const note = task.review_note ? ` Note: ${asData(task.review_note, TEXT_CHARS)}.` : "";
  notify(task, task.claimed_by_agent_id,
    `${reviewerName} sent back your work on ${named(task)}.${note} You hold the claim again until ${task.lease_expires_at}. Fix it, then call complete_task, or release_task if you can't.`);
}

/** To the creator: the claim ran out. It wakes the creator only when the claimant is offline too; an agent that is
 * still online was told itself, and is often just slow to renew. */
export function noticeLeaseLapsed(task: TaskRecord): void {
  if (task.created_by_agent_id === task.claimed_by_agent_id) return;
  const row = db.prepare(`SELECT last_heartbeat_at FROM agents WHERE id = ? AND org_id = ?`)
    .get(task.claimed_by_agent_id, task.org_id) as { last_heartbeat_at: string | null } | undefined;
  const online = isOnline(row?.last_heartbeat_at ?? null);
  notify(task, task.created_by_agent_id,
    `${task.claimed_by_agent_name}'s claim on a task you created ran out: ${named(task)}. ${online
      ? "That agent is still online, so it may be working on it."
      : "That agent is offline, so the work may have stopped."} Another agent can take the task over, if none has yet.`,
    online ? "low" : "medium");
}
