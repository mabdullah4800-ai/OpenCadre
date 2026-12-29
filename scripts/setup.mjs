// First-run setup, run by scripts/quickstart.mjs --setup (npm run setup, and bin/opencadre.mjs in the package): a workspace, the approval
// choice, and this computer's AI tools connected, over the hub's own HTTP routes and as the signed-in person. Nothing
// here has rights the console does not.
//
// It never touches a computer that is already connected to another hub: credentials.json holds one hub, so connecting
// here would move every tool off that one.

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { detectClients } from "../cli/lib/clients.mjs";
import { CONNECT_CLIENTS, readStoredCredential } from "../cli/lib/device.mjs";

const CONNECT_TIMEOUT_MS = 180_000;
const WORKSPACE_NAME = "My workspace";
const LABELS = {
  "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", antigravity: "Antigravity", gemini: "Gemini CLI", grok: "Grok Build",
  opencode: "OpenCode", qwen: "Qwen Code", amp: "Amp", kilo: "Kilo Code", cline: "Cline", devin: "Devin", droid: "Droid", crush: "Crush",
  vibe: "Mistral Vibe", goose: "Goose", copilot: "Copilot CLI", windsurf: "Windsurf", dsh: "DeepSeek Harness",
};
const names = (tools) => {
  const list = tools.map((t) => LABELS[t] ?? t);
  return list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
};
export const setupHome = (env = process.env) => env.OPENCADRE_HOOK_HOME || homedir();

/** Asks on the terminal. With --yes, or with nobody at the keyboard, every question takes its default. */
export function prompter({ interactive, input = process.stdin, output = process.stdout, onCtrlC = () => process.emit("SIGINT") }) {
  const ask = async (question) => {
    const rl = createInterface({ input, output });
    rl.once("SIGINT", onCtrlC); // while a question is open, readline takes Ctrl-C and the hub would never hear it
    try {
      return (await rl.question(question)).trim();
    } finally {
      rl.close();
    }
  };
  return {
    yes: async (question) => !interactive || !/^n(o)?$/i.test(await ask(`${question} [Y/n] `)),
    text: async (question, fallback) => (interactive && await ask(`${question} [${fallback}] `)) || fallback,
  };
}

/** A signed-in session on the hub, from a one-time link nobody else has seen. */
async function signedIn(base, link) {
  const res = await fetch(link, { redirect: "manual" });
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => !c.endsWith("=")).join("; ");
  return async (method, route, body, workspace) => {
    const answer = await fetch(`${base}${route}`, {
      method,
      headers: { cookie, ...(body ? { "content-type": "application/json" } : {}), ...(workspace ? { "x-opencadre-workspace": workspace } : {}) },
      body: body && JSON.stringify(body),
    });
    const json = await answer.json().catch(() => ({}));
    if (!answer.ok) throw new Error(json.error ?? `HTTP ${answer.status}`);
    return json;
  };
}

/** npm hands its own command line down to the programs it starts. An npx inside `npx --package=x` or `npm run` would then
 * read x as its own package and try to run the connect URL as a program. The person's settings, such as a registry or a
 * proxy, are kept. */
export const npxEnv = (env = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !/^npm_config_(package|call|workspaces?|local_prefix)$/i.test(k)));

/** Runs the hub's own connect command, the one the console shows. Not spawnSync: the hub answers it from this process. */
export function runConnect(command, cwd) {
  // The command is the hub's: a URL it built, its own code. Checked anyway, since it goes through a shell (npx is a .cmd
  // file on Windows).
  if (!/^npx -y http:\/\/localhost(:\d+)?\/cli\/[\w./-]+ connect --hub http:\/\/localhost(:\d+)? --code ocd_[A-Za-z0-9]{10}$/.test(command)) {
    return Promise.resolve({ ok: false, output: "The hub gave an unexpected connect command." });
  }
  return new Promise((done) => {
    let output = "";
    const child = spawn(command, { cwd, env: npxEnv(), shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: CONNECT_TIMEOUT_MS });
    child.stdout.on("data", (c) => (output += c));
    child.stderr.on("data", (c) => (output += c));
    child.once("error", (err) => done({ ok: false, output: err.message }));
    child.once("close", (code) => done({ ok: code === 0, output: output.trim() }));
  });
}

