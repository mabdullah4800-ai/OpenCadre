// The addresses a hub prints (src/public-url.ts): localhost with nothing configured, the configured address when there
// is one, and never the name in a forged Host header.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { startHub } from "./helpers/device-hub.js";
import { waitFor } from "./helpers/spawn.js";
import { tmpDir } from "./helpers/tmp.js";
import { mcpResource, oauthConsentOrigin, oauthIssuer } from "../src/oauth.js";
import { noteListeningAddress, publicAddressProblem, publicConsoleUrl, publicHubUrl, requestConsoleUrl } from "../src/public-url.js";

const ADMIN = "test-admin-token-for-public-url";
const FORGED = "attacker.example.test";

beforeEach(() => {
  for (const name of ["OPENCADRE_PUBLIC_HUB_URL", "OPENCADRE_PUBLIC_APP_URL", "PORT", "SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY"]) vi.stubEnv(name, undefined);
  vi.stubEnv("OPENCADRE_ADMIN_TOKEN", ADMIN);
  vi.stubEnv("OPENCADRE_BILLING", ""); // a self-hosted hub: a new workspace may add a computer
});
afterEach(() => {
  noteListeningAddress(null);
  vi.unstubAllEnvs();
});

describe("with no address configured", () => {
  it("the hub, the console and the OAuth issuer are localhost on the hub's port", () => {
    for (const url of [publicHubUrl, publicConsoleUrl, oauthIssuer, oauthConsentOrigin]) expect(url()).toBe("http://localhost:8787");
    expect(mcpResource()).toBe("http://localhost:8787/mcp");
    vi.stubEnv("PORT", "9123");
    expect(publicHubUrl()).toBe("http://localhost:9123");
    vi.stubEnv("NODE_ENV", "production");
    expect(publicConsoleUrl()).toBe("http://localhost:9123");
    expect(oauthConsentOrigin()).toBe("http://localhost:9123");
  });

  it.each([
    ["::", "http://localhost:4000"],
    ["0.0.0.0", "http://localhost:4000"],
    ["127.0.0.1", "http://localhost:4000"],
    ["192.168.1.20", "http://192.168.1.20:4000"],
    ["fd00::1", "http://[fd00::1]:4000"],
  ])("listening on %s it is %s, whatever PORT says", (address, expected) => {
    vi.stubEnv("PORT", "0");
    noteListeningAddress({ address, port: 4000, family: address.includes(":") ? "IPv6" : "IPv4" });
    expect(publicHubUrl()).toBe(expected);
  });
});

describe("the startup warning for a hub other computers cannot find", () => {
  it("is given in production or with a sign-in provider, and only while the hub's address is not set", () => {
    expect(publicAddressProblem(false)).toBeNull();
    expect(publicAddressProblem(true)).toContain("http://localhost:8787");
    vi.stubEnv("NODE_ENV", "production");
    expect(publicAddressProblem(false)).toContain("OPENCADRE_PUBLIC_HUB_URL");
    expect(publicAddressProblem(false)).toContain("works only on this computer");
    noteListeningAddress({ address: "192.168.1.20", port: 8787, family: "IPv4" });
    expect(publicAddressProblem(false)).toContain("http://192.168.1.20:8787, which other computers may not reach");
    // The console's own address doesn't fix connect commands or OAuth.
    vi.stubEnv("OPENCADRE_PUBLIC_APP_URL", "https://app.example.test");
    expect(publicAddressProblem(false)).toContain("so connect commands and agents' sign-in use");
    vi.stubEnv("OPENCADRE_PUBLIC_HUB_URL", "https://hub.example.test");
    expect(publicAddressProblem(true)).toBeNull();
  });
});

