#!/usr/bin/env node
// Runs an OpenCadre hub on this computer and prints a link that signs you in to its console.
//
//   npm run quickstart
//   node scripts/quickstart.mjs [--port 8787] [--email you@example.com]
//   npm run setup                    the same with --setup: also creates the workspace, connects this computer's AI
//                                    tools and opens the console (scripts/setup.mjs)
//
// It builds the hub when there is no build or the sources are newer, then runs it in THIS process, reachable only from
// this computer. One process means there is no hub to leave behind: Ctrl-C, a closed terminal or a kill ends both.
// Its links and commands always say http://localhost:<port>, whatever OPENCADRE_PUBLIC_HUB_URL is set to. To run a hub
// under another address, use `npm start`.
//
// The admin token is random on every run and exists only in this process's memory. It is never printed or written, so
// a new link means running this again. From a checkout, the database is the one `npm start` uses. From the npm package,
// whose folder is replaced by every update, it is ~/.opencadre/hub/opencadre.db. It is never replaced.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HUB_ENTRY = join(ROOT, "dist", "index.js");
// The last file `npm run build` writes, so its time is when the build finished.
const BUILD_DONE = join(ROOT, "dist", "cli", "opencadre-cli.tgz");
const BUILD_INPUTS = ["src", "cli", "scripts", "examples/hooks", "examples/opencode-plugin", "package.json", "tsconfig.json"];
const START_TIMEOUT_MS = 60_000;
// Installed by npm or npx, rather than a checkout.
const PACKAGED = basename(dirname(resolve(ROOT))) === "node_modules";
const DEFAULT_DB = PACKAGED ? join(homedir(), ".opencadre", "hub", "opencadre.db") : join(ROOT, "data", "opencadre.db");
const SETUP = process.argv.includes("--setup");
const COMMAND = PACKAGED ? "npx opencadre" : SETUP ? "npm run setup" : "node scripts/quickstart.mjs";
/** The command to run again, with these options. npm passes on only what follows `--`. */
const commandWith = (...args) => [COMMAND, ...(args.length && !PACKAGED && SETUP ? ["--"] : []), ...args].join(" ");

const say = (text) => process.stdout.write(`${text}\n`);
const stop = (message) => {
  process.stderr.write(`\n${message}\n`);
  process.exit(1);
};

function options() {
  let values;
  try {
    ({ values } = parseArgs({ options: { port: { type: "string" }, email: { type: "string" }, setup: { type: "boolean" }, yes: { type: "boolean", short: "y" },
      folder: { type: "string" }, "no-connect": { type: "boolean" }, "no-open": { type: "boolean" }, help: { type: "boolean", short: "h" } } }));
  } catch (err) {
    stop(`${err.message}\n\n${USAGE}`);
  }
  if (values.help) {
    say(USAGE);
    process.exit(0);
  }
  const port = Number(values.port ?? (process.env.PORT || 8787));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) stop(`The port must be a whole number from 1 to 65535, not "${values.port ?? process.env.PORT}".`);
  const email = (values.email ?? "you@example.com").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) stop(`"${email}" is not an email address.`);
  return { port, email, setup: Boolean(values.setup), yes: Boolean(values.yes), folder: values.folder, connect: !values["no-connect"], open: !values["no-open"] };
}
const USAGE = `usage: ${COMMAND} [--port 8787] [--email you@example.com]

Runs an OpenCadre hub on this computer and prints a link that signs you in to its console.
  --port    the port to listen on (default: PORT, else 8787). Two hubs at once also need a database each: set
            OPENCADRE_DB_PATH for the second
  --email   who the link signs in (default: you@example.com; nothing is ever sent to it)
With --setup it also creates your workspace, connects this computer's AI tools and opens the console:
  --yes         do it without asking. Risky commands wait for your OK, unless you chose otherwise before
  --folder      the folder your AIs work together in
  --no-connect  leave this computer's AI tools alone
  --no-open     do not open a browser`;

function newest(path) {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return 0;
  return st.isDirectory() ? Math.max(0, ...readdirSync(path).map((name) => newest(join(path, name)))) : st.mtimeMs;
}
const needsBuild = () => !existsSync(HUB_ENTRY) || !existsSync(BUILD_DONE)
  || Math.max(...BUILD_INPUTS.map((path) => newest(join(ROOT, path)))) > statSync(BUILD_DONE).mtimeMs;

