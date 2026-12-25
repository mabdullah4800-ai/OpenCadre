# Changelog

User-visible changes, newest first. Write each entry for the person it affects.

## Unreleased

- The approval gate now recognizes more spellings of the commands it already covers, such as `rm -rfv`, `rm --recursive --force`, `git push origin +main`, `git reset HEAD~1 --hard`, `git clean --force`, and `git`, `terraform` or `kubectl` commands with a global option before the subcommand. `docker compose down -v` counts as `docker-prune`. Two new rules cover `find … -delete` (`find-delete`) and `aws s3 rm --recursive` (`s3-recursive-delete`); add either name to `disabledCategories` to turn it off. In Ask mode, a force push, hard reset or forced clean that points git at another repository (`git -C dir`) is always held, because the current folder's branch says nothing about that repository. An exempt git command no longer lets the rest of the line through with it (`git clean -fd && terraform destroy`), and the build-output allowlist no longer reads a path such as `/etc` as a switch. The gate runs on each computer, so update the installed copy there to get this ([docs/upgrading.md](docs/upgrading.md)).
- You can sign in to the console on a hub with no sign-in provider. The hub's admin runs `POST /v1/admin/sign-in-links` with the admin token and an email address, and gets a link that signs that browser in once, within ten minutes. The link is refused on a hub that has a sign-in provider configured.
- Initial public release of the OpenCadre hub, console, CLI and client hooks.
- The hub ships without a payment provider. New workspaces start on the non-expiring plan unless `OPENCADRE_BILLING=on`.
