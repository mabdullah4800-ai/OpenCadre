// First-run setup, run by scripts/quickstart.mjs --setup (npm run setup, and bin/opencadre.mjs in the package): a
// workspace, the approval choice, and this computer's AI tools connected, over the hub's own HTTP routes and as the
// signed-in person. Nothing here has rights the console does not.
//
// It never touches a computer whose tools already use another hub: they would be moved off it.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { detectClients, readExistingServer } from "../cli/lib/clients.mjs";
import { CONNECT_CLIENTS, readStoredCredential } from "../cli/lib/device.mjs";
import { projectHeaders } from "./opencadre-config.mjs";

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
    // Homebrew and Linux packages keep npm elsewhere. There, npx on PATH is a link to the script itself.
    ...(process.platform === "win32" ? [] : (env.PATH ?? "").split(delimiter).filter(isAbsolute).map((dir) => {
      try { return realpathSync(join(dir, "npx")); } catch { return ""; }
    }).filter((p) => basename(p) === "npx-cli.js")),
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
 * npx or change how it runs. `hub` is the address this computer already knows the hub by, when that is not `address`.
 * Returns { ok, output, tools, project, notes }; it and everything it started are gone by then. */
export function runConnect({ cliUrl, address, hub = address, code, folder }, { npx = npxScript(), timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  if (!npx) return Promise.resolve({ ok: false, output: "npx was not found next to this Node." });
  if (!cliUrl?.startsWith(`${address}/cli/`)) return Promise.resolve({ ok: false, output: "The hub gave an unexpected connect command." });
  return new Promise((done) => {
    let out = "";
    let err = "";
    const child = spawn(process.execPath, [npx, "-y", cliUrl, "connect", "--hub", hub, ...(code ? ["--code", code] : []), "--folder", folder, "--json"], {
      cwd: ROOT, env: childEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    const stop = () => killTree(child);
    const hangup = () => process.exit(129); // the terminal was closed: end as Node would have, which runs `stop`
    const finish = (result) => {
      clearTimeout(timer);
      process.off("SIGINT", stop);
      process.off("SIGHUP", hangup);
      process.off("exit", stop);
      done(result);
    };
    const timer = setTimeout(() => {
      stop();
      finish({ ok: false, output: `Connecting took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped.` });
    }, timeoutMs);
    process.prependOnceListener("SIGINT", stop);
    process.once("SIGHUP", hangup);
    process.once("exit", stop);
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.once("error", (e) => finish({ ok: false, output: e.message }));
    child.once("close", (status) => {
      if (status !== 0) return finish({ ok: false, output: `${err}\n${out}`.trim() || `Connecting ended with code ${status}.` });
      try {
        const { tools, folder: project, notes } = JSON.parse(out.trim().split("\n").at(-1));
        finish({ ok: true, output: "", tools, project, notes });
      } catch {
        finish({ ok: false, output: `Connecting did not say what it set up.\n${out}`.trim() });
      }
    });
  });
}

const asComputer = (base, credential, path) =>
  fetch(`${base}${path}`, { headers: { authorization: `Bearer ${credential}` } }).then((r) => (r.ok ? r.json() : null), () => null);

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;
/** An address with one spelling of "this computer", so the same hub is not taken for two. */
function hubAt(address) {
  try {
    const url = new URL(address);
    if (LOOPBACK.test(url.hostname)) url.hostname = "localhost";
    return url.origin;
  } catch {
    return "another hub"; // not an address this can compare
  }
}

/** Another hub that tools on this computer use, as { tools, hub }, or null. A computer connection is in credentials.json;
 * an agent with its own key is in that tool's own settings. */
function otherHub(home, tools, address, stored) {
  if (stored && hubAt(stored.hub) !== hubAt(address)) return { hub: stored.hub, tools };
  for (const tool of tools) {
    const server = readExistingServer({ home, client: tool });
    if (!server.found || server.sessionServer || !server.url) continue;
    const hub = hubAt(server.url);
    if (hub !== hubAt(address)) return { hub, tools: [tool] };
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
/** Why a folder cannot be used, or null. OpenCadre knows a folder by its name, or its repository's, in A-Z and 0-9. */
const folderProblem = (path) => !existsSync(path) || !statSync(path).isDirectory() ? `There is no folder at ${path}`
  : Object.keys(projectHeaders(path)).length === 0 ? `OpenCadre cannot use ${path} yet, because its name has no English letters or digits` : null;

/** The folder to connect as { folder }, or { problem }. At the keyboard it asks until there is one. */
async function chooseFolder({ chosen, cwd, fallback, home, ask, say }) {
  if (chosen !== undefined) {
    const folder = typedFolder(chosen, cwd, home);
    const why = folderProblem(folder);
    return why ? { problem: `${why}. Your AI tools were not connected. Run this again with another folder.` } : { folder };
  }
  const offered = fallback && !folderProblem(resolve(fallback)) ? fallback : undefined;
  for (;;) {
    const typed = await ask.text("\nWhich folder do you want your AIs to work together in?", offered);
    if (typed) {
      const folder = typedFolder(typed, cwd, home);
      const why = folderProblem(folder);
      if (!why) return { folder };
      say(`${why}.`);
    }
    if (!ask.interactive) return { problem: "Your AI tools were not connected, because no folder was given. Run this again with --folder and the folder your AIs should work in." };
  }
}

const RISKY = "\nMake risky commands, such as deleting folders or force-pushing, wait for your OK?";
/** What happens to a risky command, for tools that are connected in a folder that is on. */
const MODE_NOTE = {
  ask: "Risky commands there wait for your OK. Change this under Settings > Safety.",
  strict: "Risky commands there wait for your OK (Strict). Change this under Settings > Safety.",
  notify: "Risky commands there are recorded and run. To make them wait for you, choose Ask under Settings > Safety.",
  off: "Risky commands there run without being recorded. To make them wait for you, choose Ask under Settings > Safety.",
};
/** What to tell someone about risky commands in `tools`, with what each tool needs first. */
const modeNotes = ({ mode }, tools) => [MODE_NOTE[mode], ...(mode === "ask" || mode === "strict" ? tools.map((t) => FIRST[t]).filter(Boolean) : [])];
/** The same, when nothing was connected: a setting, not something that is happening. */
const MODE_LATER = {
  ask: "Once an AI tool is connected, its risky commands will wait for your OK.",
  strict: "Once an AI tool is connected, its risky commands will wait for your OK (Strict).",
  notify: "Once an AI tool is connected, its risky commands will be recorded and will run without waiting.",
  off: "Once an AI tool is connected, its risky commands will run without being recorded.",
};
/** What a person must do in a tool before its risky commands wait, or what never will. */
const FIRST = {
  codex: "In Codex, trust the OpenCadre hooks under Settings > Hooks. Until you do, risky commands in Codex do not wait for your OK.",
  cursor: "In Cursor, allow the OpenCadre server and hooks if it asks. Until you do, risky commands in Cursor do not wait for your OK.",
  gemini: "In Gemini CLI, trust the folder. Until you do, risky commands in Gemini CLI do not wait for your OK.",
  goose: "In Goose, commands run by its subagents or code mode do not wait for your OK.",
  windsurf: "In Windsurf, only Cascade's commands wait for your OK.",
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
    const stored = readStoredCredential({ home });
    const here = stored && hubAt(stored.hub) === hubAt(address);
    const computer = here && await asComputer(base, stored.credential, "/v1/devices/me");
    const { workspaces } = await call("GET", "/v1/auth/me");
    // The workspace this computer is in, not just any of the person's: its setting is the one that counts here.
    let workspace = computer ? workspaces.find((w) => w.orgId === computer.workspaceId) : workspaces[0];
    if (computer && !workspace) return end("This computer is connected to a workspace on this hub that you are not in, so nothing was changed.");
    // Asked before the workspace exists: stopping here leaves nothing, so the next run asks again.
    let hold = workspace ? undefined : await ask.yes(RISKY);
    if (!workspace) ({ workspace } = await call("POST", "/v1/workspaces", { name: WORKSPACE_NAME }));
    let { policy } = await call("GET", "/v1/clearance-policy", undefined, workspace.orgId);
    // A choice someone made is theirs, and is only reported. Never chosen: a first run, or one that stopped half way.
    if (policy.source === "default") {
      hold ??= await ask.yes(RISKY);
      ({ policy } = await call("PUT", "/v1/clearance-policy", { project: "", mode: hold ? "ask" : "notify" }, workspace.orgId));
    }
    const notConnected = (note) => {
      if (note) notes.push(note);
      return end(MODE_LATER[policy.mode]);
    };
    if (!connectTools) return notConnected();

    const found = detectClients(home).filter((t) => CONNECT_CLIENTS.includes(t));
    const other = otherHub(home, found, address, stored);
    if (other) {
      const those = other.tools.length ? names(other.tools) : "This computer";
      const onThisComputer = /^https?:\/\/localhost(:|$)/.test(hubAt(other.hub));
      return end(`${those} ${other.tools.length > 1 ? "are" : "is"} connected to ${other.hub}, so your AI tools were left alone. ${onThisComputer
        ? "If that is this same OpenCadre on another port, start it on that port again." : 'To use this hub instead, choose "Add a computer" in the console.'}`);
    }
    if (found.length === 0) return notConnected("No supported AI tool was found on this computer. Install one, such as Claude Code or Codex, then run this again.");

    // connect tells the hub which tools it set up as its last step, so one missing there is new, or was cut short. With no
    // folder on, none of them has OpenCadre anywhere, whatever is listed.
    const folders = computer && (await asComputer(base, stored.credential, "/v1/devices/projects"))?.projects;
    const missing = folders?.length ? found.filter((t) => !computer.tools?.includes(t)) : found;
    if (missing.length === 0 && chosen === undefined) {
      notes.push(`${names(found)} ${found.length === 1 ? "is" : "are"} already connected, in the folders turned on under Settings > Projects. To add one, or to set a tool up again after resetting it, run this again with --folder and the folder.`);
      notes.push(...modeNotes(policy, found), "A project with its own setting under Settings > Safety keeps it.");
      return end();
    }
    const asking = missing.length ? missing : found;
    if (!await ask.yes(`\nFound ${names(asking)}. Connect ${asking.length === 1 ? "it" : "them"}? Changed settings files are backed up first.`)) {
      return notConnected('Your AI tools were not connected. To do it later, use "Add a computer" in the console.');
    }
    const { folder, problem } = await chooseFolder({ chosen, cwd, fallback, home, ask, say });
    if (problem) return notConnected(problem);

    say(`\nConnecting ${names(asking)}...`);
    // A computer the hub knows is set up again as itself, with no new code.
    const { command } = computer ? {} : await call("POST", "/v1/org/devices", { name: hostname().slice(0, 40) || "This computer" }, workspace.orgId);
    const [, cliUrl, code] = command ? /^npx -y (\S+) connect --hub \S+ --code (ocd_[A-Za-z0-9]{10})$/.exec(command) ?? [] : [null, computer.cliUrl];
    const result = await connect({ cliUrl, address, hub: computer ? stored.hub : address, code, folder });
    if (!result.ok) {
      say(`\n${result.output}`);
      return notConnected('Your AI tools could not be connected; the reason is above. The hub is running: use "Add a computer" in the console to try again.');
    }
    const { tools, project } = result;
    if (project) {
      notes.push(`Connected ${names(tools)} in ${folder}. Restart ${tools.length === 1 ? "it" : "them"}, then open a chat in that folder.`);
      // A repository can have a setting of its own, by the same key the approval gate asks with.
      const [key] = Object.values(projectHeaders(folder));
      if (key?.includes("/")) ({ policy } = await call("GET", `/v1/clearance-policy?project=${encodeURIComponent(key)}`, undefined, workspace.orgId));
      notes.push(...modeNotes(policy, tools));
    } else {
      notes.push(`${names(tools)} ${tools.length === 1 ? "was" : "were"} set up, but ${folder} could not be turned on. Until it is, risky commands there run without asking you.`);
    }
    const left = found.filter((t) => !tools.includes(t));
    if (left.length) notes.push(`Not connected: ${names(left)}. Risky commands there do not wait for your OK.`);
    notes.push(...result.notes, `What each tool can do is in ${join(home, ".opencadre", "last-connect.txt")}.`);
    return end(null, project ? tools : []);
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
