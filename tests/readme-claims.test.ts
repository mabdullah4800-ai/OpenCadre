// The README once said risky commands are held until a person approves them, while the default mode, Notify, only
// records them. It also gave a command that runs the npm package "opencadre", a name nobody here has registered:
// whoever registers it would receive the connect codes people paste. These keep both out. The first check knows the
// wordings below, not every way to say it, and it can also stop a true sentence: say "in Ask" or "in Strict" there.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GATE_DEFAULTS } from "../scripts/opencadre-config.mjs";

/** Text whose claims stand together: a paragraph, a list item with its wrapped lines, or a table row. */
const blocks = (markdown: string) => markdown
  .replace(/\r\n/g, "\n")
  .split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)|\n(?=\|)/)
  .map((block) => block.replace(/\s+/g, " ").trim());

const HELD_FOR_A_PERSON = new RegExp([
  String.raw`\buntil (a person|someone|somebody|you|an? (admin|owner|human|operator)) (approves?|decides?|signs? off|says? yes)\b`,
  String.raw`\bwaits? for (a person|a human|someone|you|approval|your approval)\b`,
  String.raw`\b(needs?|requires?) ((human )?approval|(a person|someone|a human|an? (admin|owner))'s approval|your approval)\b`,
  String.raw`\b(person|human|someone|you|admin|owner) must approve\b`,
  String.raw`\bwithout (approval|(a person|someone|a human|an? (admin|owner))'s approval|your approval)\b`,
].join("|"), "i");
const HOLDS = /\b(held|holds?|blocks?|blocked|stops?|stopped|pauses?|paused|denied|denies|fails? closed)\b/i;
/** Ask or Strict named as a mode. Capitals alone are not enough: "Ask your admin" is the verb. */
const NAMES_THE_MODE = /\b(?:[Ii]n|choos\w+) (?:Ask|Strict)\b|\b(?:Ask|Strict)\b\W{1,4}(?:or|and)\W{1,4}(?:Ask|Strict)\b|\b(?:Ask|Strict) mode\b|\*\*(?:Ask|Strict)\*\*/;
const GATED = /\b(commands?|approval gate)\b/i;
/** Read sentence by sentence and without inline code, so a socket that is held or a route's name does not count. */
const saysHeld = (block: string) => block.replace(/`[^`]*`/g, "").split(/[.;]\s/)
  .some((sentence) => HELD_FOR_A_PERSON.test(sentence) || (HOLDS.test(sentence) && GATED.test(sentence)));
const unqualified = (markdown: string) => blocks(markdown).filter((block) => saysHeld(block) && !NAMES_THE_MODE.test(block));

const BARE_PACKAGE = /\bnpx\s+(?:-\S+\s+)*opencadre(?:-cli)?(?:@\S+)?(?=[\s`]|$)/m;

const docs = [
  ...readdirSync(".").filter((name) => name.endsWith(".md")),
  ...readdirSync("docs", { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".md")).map((name) => `docs/${name.replaceAll("\\", "/")}`),
];

describe("README claims", () => {
  it("names Ask or Strict wherever it says commands are held or blocked", () => {
    expect(GATE_DEFAULTS.mode, "if the default now holds commands, this rule and the README need another look").toBe("notify");
    expect(unqualified(readFileSync("README.md", "utf8"))).toEqual([]);
  });

  it("the check finds the sentences it is here for", () => {
    const wrong = [
      "OpenCadre holds an agent's risky terminal commands until a person approves them.",
      "| **Approve** | An agent that wants to run `rm -rf ./src` is held until a person approves it. |",
      "- **Approval gate**: fails closed,\n  with allowlists.",
      "OpenCadre stops risky commands until you approve them.",
      "A risky command is paused until a person signs off.",
      "Risky commands need a person's approval before they run.",
      "No risky command runs without a person's approval.",
      "Risky commands are held. Ask your admin about it.",
      "Risky commands need human approval.",
      "Risky commands wait for a human.",
      "A person must approve every risky command before it runs.",
    ];
    for (const sentence of wrong) expect(unqualified(sentence), sentence).toHaveLength(1);
    const right = [
      "In Ask mode a risky command is held.",
      "In Ask, a risky command waits for a person.",
      "In Ask or Strict, no risky command runs without a person's approval.",
      "To have risky commands wait for you, set the workspace default to **Ask**.",
      "- An agent that holds the socket gets mail at once.",
      "Ctrl-C stops the hub and keeps your data.",
    ];
    for (const sentence of right) expect(unqualified(sentence), sentence).toEqual([]);
  });
});

describe("no doc runs an npm package called opencadre", () => {
  it("in any Markdown file at the root or under docs/", () => {
    expect(docs).toEqual(expect.arrayContaining(["README.md", "docs/quickstart.md", "docs/self-hosting.md"]));
    expect(docs.filter((file) => BARE_PACKAGE.test(readFileSync(file, "utf8")))).toEqual([]);
  });

  it("the check tells the bare name from the hub's own download", () => {
    for (const bad of ["npx opencadre connect --code oc_X", "npx -y opencadre@latest doctor", "run `npx opencadre`"]) expect(bad).toMatch(BARE_PACKAGE);
    expect("npx -y https://hub.opencadre.example/cli/<stamp>/opencadre-cli.tgz connect").not.toMatch(BARE_PACKAGE);
  });
});
