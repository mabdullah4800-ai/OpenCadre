// `npm run quickstart` (scripts/quickstart.mjs), run as the process a new user starts.
//
// Each case gets its own copy of the script in a scratch folder, so nothing touches this checkout's dist/ or data/.
// Only the build is a stand-in: it writes a dist/index.js that loads the real hub from src/. Everything after that
// (the start, the database, the sign-in link) is the real thing.
import { afterEach, describe, expect, it } from "vitest";
import { type ChildProcess, spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { waitFor } from "./helpers/spawn.js";
import { tmpDir } from "./helpers/tmp.js";

const REPO = process.cwd();
// Starting the hub from source takes a second or two alone, and has taken over 60 s with other suites on the machine.
const START_TIMEOUT = 150_000;
const TIMEOUT = 300_000;
const READY = "The hub runs until you press Ctrl-C here.";
const url = (...parts: string[]) => JSON.stringify(pathToFileURL(path.join(REPO, ...parts)).href);

const HUB_FROM_SOURCE = `import { register } from ${url("node_modules", "tsx", "dist", "esm", "api", "index.mjs")};
register();
await import(${url("src", "index.ts")});
`;
const BUILD = `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist/cli", { recursive: true });
writeFileSync("dist/index.js", ${JSON.stringify(HUB_FROM_SOURCE)});
writeFileSync("dist/cli/opencadre-cli.tgz", "stand-in");
appendFileSync("builds.log", "built\\n");
`;
// Loaded into the quickstart process ahead of the script. It answers "token" with the admin token, so a test can look
// for it, and turns "ctrl-c" into the SIGINT that Windows gives no way to send to another process.
const PROBE = `data:text/javascript,${encodeURIComponent(`process.on("message", (m) => {
  if (m === "token") process.send({ token: process.env.OPENCADRE_ADMIN_TOKEN });
  if (m === "ctrl-c") process.emit("SIGINT");
});
process.channel.unref();`)}`;

function checkout() {
  const root = tmpDir("oc-quickstart-");
  mkdirSync(path.join(root, "scripts"));
  mkdirSync(path.join(root, "node_modules"));
  copyFileSync(path.join(REPO, "scripts", "quickstart.mjs"), path.join(root, "scripts", "quickstart.mjs"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", scripts: { build: "node build.mjs" } }));
  writeFileSync(path.join(root, "build.mjs"), BUILD);
  return root;
}

const freePort = () => new Promise<number>((resolve) => {
  const server = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as net.AddressInfo;
    server.close(() => resolve(port));
  });
});

/** The shell's environment without this suite's or the operator's own hub settings. */
function cleanEnv(extra: Record<string, string>) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(OPENCADRE_|SUPABASE_|VITEST|PORT$|NODE_ENV$)/i.test(k)) env[k] = v;
  }
  return { ...env, ...extra };
}

const running: ChildProcess[] = [];
afterEach(() => { for (const child of running.splice(0)) child.kill("SIGKILL"); });

