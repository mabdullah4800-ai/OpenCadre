# Changelog

User-visible changes, newest first. Write each entry for the person it affects.

## Unreleased

- Running your own hub needs no configuration. `npm run quickstart` builds the hub, starts it for this computer only and prints a sign-in link. A hub with no public address set now prints `http://localhost:<port>` in connect commands and, in Docker, sign-in links, where it printed an address that never worked. The `opencadre` CLI, run with no `--hub` on a computer that is not connected yet, uses `http://localhost:8787`. For any other name or a proxy, set `OPENCADRE_PUBLIC_HUB_URL`: links no longer follow the request's Host header unless it names this machine. `OPENCADRE_HOST` chooses the address the hub listens on.
- Installing the hub needs no C++ compiler any more. On Windows without Visual Studio, `npm install` stopped while compiling `better-sqlite3`, which ships ready-made binaries. On a system those don't cover, compile it with `npm explore better-sqlite3 -- npm run build-release`. `npm run build` also works with npm 12.
- The approval gate closes more ways around its rules:
  - It reads a command that sits in a substitution (`$(…)`, backticks) or that another command prints into a shell (`echo "…" | bash`).
  - `agent-config-write` now covers the files that switch the gate on and say what it holds (`~/.opencadre/approval-gate.json` and each client's hook file), deleting them included, and PowerShell's `Set-Content`, `Copy-Item` and similar.
  - A new rule, `remote-branch-delete`, holds `git push origin :branch` and `--delete`. In Ask mode only a protected branch counts.
  - A command so large or deeply nested that the gate fails while reading it is blocked instead of let through.
  - In Ask mode the branch exemption follows `cd`, so `cd ../other && git push --force` is held; a subfolder of the same repository stays exempt. A folder the gate cannot work out (`cd "$dir"`) counts as another repository. A push of every branch (`--all`, `--mirror`, `:`) is never exempt.
  - `git push --mirror`, `aws s3 rb --force`, and `npm`, `pnpm`, `yarn` or `docker` commands with a global option before the subcommand are held like their plain forms.
- The approval gate now recognizes more spellings of the commands it already covers, such as `rm -rfv`, `rm --recursive --force`, `git push origin +main`, `git reset HEAD~1 --hard`, `git clean --force`, and `git`, `terraform` or `kubectl` commands with a global option before the subcommand. `docker compose down -v` counts as `docker-prune`. Two new rules cover `find … -delete` (`find-delete`) and `aws s3 rm --recursive` (`s3-recursive-delete`); add either name to `disabledCategories` to turn it off. In Ask mode, a force push, hard reset or forced clean that points git at another repository (`git -C dir`) is always held, because the current folder's branch says nothing about that repository. An exempt git command no longer lets the rest of the line through with it (`git clean -fd && terraform destroy`), and the build-output allowlist no longer reads a path such as `/etc` as a switch. The gate runs on each computer, so update the installed copy there to get this ([docs/upgrading.md](docs/upgrading.md)).
- You can sign in to the console on a hub with no sign-in provider. The hub's admin runs `POST /v1/admin/sign-in-links` with the admin token and an email address, and gets a link that signs that browser in once, within ten minutes. The link is refused on a hub that has a sign-in provider configured.
- Initial public release of the OpenCadre hub, console, CLI and client hooks.
- The hub ships without a payment provider. New workspaces start on the non-expiring plan unless `OPENCADRE_BILLING=on`.