function build() {
  say("\nBuilding the hub. This happens on the first run and after an update.");
  // Through a shell because npm is a .cmd file on Windows. The command is a constant.
  const built = spawnSync("npm run build", { cwd: ROOT, shell: true, stdio: "inherit", windowsHide: true });
  if (built.status !== 0) stop("The build failed, so the hub was not started. The reason is above.");
}

const answers = (host, port) => new Promise((done) => {
  const socket = net.connect({ host, port });
  const end = (result) => { socket.destroy(); done(result); };
  socket.setTimeout(1000, () => end(false));
  socket.once("connect", () => end(true));
  socket.once("error", () => end(false));
});
const bindError = (port) => new Promise((done) => {
  const server = net.createServer();
  server.once("error", (err) => done(err.code ?? err.message));
  server.listen(port, "127.0.0.1", () => server.close(() => done(null)));
});

/** Whether an OpenCadre hub holds this port. */
async function isHub(port) {
  try {
    const res = await fetch(`http://localhost:${port}/app/`, { signal: AbortSignal.timeout(2000) });
    return (await res.text()).includes("<title>OpenCadre Console</title>");
  } catch {
    return false;
  }
}

const isTaken = async (port) => await answers("127.0.0.1", port) || await answers("::1", port);

/** Stops with a message when the port is not free. Connecting is checked as well as binding: Windows lets this process
 * bind 127.0.0.1 while another holds the same port on every address, and "localhost" can also mean ::1. */
async function requireFreePort(port) {
  const error = await isTaken(port) ? "EADDRINUSE" : await bindError(port);
  if (!error) return;
  // Two hubs on one database do not see each other's connections, so the other-port command below is not offered here.
  if (error === "EADDRINUSE" && await isHub(port)) {
    stop(`An OpenCadre hub is already running on port ${port}.
Stop it first (Ctrl-C in its window), then run this again for a new sign-in link.
To run a second hub beside it, give it its own port (--port) and its own database file (OPENCADRE_DB_PATH).`);
  }
  const why = error === "EADDRINUSE" ? `Port ${port} is already in use on this computer.` : `This computer does not allow listening on port ${port} (${error}).`;
  let other = port < 65_535 ? port + 1 : port - 1;
  if (error !== "EADDRINUSE") {
    // A port this computer refuses often has refused neighbours: ports below 1024 on Linux and macOS, blocks on Windows.
    other = 8787;
    for (const candidate of [8787, 18_787, 28_787, 38_787, 48_787]) {
      if (candidate === port || await isTaken(candidate) || await bindError(candidate)) continue;
      other = candidate;
      break;
    }
  }
  stop(`${why}\nPick another port:\n\n  ${commandWith("--port", other)}`);
}

async function untilHealthy(base) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
      last = (await res.json()).error ?? `HTTP ${res.status}`;
    } catch (err) {
      last = err.cause?.code ?? err.message;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  stop(`The hub did not become ready within ${START_TIMEOUT_MS / 1000} seconds (${last}).`);
}

const { port, email, setup, yes, folder, connect, open } = options();
const major = Number(process.versions.node.split(".")[0]);
if (major < 22) stop(`OpenCadre needs Node 22 or 24. This is Node ${process.versions.node}.`);
if (PACKAGED && !existsSync(join(ROOT, "dist", "index.js"))) stop("This package was made without its build. Make it with: npm run package");
if (!PACKAGED && !existsSync(join(ROOT, "node_modules"))) stop("The hub's packages are not installed yet. Run this first:\n\n  npm ci");

say(setup ? "OpenCadre" : "OpenCadre quickstart");
await requireFreePort(port);
if (!PACKAGED && needsBuild()) {
  build();
  await requireFreePort(port);
}

const inMemory = process.env.OPENCADRE_DB_PATH === ":memory:";
const database = inMemory ? ":memory:" : resolve(process.env.OPENCADRE_DB_PATH || DEFAULT_DB);
const hadData = !inMemory && existsSync(database);
if (PACKAGED && !inMemory) mkdirSync(dirname(database), { recursive: true });
const adminToken = randomBytes(32).toString("hex");
// .origin drops :80, the form the console compares hub addresses in.
const address = new URL(`http://localhost:${port}`).origin;