function quickstart(root: string, args: string[], env: Record<string, string> = {}, cwd = REPO) {
  const child = spawn(process.execPath, ["--import", PROBE, path.join(root, "scripts", "quickstart.mjs"), ...args], {
    cwd, env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  running.push(child);
  const run = { child, out: "", exit: undefined as number | null | undefined };
  child.stdout!.on("data", (c) => (run.out += c));
  child.stderr!.on("data", (c) => (run.out += c));
  child.on("close", (code) => (run.exit = code));
  return run;
}
type Run = ReturnType<typeof quickstart>;

async function ready(run: Run) {
  await waitFor(() => run.out.includes(READY) || run.exit !== undefined, "quickstart to print its link", START_TIMEOUT);
  expect(run.exit, run.out).toBeUndefined();
}
const linkIn = (run: Run) => run.out.match(/^ +(http\S+ticket=\S+)$/m)![1];
const adminToken = (run: Run) => new Promise<string>((resolve) => {
  run.child.once("message", (m) => resolve((m as { token: string }).token));
  run.child.send("token");
});
async function ctrlC(run: Run) {
  if (process.platform === "win32") run.child.send("ctrl-c");
  else run.child.kill("SIGINT");
  await waitFor(() => run.exit !== undefined, "quickstart to stop");
}
const answers = (port: number, address = "127.0.0.1") =>
  fetch(`http://${address}:${port}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
const outside = Object.values(networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4")?.address;

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]);
}

/** Opens a sign-in link the way a browser does and answers who it signed in. */
async function signIn(link: string) {
  const opened = await fetch(link, { redirect: "manual" });
  const cookie = opened.headers.getSetCookie().find((c) => c.startsWith("oc_session="))?.split(";")[0] ?? "";
  const origin = new URL(link).origin;
  const me = await (await fetch(`${origin}/v1/auth/me`, { headers: { cookie } })).json() as { person?: { email: string }; workspaces?: { orgId: string; name: string }[] };
  const post = async (route: string, body: unknown, headers: Record<string, string> = {}) =>
    (await fetch(`${origin}${route}`, { method: "POST", headers: { "content-type": "application/json", cookie, ...headers }, body: JSON.stringify(body) })).json();
  return { location: opened.headers.get("location"), me, post };
}

describe("quickstart", { timeout: TIMEOUT }, () => {
  it("builds, starts, signs a person in, prints no admin token, and leaves nothing running; a second run keeps the data", async () => {
    const root = checkout();
    const port = await freePort();
    const database = path.join(root, "data", "opencadre.db");

    // "debug" makes the hub log all it can. The rest is a shell set up for another hub, in which the link would not work,
    // or would hand its ticket to that hub.
    const first = quickstart(root, ["--port", String(port)], {
      OPENCADRE_LOG_LEVEL: "debug", NODE_ENV: "production", SUPABASE_URL: "https://provider.example.test", SUPABASE_PUBLISHABLE_KEY: "publishable-test-value",
      OPENCADRE_HOST: "0.0.0.0", OPENCADRE_PUBLIC_HUB_URL: "https://hub.company.test", OPENCADRE_PUBLIC_APP_URL: "https://app.company.test",
    });
    await ready(first);
    expect(first.out).toContain(`The hub is running at http://localhost:${port}. Only this computer can reach it.`);
    expect(first.out).not.toContain("company.test");
    if (outside) expect(await answers(port, outside)).toBe(false);
    expect(first.out).toContain("Building the hub.");
    expect(first.out).toContain(`${database} (new)`);
    expect(linkIn(first).startsWith(`http://localhost:${port}/v1/auth/local?ticket=`)).toBe(true);

    const person = await signIn(linkIn(first));
    expect(person.location).toBe("/app/");
    expect(person.me).toMatchObject({ person: { email: "you@example.com" }, workspaces: [] });
    await person.post("/v1/workspaces", { name: "Kept Workspace" });
    const { orgId } = (await signInAgain(first, port)).me.workspaces![0];
    const { command } = await person.post("/v1/org/devices", { name: "Laptop" }, { "x-opencadre-workspace": orgId }) as { command: string };
    expect(command).toContain(`connect --hub http://localhost:${port} --code ocd_`);

    const token = await adminToken(first);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    await ctrlC(first);
    expect(first.exit).toBe(0);
    expect(first.out).toContain("Stopping the hub.");
    expect(await answers(port)).toBe(false);
    expect(first.out).not.toContain(token);
    const files = filesUnder(root);
    expect(files).toContain(database);
    for (const file of files) expect(readFileSync(file).includes(token), file).toBe(false);

    const second = quickstart(root, ["--port", String(port), "--email", "YOU@example.com"]);
    await ready(second);
    expect(second.out).not.toContain("Building the hub.");
    expect(second.out).toContain(`${database} (already there, kept)`);
    expect((await signIn(linkIn(second))).me.workspaces).toMatchObject([{ name: "Kept Workspace" }]);
    expect(await adminToken(second)).not.toBe(token);

    // Started again while it runs: no command that would put a second hub on the same database.
    const third = quickstart(root, ["--port", String(port)]);
    await waitFor(() => third.exit !== undefined, "the third quickstart to give up");
    expect(third.exit).toBe(1);
    expect(third.out).toContain(`An OpenCadre hub is already running on port ${port}.`);
    expect(third.out).toContain("OPENCADRE_DB_PATH");
    expect(third.out).not.toContain("node scripts/quickstart.mjs");
    expect(await answers(port)).toBe(true);

    // Killed outright, not asked to stop: the hub is the same process, so it goes too.
    second.child.kill("SIGKILL");
    await waitFor(() => second.exit !== undefined, "the killed quickstart to exit");
    expect(await answers(port)).toBe(false);
  });

  /** A second link for the same person, minted with the running hub's own token. */
  async function signInAgain(run: Run, port: number) {
    const res = await fetch(`http://127.0.0.1:${port}/v1/admin/sign-in-links`, {
      method: "POST", headers: { authorization: `Bearer ${await adminToken(run)}`, "content-type": "application/json" }, body: JSON.stringify({ email: "you@example.com" }),
    });
    return signIn((await res.json() as { url: string }).url);
  }

  it("builds again when a source is newer than the build", async () => {
    const root = checkout();
    const args = ["--port", String(await freePort())];
    const builds = () => readFileSync(path.join(root, "builds.log"), "utf8").trim().split("\n").length;
    for (const [expected, touch] of [[1, false], [1, false], [2, true]] as const) {
      if (touch) {
        const later = new Date(Date.now() + 60_000);
        utimesSync(path.join(root, "package.json"), later, later);
      }
      const run = quickstart(root, args);
      await ready(run);
      await ctrlC(run);
      expect(builds()).toBe(expected);
    }
  });

  it.each(["127.0.0.1", "0.0.0.0", "::1"])("says the port is taken when something else has it on %s, and touches nothing", async (address) => {
    const root = checkout();
    const holder = net.createServer();
    const bound = await new Promise<boolean>((resolve) => { holder.once("error", () => resolve(false)).listen(0, address, () => resolve(true)); });
    if (!bound) return; // a machine without IPv6
    const { port } = holder.address() as net.AddressInfo;
    try {
      const run = quickstart(root, [], { PORT: String(port) });
      await waitFor(() => run.exit !== undefined, "quickstart to give up");
      expect(run.exit).toBe(1);
      expect(run.out).toContain(`Port ${port} is already in use on this computer.`);
      expect(run.out).toMatch(/node scripts\/quickstart\.mjs --port \d+/);
      expect(existsSync(path.join(root, "data"))).toBe(false);
      expect(existsSync(path.join(root, "dist"))).toBe(false);
    } finally {
      holder.close();
    }
  });

  it("a failed build starts nothing, and a wrong option says what is wrong", async () => {
    const root = checkout();
    writeFileSync(path.join(root, "build.mjs"), "process.exit(1);\n");
    const port = String(await freePort());
    for (const [args, message] of [
      [["--port", port], "The build failed, so the hub was not started."],
      [["--port", "abc"], 'not "abc"'],
      [["--email", "nope"], '"nope" is not an email address.'],
      [["--what"], "usage: node scripts/quickstart.mjs"],
    ] as const) {
      const run = quickstart(root, [...args]);
      await waitFor(() => run.exit !== undefined, "quickstart to give up");
      expect(run.exit, run.out).toBe(1);
      expect(run.out).toContain(message);
    }
    expect(existsSync(path.join(root, "data"))).toBe(false);
  });

  it("--setup with a program reading its output shows no sign-in link, and touches no tool nobody agreed to", async () => {
    const root = checkout();
    for (const dir of ["cli", "scripts"]) cpSync(path.join(REPO, dir), path.join(root, dir), { recursive: true });
    const home = tmpDir("oc-quickstart-home-");
    writeFileSync(path.join(home, ".claude.json"), "{}");
    const env = { OPENCADRE_HOOK_HOME: home, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData"), LOCALAPPDATA: path.join(home, "AppData") };
    for (const [args, says] of [
      [[], "nobody was there to ask"],
      [["--yes", "--no-open"], "no folder was given"], // started inside the checkout, which is not the person's project
    ] as const) {
      const run = quickstart(root, ["--setup", "--port", String(await freePort()), ...args], env, root);
      await waitFor(() => run.out.includes("Keep this window open") || run.exit !== undefined, "setup to finish", START_TIMEOUT);
      expect(run.exit, run.out).toBeUndefined();
      expect(run.out).toContain(says);
      expect(run.out).toContain("Once an AI tool is connected, its risky commands will wait for your OK.");
      expect(run.out).toMatch(/run npm run setup -- --port \d+ in your own terminal, which shows a sign-in link/);
      expect(run.out).not.toContain("ticket");
      expect(run.out).not.toContain(await adminToken(run));
      await ctrlC(run);
      expect(run.exit).toBe(0);
    }
    expect(readFileSync(path.join(home, ".claude.json"), "utf8")).toBe("{}");
    expect(existsSync(path.join(home, ".opencadre"))).toBe(false);
  });

  it("npm run quickstart runs this script", () => {
    expect(JSON.parse(readFileSync("package.json", "utf8")).scripts.quickstart).toBe("node scripts/quickstart.mjs");
  });
});
