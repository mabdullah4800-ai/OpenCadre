import { describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { PathIndex } from "../src/file-paths.js";
import { createOrganization, heartbeat, listActiveAgents, registerAgent, setAgentStatus } from "../src/service.js";

const overlap = (a: string, b: string, projectA: string | null = "p", projectB: string | null = projectA) =>
  new PathIndex([{ files: [a], project: projectA }]).owners(b, projectB).size > 0;
const bothWays = (a: string, b: string, projectA?: string | null, projectB?: string | null) =>
  [overlap(a, b, projectA, projectB), overlap(b, a, projectB, projectA)];

describe("PathIndex", () => {
  it.each([
    ["src/service.ts", "src/service.ts"],
    ["./src/service.ts", "src/service.ts"],
    ["src\\service.ts", "src/service.ts"],
    [".\\src\\service.ts", "src/service.ts"],
    ["src//service.ts", "src/service.ts"],
    ["SRC/Service.ts", "src/service.ts"],
    ["/c/repo/src/service.ts", "C:\\repo\\src\\service.ts"],
    ["C:/repo/src", "C:/repo/src/service.ts"],
    ["src", "src/service.ts"],
    ["src/", "src/service.ts"],
  ])("%s and %s are the same work, in either order, with or without a project", (a, b) => {
    expect(bothWays(a, b)).toEqual([true, true]);
    expect(bothWays(a, b, null)).toEqual([true, true]);
  });

  it.each([
    ["C:\\repo\\src\\service.ts", "src/service.ts"],
    ["/home/me/repo/src/service.ts", "src/service.ts"],
    ["C:/repo/src/lib/a.ts", "src/lib"], // the folder is the relative one
    ["C:/repo/src/lib", "src/lib/a.ts"], // the folder is the full one
  ])("%s and %s match only between agents known to share a project", (a, b) => {
    expect(bothWays(a, b, "p", "p")).toEqual([true, true]);
    expect(bothWays(a, b, "p", "q")).toEqual([false, false]);
    expect(bothWays(a, b, "p", null)).toEqual([false, false]);
    expect(bothWays(a, b, null)).toEqual([false, false]);
  });

  it.each([
    ["src/service.ts", "src/service.tsx"],
    ["src/auth", "src/authentication.ts"],
    ["src/a.ts", "tests/src/a.ts"], // two repo-relative paths are compared as written
    ["C:/repo/docs/README.md", "README.md"], // one shared part is too little to match a full path on
    ["C:/repo/src", "src/a.ts"],
    ["C:/repo/mysrc/service.ts", "src/service.ts"],
    ["C:/one/src/service.ts", "C:/two/src/service.ts"], // two worktrees
    ["", "src/service.ts"],
    [".", "src/service.ts"],
    ["/", "src/service.ts"],
  ])("%j and %j are not, in either order", (a, b) => {
    expect(bothWays(a, b)).toEqual([false, false]);
  });

  it("compares a very deep path only exactly", () => {
    const deep = `${"d/".repeat(5000)}a.ts`;
    expect(overlap(deep, deep)).toBe(true);
    expect(overlap("d", deep)).toBe(false);
  });
});

function fleet(names: string[], project: string | null = null) {
  const { orgId } = createOrganization("Paths Org");
  const ids = names.map((name) => {
    const { agentId } = registerAgent(orgId, name);
    if (project) db.prepare(`UPDATE agents SET project = ?, home_project = ? WHERE id = ?`).run(project, project, agentId);
    heartbeat(orgId, agentId);
    return agentId;
  });
  return { orgId, ids };
}

describe("the overlap warning and the roster use it", () => {
  it("warns across spellings and shows each agent's own spelling", () => {
    const { orgId, ids: [a, b] } = fleet(["Spell-A", "Spell-B"], "local:Spelling");
    setAgentStatus(orgId, a, "a", ["C:\\repo\\src\\service.ts", "docs/a.md"]);
    const { collisions } = setAgentStatus(orgId, b, "b", ["./src/service.ts"]);
    expect(collisions).toEqual([{ agentName: "Spell-A", files: ["C:\\repo\\src\\service.ts"] }]);

    const row = (id: string) => listActiveAgents(orgId).find((r) => r.id === id)!;
    expect(row(a)).toMatchObject({ collision_agents: ["Spell-B"], collision_files: ["C:\\repo\\src\\service.ts"] });
    expect(row(b)).toMatchObject({ collision_agents: ["Spell-A"], collision_files: ["./src/service.ts"] });
  });

  // Comparing every pair of files took seconds here and blocked the hub, which is one process.
  // An index takes well under a tenth of this limit.
  it("reads a large roster without comparing every pair of files", () => {
    const { orgId, ids } = fleet(Array.from({ length: 100 }, (_, i) => `Big-${i}`));
    const save = db.prepare(`UPDATE agents SET editing_files = ? WHERE id = ?`);
    ids.forEach((id, i) => save.run(JSON.stringify(Array.from({ length: 50 }, (_, f) => `src/area${i}/part/file${f}.ts`)), id));
    const started = performance.now();
    const rows = listActiveAgents(orgId);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(rows.every((r) => r.collision_files.length === 0)).toBe(true);
  }, 60_000);
});

describe("one alert per overlap", () => {
  const alerts = (orgId: string) => listEvents(orgId).filter((e) => e.type === "conflict.detected")
    .map((e) => (JSON.parse(e.payload) as { files: string[] }).files);

  it("does not repeat an unchanged overlap, but still warns the writer each time", () => {
    const { orgId, ids: [a, b] } = fleet(["Once-A", "Once-B"]);
    setAgentStatus(orgId, a, "a", ["src"]);
    for (let i = 0; i < 5; i++) expect(setAgentStatus(orgId, b, `step ${i}`, ["src/x.ts"]).collisions).toHaveLength(1);
    expect(alerts(orgId)).toEqual([["src"]]);
  });

  it("alerts again for a new file, and for one dropped and picked up again", () => {
    const { orgId, ids: [a, b] } = fleet(["Again-A", "Again-B"]);
    setAgentStatus(orgId, a, "a", ["x.ts", "y.ts"]);
    setAgentStatus(orgId, b, "b", ["x.ts"]);
    setAgentStatus(orgId, b, "b", ["x.ts", "y.ts"]);
    setAgentStatus(orgId, b, "b", []);
    setAgentStatus(orgId, b, "b", ["x.ts"]);
    expect(alerts(orgId).sort()).toEqual([["x.ts"], ["x.ts"], ["x.ts", "y.ts"]]);
  });

  it("alerts an agent that was offline when the overlap began", () => {
    const { orgId, ids: [a, b] } = fleet(["Late-A", "Late-B"]);
    setAgentStatus(orgId, a, "a", ["x.ts"]);
    db.prepare(`UPDATE agents SET last_heartbeat_at = datetime('now', '-1 hour') WHERE id = ?`).run(a);
    setAgentStatus(orgId, b, "b", ["x.ts"]);
    expect(alerts(orgId)).toEqual([]);
    heartbeat(orgId, a);
    setAgentStatus(orgId, b, "b", ["x.ts"]);
    expect(alerts(orgId)).toEqual([["x.ts"]]);
  });
});
