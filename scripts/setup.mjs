// First-run setup, run by scripts/quickstart.mjs --setup (npm run setup, and bin/opencadre.mjs in the package): a
// workspace, the approval choice, and this computer's AI tools connected, over the hub's own HTTP routes and as the
// signed-in person. Nothing here has rights the console does not.
//
// It never touches a computer whose tools already use another hub: they would be moved off it.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { detectClients, readExistingServer } from "../cli/lib/clients.mjs";
import { CONNECT_CLIENTS, readStoredCredential } from "../cli/lib/device.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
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

/** Asks on the terminal. With nobody at the keyboard, or --yes, every question takes its default. */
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
    interactive,
    yes: async (question) => !interactive || !/^n(o)?$/i.test(await ask(`${question} [Y/n] `)),
    text: async (question, fallback) => (interactive && await ask(`${question} ${fallback ? `[${fallback}] ` : ""}`)) || fallback,
  };
}

/** The environment for a program started from here. The hub runs in this process, so its admin token and settings are in
 * process.env, and none of them may reach a browser or a helper: whoever reads the token can sign in as anyone.
 * npm's own command line goes too. It hands that down, and an npx inside `npx --package=x` would read x as its own
 * package. The person's npm settings, such as a registry or a proxy, are kept. */
export const childEnv = (env = process.env) => ({
  ...Object.fromEntries(Object.entries(env).filter(([k]) =>
    (!/^(OPENCADRE|SUPABASE)_/i.test(k) || /^OPENCADRE_HOOK_HOME$/i.test(k)) && !/^(PORT|npm_config_(package|call|workspaces?|local_prefix))$/i.test(k))),
  // cmd.exe looks in the current folder before PATH, unless this is set.
  ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
});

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

/** npx's own script, to run with node. Not the `npx` command: on Windows that is a .cmd file, which needs a shell. */
export function npxScript(env = process.env, node = process.execPath) {
  const beside = dirname(node);
  return [
    env.npm_execpath && join(dirname(env.npm_execpath), "npx-cli.js"),
    join(beside, "node_modules", "npm", "bin", "npx-cli.js"),
    join(beside, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"),
  ].find((p) => p && existsSync(p));
}

/** By full path, so nothing else on PATH can stand in for it. */
const system32 = (...parts) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") spawnSync(system32("taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else process.kill(-child.pid, "SIGKILL");
  } catch { /* it has just ended */ }
}

/** Runs this hub's own connect, the command the console shows, for `folder`. Not spawnSync: the hub answers it from this
 * process. It starts in OpenCadre's folder and is told which one to connect, so nothing in a project can stand in for
 * npx or change how it runs. Returns { ok, output, tools, notes }; it and everything it started are gone by then. */