Object.assign(process.env, {
  PORT: String(port),
  OPENCADRE_HOST: "127.0.0.1",
  OPENCADRE_DB_PATH: database,
  OPENCADRE_ADMIN_TOKEN: adminToken,
  // The hub logs every request at "info", which would push the link off the screen.
  OPENCADRE_LOG_LEVEL: process.env.OPENCADRE_LOG_LEVEL || "warn",
  // Set, not left to the hub: the link is requested over 127.0.0.1, and the hub would otherwise name that.
  OPENCADRE_PUBLIC_HUB_URL: address,
});
// Often left in a shell by another hub or project. A console address would send the link's ticket to that server.
// "production" marks cookies HTTPS-only, which not every browser accepts from http://localhost. A sign-in provider
// switches sign-in links off.
for (const name of ["OPENCADRE_PUBLIC_APP_URL", "NODE_ENV", "SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY"]) delete process.env[name];

try {
  await import(pathToFileURL(HUB_ENTRY).href);
} catch (err) {
  stop(`The hub did not start: ${err.message}`);
}
// The hub has its own handler, which closes it and exits.
process.once("SIGINT", () => say(`\nStopping the hub.${inMemory ? "" : " Your data is kept."}`));
const local = `http://127.0.0.1:${port}`;
await untilHealthy(local);

async function signInLink() {
  const res = await fetch(`${local}/v1/admin/sign-in-links`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  const link = await res.json().catch(() => ({}));
  if (!res.ok) stop(`The hub is running but gave no sign-in link: ${link.error ?? `HTTP ${res.status}`}`);
  return link.url;
}

if (setup) {
  const { firstRun, openBrowser, prompter } = await import("./setup.mjs");
  const interactive = !yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  // npm runs a script from the package's folder, and keeps the one the person was in here. Only for this script: every npm
  // and npx passes both down to whatever it starts.
  const cwd = (!PACKAGED && process.env.npm_lifecycle_event === "setup" && process.env.INIT_CWD) || process.cwd();
  // Started from inside OpenCadre's own checkout, "this folder" is not the person's project, so none is offered.
  const inCheckout = !PACKAGED && !relative(ROOT, cwd).startsWith("..") && !isAbsolute(relative(ROOT, cwd));
  // Nobody at the keyboard and no --yes: nothing on this computer is changed without someone saying so.
  const { notes } = await firstRun({
    base: local, address, link: await signInLink(), ask: prompter({ interactive }), say, folder, cwd, fallback: inCheckout ? undefined : cwd,
    connectTools: connect && (interactive || yes),
  });
  if (connect && !interactive && !yes) notes.push("Your AI tools were not connected, because nobody was there to ask. Run this again with --yes to connect them.");
  const opened = open && (interactive || yes);
  const again = commandWith(...(port === 8787 ? [] : ["--port", port]), ...(email === "you@example.com" ? [] : ["--email", email]));
  const link = await signInLink();
  if (opened) openBrowser(link);
  // The link is the person's sign-in, and a signed-in person can approve commands. So it is shown only when someone is
  // answering at a terminal, and not when a program may be reading this, such as an AI that ran it for someone with --yes.
  const signIn = interactive ? `Open the console with this link. It works once and expires in 10 minutes:\n\n   ${link}`
    : `${opened ? "The console is opening in your browser. If it does not, stop" : "To open the console, stop"} this and run ${again} in your own terminal, which shows a sign-in link.`;
  say(`
OpenCadre is running at ${address}. Only this computer can reach it.

${notes.map((note) => `- ${note}`).join("\n")}

${signIn}

Keep this window open: closing it stops OpenCadre. Your data stays in ${inMemory ? "memory only, and goes when it stops" : database}.
Run ${again} for a new link.`);
} else {
  const link = { url: await signInLink() };
  say(`
The hub is running at ${address}. Only this computer can reach it.
Data: ${inMemory ? "in memory only, gone when the hub stops" : `${database} (${hadData ? "already there, kept" : "new"})`}

1. Open this link in your browser. It signs you in as ${email}, works once, and expires in 10 minutes:

   ${link.url}

2. ${hadData ? "If you have no workspace yet, name one" : "Name your workspace"}. Then press "Get my command" on the Home page, or "Add a computer" in the
   sidebar, and run the command it gives you in a terminal on this computer. It connects your coding tools to this hub.

The hub runs until you press Ctrl-C here. Run this again for a new link${inMemory ? "" : "; your data stays"}.`);
}