describe("a configured address wins", () => {
  it("the hub address serves both, and the console can have its own", () => {
    noteListeningAddress({ address: "::", port: 4000, family: "IPv6" });
    vi.stubEnv("OPENCADRE_PUBLIC_HUB_URL", "https://hub.example.test/");
    expect([publicHubUrl(), publicConsoleUrl()]).toEqual(["https://hub.example.test", "https://hub.example.test"]);
    vi.stubEnv("OPENCADRE_PUBLIC_APP_URL", "https://app.example.test/");
    expect([publicHubUrl(), publicConsoleUrl()]).toEqual(["https://hub.example.test", "https://app.example.test"]);
  });
});

describe("requestConsoleUrl: which Host headers count outside production", () => {
  const from = (host: string | undefined, localAddress = "::ffff:192.168.1.20", secure = false) => requestConsoleUrl({ host, localAddress, secure });

  it("a loopback name, on any port, and the address the connection arrived at", () => {
    expect(from("localhost:9000")).toBe("http://localhost:9000");
    expect(from("127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(from("[::1]:8787")).toBe("http://[::1]:8787");
    expect(from("192.168.1.20:8787")).toBe("http://192.168.1.20:8787");
    expect(from("[fd00::1]:8787", "fd00::1", true)).toBe("https://[fd00::1]:8787");
  });

  it.each([FORGED, "192.168.1.99:8787", `localhost.${FORGED}`, `localhost:1@${FORGED}`, `127.0.0.1.${FORGED}`, "not a host", "", undefined])("never %j", (host) => {
    expect(from(host)).toBe("http://localhost:8787");
  });

  it("only the origin is taken from a name that does count", () => {
    expect(from(`localhost:9000/${FORGED}?x=`)).toBe("http://localhost:9000");
  });
});

describe("a forged Host header", () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  beforeAll(async () => { hub = await startHub(); });
  afterAll(async () => { await hub.close(); });

  const send = (method: string, route: string, headers: Record<string, string>, body?: unknown) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
      const req = http.request(`${hub.url}${route}`, { method, headers: { "content-type": "application/json", ...headers } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
      });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });

  /** Every link the hub builds for a person, asked for with this Host header. */
  async function links(host: string) {
    const signIn = await send("POST", "/v1/admin/sign-in-links", { host, authorization: `Bearer ${ADMIN}` }, { email: "owner@example.test" });
    expect(signIn.status).toBe(201);
    const { url } = JSON.parse(signIn.text) as { url: string };
    const opened = await send("GET", new URL(url).pathname + new URL(url).search, {});
    const cookie = opened.headers["set-cookie"]!.find((c) => c.startsWith("oc_session="))!.split(";")[0];
    const made = await send("POST", "/v1/workspaces", { cookie }, { name: "Links" });
    expect(made.status).toBe(201);
    const me = JSON.parse((await send("GET", "/v1/auth/me", { cookie })).text) as { workspaces: { orgId: string }[] };
    const { orgId } = me.workspaces[0];
    const invite = await send("POST", `/v1/workspaces/${orgId}/invites`, { host, cookie, "x-opencadre-workspace": orgId }, { role: "member" });
    expect(invite.status, invite.text).toBe(201);
    const device = await send("POST", "/v1/org/devices", { host, cookie, "x-opencadre-workspace": orgId }, { name: `Laptop ${host}` });
    expect(device.status, device.text).toBe(201);

    // The provider flow hands its return address to the provider, so it is a sign-in link too.
    vi.stubEnv("SUPABASE_URL", "https://provider.example.test");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-test-value");
    const start = await send("GET", "/v1/auth/start?provider=github", { host });
    expect(start.status).toBe(302);
    vi.stubEnv("SUPABASE_URL", undefined);
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", undefined);
    return {
      signIn: new URL(url).origin,
      invite: new URL((JSON.parse(invite.text) as { url: string }).url).origin,
      provider: new URL(new URL(start.headers.location!).searchParams.get("redirect_to")!).origin,
      command: (JSON.parse(device.text) as { command: string }).command.match(/--hub (\S+)/)![1],
    };
  }

  const all = (origin: string) => ({ signIn: origin, invite: origin, provider: origin, command: origin });

  it("changes no link in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(await links(FORGED)).toEqual(all("http://localhost:8787"));
    expect(await links("localhost:1")).toEqual(all("http://localhost:8787"));
  });

  it("changes no link once an address is configured, in production or not", async () => {
    vi.stubEnv("OPENCADRE_PUBLIC_HUB_URL", "https://hub.example.test");
    expect(await links(FORGED)).toEqual(all("https://hub.example.test"));
    vi.stubEnv("NODE_ENV", "production");
    expect(await links(FORGED)).toEqual(all("https://hub.example.test"));
  });

  it("changes no link outside production either, while this machine's own address still does", async () => {
    expect(await links(FORGED)).toEqual(all("http://localhost:8787"));
    const own = new URL(hub.url);
    expect(await links(own.host)).toEqual({ ...all(own.origin), command: "http://localhost:8787" });
  });
});

