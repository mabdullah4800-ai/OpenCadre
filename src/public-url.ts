import type { AddressInfo } from "node:net";

/** The addresses this hub prints: in connect commands, OAuth metadata, sign-in links and invites.
 *
 * OPENCADRE_PUBLIC_HUB_URL (agents) and OPENCADRE_PUBLIC_APP_URL (the console) win. With neither set, the hub names
 * itself where it listens, so a hub started with no configuration prints commands that work on the same computer. */

const configured = (name: string) => process.env[name]?.trim().replace(/\/+$/, "") || null;

let listening: AddressInfo | null = null;
/** Called by src/index.ts once the server is bound: PORT may be 0, so only the socket knows the real port. */
export function noteListeningAddress(address: AddressInfo | string | null): void {
  listening = address && typeof address === "object" ? address : null;
}

// Wildcards, and the loopback addresses "localhost" resolves to.
const REACHED_AS_LOCALHOST = new Set(["::", "0.0.0.0", "127.0.0.1", "::1"]);

function listeningUrl(): string {
  const port = listening?.port ?? (Number(process.env.PORT) || 8787);
  const address = listening?.address ?? "::";
  const host = REACHED_AS_LOCALHOST.has(address) ? "localhost" : address.includes(":") ? `[${address}]` : address;
  // .origin drops :80, the form browsers and OAuth clients compare origins in.
  return new URL(`http://${host}:${port}`).origin;
}

/** The hub's public origin, no trailing slash: what every printed command is built from. */
export const publicHubUrl = (): string => configured("OPENCADRE_PUBLIC_HUB_URL") ?? listeningUrl();

/** The console's public origin. The hub serves the console itself unless it is told otherwise. */
export const publicConsoleUrl = (): string => configured("OPENCADRE_PUBLIC_APP_URL") ?? publicHubUrl();

const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/;

/** What to warn about at startup, or null: a hub meant for other computers that does not know its public address. */
export function publicAddressProblem(signInProvider: boolean): string | null {
  if (configured("OPENCADRE_PUBLIC_HUB_URL")) return null;
  if (process.env.NODE_ENV !== "production" && !signInProvider) return null;
  const url = listeningUrl();
  const uses = configured("OPENCADRE_PUBLIC_APP_URL") ? "connect commands and agents' sign-in" : "sign-in, links and connect commands";
  const reach = LOOPBACK_HOST.test(new URL(url).hostname) ? "works only on this computer" : "other computers may not reach";
  return `OPENCADRE_PUBLIC_HUB_URL is not set, so ${uses} use ${url}, which ${reach}. Set it to the address people reach this hub at`;
}

/** What requestConsoleUrl needs from a request. */
export interface RequestAddress {
  secure: boolean;
  /** The Host header. */
  host: string | undefined;
  /** The address the connection arrived at (socket.localAddress). */
  localAddress: string | undefined;
}

/** The console's origin for a link handed to a person: a sign-in link, an invite.
 *
 * The Host header is whatever the caller wrote, and a sign-in link built from a forged one would send its ticket to
 * someone else's server. So it is never used in production or once a public address is configured. Otherwise it is used
 * only when it names this machine: a loopback name, or the address the connection arrived at. That keeps links working
 * for a hub opened by its LAN address, or through a forwarded port on localhost. */
export function requestConsoleUrl({ secure, host, localAddress }: RequestAddress): string {
  const fixed = process.env.NODE_ENV === "production" || configured("OPENCADRE_PUBLIC_APP_URL") || configured("OPENCADRE_PUBLIC_HUB_URL");
  if (fixed || !host) return publicConsoleUrl();
  let url: URL;
  try {
    url = new URL(`${secure ? "https" : "http"}://${host}`);
  } catch {
    return publicConsoleUrl();
  }
  const local = localAddress?.replace(/^::ffff:/i, "");
  const arrivedAt = local?.includes(":") ? `[${local}]` : local;
  return LOOPBACK_HOST.test(url.hostname) || url.hostname === arrivedAt ? url.origin : publicConsoleUrl();
}