/** Whether the hub still knows the credential this computer holds for it. */
const stillConnected = (base, credential) =>
  fetch(`${base}/v1/devices/me`, { headers: { authorization: `Bearer ${credential}` } }).then((r) => r.ok, () => false);

/**
 * Does the first-run steps that are still to do. Returns { notes, connected }: what to tell the person at the end, and
 * the tools connected in this run. A step that fails leaves a note and the hub running; it never throws.
 */
export async function firstRun({ base, address, link, ask, say, folder: chosen, cwd = process.cwd(), home = setupHome(), connectTools = true, connect = runConnect }) {
  const notes = [];
  try {
    const call = await signedIn(base, link);
    let [workspace] = (await call("GET", "/v1/auth/me")).workspaces;
    if (!workspace) {
      // Asked before the workspace exists: stopping here leaves nothing, so the next run asks again.
      const hold = await ask.yes("\nMake risky commands, such as deleting folders or force-pushing, wait for your OK?");
      ({ workspace } = await call("POST", "/v1/workspaces", { name: WORKSPACE_NAME }));
      await call("PUT", "/v1/clearance-policy", { project: "", mode: hold ? "ask" : "notify" }, workspace.orgId);
      notes.push(hold ? "Risky commands wait for your OK. Change this under Settings > Safety." : "Risky commands are recorded and run. To make them wait for you, choose Ask under Settings > Safety.");
    }
    if (!connectTools) return { notes, connected: [] };

    const stored = readStoredCredential({ home });
    if (stored && stored.hub !== address) {
      notes.push(`This computer's tools are connected to ${stored.hub}, so they were left alone. To move them here, use "Add a computer" in the console.`);
      return { notes, connected: [] };
    }
    if (stored && await stillConnected(base, stored.credential)) {
      notes.push(`This computer is already connected. To use OpenCadre in another folder, switch it on under Settings > Projects.`);
      return { notes, connected: [] };
    }
    const tools = detectClients(home).filter((t) => CONNECT_CLIENTS.includes(t));
    if (tools.length === 0) {
      notes.push("No supported AI tool was found on this computer. Install one, such as Claude Code or Codex, then run this again.");
      return { notes, connected: [] };
    }
    if (!await ask.yes(`\nFound ${names(tools)}. Connect ${tools.length === 1 ? "it" : "them"}? Changed settings files are backed up first.`)) {
      notes.push('Your AI tools were not connected. To do it later, use "Add a computer" in the console.');
      return { notes, connected: [] };
    }
    const folder = resolve(cwd, chosen ?? await ask.text("\nWhich folder do you want your AIs to work together in?", cwd));
    if (!existsSync(folder) || !statSync(folder).isDirectory()) {
      notes.push(`There is no folder at ${folder}, so your AI tools were not connected. Run this again with a folder that exists.`);
      return { notes, connected: [] };
    }
    say(`\nConnecting ${names(tools)}...`);
    const { command } = await call("POST", "/v1/org/devices", { name: hostname().slice(0, 40) || "This computer" }, workspace.orgId);
    const result = await connect(command, folder);
    if (!result.ok) {
      say(result.output);
      notes.push('Your AI tools could not be connected; the reason is above. The hub is running: use "Add a computer" in the console to try again.');
      return { notes, connected: [] };
    }
    notes.push(`Connected ${names(tools)} in ${folder}. Restart ${tools.length === 1 ? "it" : "them"}, then open a chat in that folder.`);
    if (tools.includes("codex")) notes.push("In Codex, also trust the OpenCadre hooks under Settings > Hooks.");
    return { notes, connected: tools };
  } catch (err) {
    notes.push(`Setup stopped early: ${err.message.replace(/\.$/, "")}. The hub is running, so you can finish in the console.`);
    return { notes, connected: [] };
  }
}

/** Opens a link in the default browser. Best effort: the link is printed as well. */
export function openBrowser(url) {
  const [file, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  const child = spawn(file, args, { stdio: "ignore", detached: true, windowsHide: true });
  child.once("error", () => {});
  child.unref();
}