export function runConnect({ cliUrl, address, code, folder }, { npx = npxScript(), timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  if (!npx) return Promise.resolve({ ok: false, output: "npx was not found next to this Node." });
  if (!cliUrl?.startsWith(`${address}/cli/`)) return Promise.resolve({ ok: false, output: "The hub gave an unexpected connect command." });
  return new Promise((done) => {
    let out = "";
    let err = "";
    const child = spawn(process.execPath, [npx, "-y", cliUrl, "connect", "--hub", address, ...(code ? ["--code", code] : []), "--folder", folder, "--json"], {
      cwd: ROOT, env: childEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    const stop = () => killTree(child);
    const finish = (result) => {
      clearTimeout(timer);
      process.off("SIGINT", stop);
      process.off("exit", stop);
      done(result);
    };
    const timer = setTimeout(() => {
      stop();
      finish({ ok: false, output: `Connecting took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped.` });
    }, timeoutMs);
    process.prependOnceListener("SIGINT", stop);
    process.once("exit", stop);
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.once("error", (e) => finish({ ok: false, output: e.message }));
    child.once("close", (status) => {
      if (status !== 0) return finish({ ok: false, output: `${err}\n${out}`.trim() || `Connecting ended with code ${status}.` });
      try {
        const { tools, notes } = JSON.parse(out.trim().split("\n").at(-1));
        finish({ ok: true, output: "", tools, notes });
      } catch {
        finish({ ok: false, output: `Connecting did not say what it set up.\n${out}`.trim() });
      }
    });
  });
}

/** What the hub knows about the computer this credential is for, or null when it does not know it. */
const thisComputer = (base, credential) =>
  fetch(`${base}/v1/devices/me`, { headers: { authorization: `Bearer ${credential}` } }).then((r) => (r.ok ? r.json() : null), () => null);

/** Another hub that tools on this computer use, as { tools, hub }, or null. A computer connection is in credentials.json;
 * an agent with its own key is in that tool's own settings. */
function otherHub(home, tools, address) {
  const stored = readStoredCredential({ home });
  if (stored && stored.hub !== address) return { hub: stored.hub, tools };
  for (const tool of tools) {
    const server = readExistingServer({ home, client: tool });
    if (!server.found || server.sessionServer || !server.url) continue;
    let origin = "another hub";
    try { origin = new URL(server.url).origin; } catch { /* not an address this can compare */ }
    if (origin !== address) return { hub: origin, tools: [tool] };
  }
  return null;
}

/** A folder as people type or paste it: quoted by "Copy as path", dragged into a Mac terminal, or starting with ~. */
export function typedFolder(typed, base, home = homedir()) {
  let text = typed.trim();
  const quoted = /^(["'])(.*)\1$/.exec(text);
  if (quoted) text = quoted[2];
  else if (process.platform !== "win32") text = text.replace(/\\(.)/g, "$1");
  if (/^~(?=$|[\\/])/.test(text)) text = join(home, text.slice(1));
  return resolve(base, text);
}
const isFolder = (path) => existsSync(path) && statSync(path).isDirectory();

/** The folder to connect as { folder }, or { problem }. At the keyboard it asks until there is one. */
async function chooseFolder({ chosen, cwd, fallback, home, ask, say }) {
  if (chosen !== undefined) {
    const folder = typedFolder(chosen, cwd, home);
    return isFolder(folder) ? { folder } : { problem: `There is no folder at ${folder}, so your AI tools were not connected. Run this again with a folder that exists.` };
  }
  for (;;) {
    const typed = await ask.text("\nWhich folder do you want your AIs to work together in?", fallback);
    if (typed) {
      const folder = typedFolder(typed, cwd, home);
      if (isFolder(folder)) return { folder };
      say(`There is no folder at ${folder}.`);
    }
    if (!ask.interactive) return { problem: "Your AI tools were not connected, because no folder was given. Run this again with --folder and the folder your AIs should work in." };
  }
}

const RISKY = "\nMake risky commands, such as deleting folders or force-pushing, wait for your OK?";
const MODE_NOTE = {
  ask: "Risky commands wait for your OK. Change this under Settings > Safety.",
  strict: "Risky commands wait for your OK (Strict). Change this under Settings > Safety.",
  notify: "Risky commands are recorded and run. To make them wait for you, choose Ask under Settings > Safety.",
  off: "Risky commands run without being recorded. To make them wait for you, choose Ask under Settings > Safety.",
};

/**
 * Does the first-run steps that are still to do. Returns { notes, connected }: what to tell the person at the end, and
 * the tools connected in this run. A step that fails leaves a note and the hub running; it never throws.
 * `folder` is the one asked for by name; `fallback` is the one offered when none was, if any.
 */
export async function firstRun({ base, address, link, ask, say, folder: chosen, cwd = process.cwd(), fallback, home = setupHome(), connectTools = true, connect = runConnect }) {
  const notes = [];
  const end = (note, connected = []) => {
    if (note) notes.push(note);
    return { notes, connected };
  };
  try {
    const call = await signedIn(base, link);
    let [workspace] = (await call("GET", "/v1/auth/me")).workspaces;
    // Asked before the workspace exists: stopping here leaves nothing, so the next run asks again.
    let hold = workspace ? undefined : await ask.yes(RISKY);
    if (!workspace) ({ workspace } = await call("POST", "/v1/workspaces", { name: WORKSPACE_NAME }));
    let { policy } = await call("GET", "/v1/clearance-policy", undefined, workspace.orgId);
    // A choice someone made is theirs, and is only reported. Never chosen: a first run, or one that stopped half way.
    if (policy.source === "default") {
      hold ??= await ask.yes(RISKY);
      ({ policy } = await call("PUT", "/v1/clearance-policy", { project: "", mode: hold ? "ask" : "notify" }, workspace.orgId));
    }
    notes.push(MODE_NOTE[policy.mode]);
    if (!connectTools) return end();

    const found = detectClients(home).filter((t) => CONNECT_CLIENTS.includes(t));
    const other = otherHub(home, found, address);
    if (other) {
      const those = other.tools.length ? names(other.tools) : "This computer";
      return end(`${those} ${other.tools.length > 1 ? "are" : "is"} connected to ${other.hub}, so your AI tools were left alone. To use this hub instead, choose "Add a computer" in the console.`);
    }
    if (found.length === 0) return end("No supported AI tool was found on this computer. Install one, such as Claude Code or Codex, then run this again.");

    // connect tells the hub which tools it set up as its last step, so one missing there is new, or was cut short.
    const stored = readStoredCredential({ home });
    const computer = stored && await thisComputer(base, stored.credential);
    const missing = found.filter((t) => !computer?.tools?.includes(t));
    if (missing.length === 0 && chosen === undefined) {
      return end(`${names(found)} ${found.length === 1 ? "is" : "are"} already connected. To use another folder, run this again with --folder and that folder.`);
    }
    const asking = missing.length ? missing : found;
    if (!await ask.yes(`\nFound ${names(asking)}. Connect ${asking.length === 1 ? "it" : "them"}? Changed settings files are backed up first.`)) {
      return end('Your AI tools were not connected. To do it later, use "Add a computer" in the console.');
    }
    const { folder, problem } = await chooseFolder({ chosen, cwd, fallback, home, ask, say });
    if (problem) return end(problem);

    say(`\nConnecting ${names(asking)}...`);
    // A computer the hub knows is set up again as itself, with no new code.
    const { command } = computer ? {} : await call("POST", "/v1/org/devices", { name: hostname().slice(0, 40) || "This computer" }, workspace.orgId);
    const [, cliUrl, code] = command ? /^npx -y (\S+) connect --hub \S+ --code (ocd_[A-Za-z0-9]{10})$/.exec(command) ?? [] : [null, computer.cliUrl];
    const result = await connect({ cliUrl, address, code, folder });
    if (!result.ok) {
      say(`\n${result.output}`);
      return end('Your AI tools could not be connected; the reason is above. The hub is running: use "Add a computer" in the console to try again.');
    }
    const { tools } = result;
    notes.push(`Connected ${names(tools)} in ${folder}. Restart ${tools.length === 1 ? "it" : "them"}, then open a chat in that folder.`);
    if (tools.includes("codex")) notes.push("In Codex, also trust the OpenCadre hooks under Settings > Hooks. Until you do, risky commands in Codex do not wait for your OK.");
    const left = found.filter((t) => !tools.includes(t));
    if (left.length) notes.push(`Not connected: ${names(left)}. Risky commands there do not wait for your OK.`);
    notes.push(...result.notes);
    return end(null, tools);
  } catch (err) {
    return end(`Setup stopped early: ${err.message.replace(/\.$/, "")}. The hub is running, so you can finish in the console.`);
  }
}

/** Opens a link in the default browser. Best effort: the caller says what to do if none opens. */
export function openBrowser(url) {
  // On Windows a program started hidden passes that on, and the browser could open with no window. Start-Process asks for
  // a normal one. The link goes in on stdin.
  const [file, args] = process.platform === "win32"
    ? [system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", "$input | ForEach-Object { Start-Process $_ }"]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  const child = spawn(file, [...args], { stdio: ["pipe", "ignore", "ignore"], detached: process.platform !== "win32", env: childEnv(), windowsHide: true });
  child.once("error", () => {});
  child.stdin.on("error", () => {});
  child.stdin.end(process.platform === "win32" ? `${url}\n` : undefined);
  child.unref();
}
