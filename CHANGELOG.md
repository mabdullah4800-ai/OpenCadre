# Changelog

User-visible changes, newest first. Write each entry for the person it affects.

## Unreleased

- Running your own hub needs no configuration. `npm run quickstart` builds the hub, starts it for this computer only and prints a sign-in link. A hub with no public address set now prints `http://localhost:<port>` in connect commands and, in Docker, sign-in links, where it printed an address that never worked. The `opencadre` CLI, run with no `--hub` on a computer that is not connected yet, uses `http://localhost:8787`. For any other name or a proxy, set `OPENCADRE_PUBLIC_HUB_URL`: links no longer follow the request's Host header unless it names this machine. `OPENCADRE_HOST` chooses the address the hub listens on.
- Installing the hub needs no C++ compiler any more. On Windows without Visual Studio, `npm install` stopped while compiling `better-sqlite3`, which ships ready-made binaries. On a system those don't cover, compile it with `npm explore better-sqlite3 -- npm run build-release`. `npm run build` also works with npm 12.
- You can sign in to the console on a hub with no sign-in provider. The hub's admin runs `POST /v1/admin/sign-in-links` with the admin token and an email address, and gets a link that signs that browser in once, within ten minutes. The link is refused on a hub that has a sign-in provider configured.
- The README and docs now match the code. Approvals wait for a person only in Ask or Strict; Notify, the default, records a command and lets it run. `opencadre connect` and `doctor` now say so too, and connect no longer says idle wake is on in Claude Code, because that is not verified. There is no OpenCadre package on npm: use the connect command your console prints. A new [self-hosting guide](docs/self-hosting.md) covers settings, HTTPS, Docker, turning approvals on, backups and upgrades. The CLI package now says MIT, like the rest of the project.
- Initial public release of the OpenCadre hub, console, CLI and client hooks.
- The hub ships without a payment provider. New workspaces start on the non-expiring plan unless `OPENCADRE_BILLING=on`.