describe("the hub process (src/index.ts)", { timeout: 90_000 }, () => {
  /** Starts the real entry point on a free port and reads the address from its own log. */
  async function boot(env: Record<string, string>) {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(process.cwd(), "src", "index.ts")], {
      env: {
        ...process.env, VITEST: "", PORT: "0", OPENCADRE_LOG_LEVEL: "info", OPENCADRE_BILLING: "",
        OPENCADRE_DB_PATH: path.join(tmpDir("oc-public-url-"), "hub.db"), ...env,
      },
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const line = () => out.split("\n").find((l) => l.includes('"opencadre listening"') && l.endsWith("}"));
    await waitFor(() => Boolean(line()) || child.exitCode !== null, "the hub to listen", 60_000);
    const { port, host } = JSON.parse(line() ?? "{}") as { port: number; host?: string };
    const stop = () => new Promise((resolve) => { child.once("exit", resolve); child.kill(); });
    return { port, host, stop, log: () => out };
  }
  const outside = Object.values(networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4")?.address;
  const reaches = (address: string, port: number) =>
    fetch(`http://${address}:${port}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);

  it("prints the port it really listens on, and listens on every address by default", async () => {
    const hub = await boot({});
    try {
      expect(hub.port).toBeGreaterThan(0);
      expect(hub.host).toBeUndefined();
      expect(hub.log()).not.toContain("OPENCADRE_PUBLIC_HUB_URL is not set");
      if (outside) expect(await reaches(outside, hub.port)).toBe(true);
      const post = async (route: string, key: string, body: unknown) => (await fetch(`http://127.0.0.1:${hub.port}${route}`, {
        method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
      })).json();
      const { bootstrapKey } = await post("/v1/orgs", ADMIN, { name: "Port" }) as { bootstrapKey: string };
      const { apiKey } = await post("/v1/agents", bootstrapKey, { name: "Coder" }) as { apiKey: string };
      const me = await (await fetch(`http://127.0.0.1:${hub.port}/v1/me`, { headers: { authorization: `Bearer ${apiKey}` } })).json() as { hubUrl: string };
      expect(me.hubUrl).toBe(`http://localhost:${hub.port}`);
    } finally {
      await hub.stop();
    }
  });

  it("OPENCADRE_HOST limits the address it listens on", async () => {
    const hub = await boot({ OPENCADRE_HOST: "127.0.0.1", SUPABASE_URL: "https://provider.example.test", SUPABASE_PUBLISHABLE_KEY: "publishable-test-value" });
    try {
      await waitFor(() => hub.log().includes(`OPENCADRE_PUBLIC_HUB_URL is not set, so sign-in, links and connect commands use http://localhost:${hub.port}`), "the address warning");
      expect(hub.host).toBe("127.0.0.1");
      expect(await reaches("127.0.0.1", hub.port)).toBe(true);
      if (outside) expect(await reaches(outside, hub.port)).toBe(false);
    } finally {
      await hub.stop();
    }
  });
});
