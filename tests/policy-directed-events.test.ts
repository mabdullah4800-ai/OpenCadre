/** Every event the hub addresses to an agent must have a rule in src/policy.ts, or evaluate() drops it and the agent
 * never sees it. That happened to task.rejected, task.accepted, task.review_recorded and resource.lock_expired. */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAwareness } from "../src/awareness.js";
import type { EventRecord } from "../src/events.js";
import { evaluate } from "../src/policy.js";
import { createOrganization, registerAgent } from "../src/service.js";
import { claimTask, completeTask, createTask, rejectTask } from "../src/tasks.js";

const SRC = new URL("../src/", import.meta.url);
/** The literal type of each emitEvent call that names a target. A call whose type is computed is not seen here. */
const directedTypes = [...new Set(readdirSync(SRC).filter((f) => f.endsWith(".ts")).flatMap((f) =>
  [...readFileSync(new URL(f, SRC), "utf8").matchAll(/emitEvent\(\{([\s\S]*?)\}\);/g)]
    .filter((m) => /targetAgentId:/.test(m[1]))
    .flatMap((m) => m[1].match(/\btype: "([a-z_.]+)"/)?.[1] ?? [])))].sort();

describe("directed events reach the agent they name", () => {
  it("finds the emitters it is meant to check", () => {
    expect(directedTypes).toEqual(expect.arrayContaining(["task.rejected", "task.accepted", "task.lease_expired", "resource.lock_expired", "approval.decided"]));
  });

  it.each(directedTypes)("%s has a rule", (type) => {
    const event = { seq: 1, id: "e", org_id: "o", type, actor_agent_id: "other", actor_agent_name: "Other", subject_type: "task",
      subject_id: "s", target_agent_id: "me", payload: "{}", created_at: "2026-12-27 00:00:00" } as unknown as EventRecord;
    expect(evaluate(event, { agentId: "me", files: [] })).not.toBeNull();
  });

  it("shows rejected work with its note, and doesn't ask for an ack of it", () => {
    const { orgId } = createOrganization("Rejected Digest Org");
    const make = (name: string) => ({ id: registerAgent(orgId, name).agentId, name });
    const worker = make("Digest-Worker");
    const reviewer = make("Digest-Reviewer");
    const task = createTask(orgId, worker, { title: "Bounced" });
    claimTask(orgId, worker, task.id);
    completeTask(orgId, worker, task.id);
    rejectTask(orgId, reviewer, task.id, "missing a test");
    const { text, items } = getAwareness(orgId, worker.id);
    expect(items.map((i) => i.type)).toContain("task.rejected");
    expect(text).toMatch(/Digest-Reviewer sent back .*Bounced.*missing a test/);
    expect(text).not.toContain("ack_event");
  });
});
