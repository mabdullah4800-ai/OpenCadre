# Self-hosting a hub

To try OpenCadre on one computer, run `npm run quickstart` ([README](../README.md#quick-start)) and stop here. This page is for a hub that keeps running or that other computers connect to.

It assumes you have cloned the repository and run `npm ci` in it. Run every command from the repository folder. Where bash and PowerShell differ, both are shown; a single block works in both.

## Settings

The hub reads environment variables only. **It does not load a `.env` file by itself, and neither does `npm start`.** Copy the example file, then edit the copy:

```bash
cp .env.example .env
```

```powershell
Copy-Item .env.example .env
```

| Variable | Set it to |
|---|---|
| `OPENCADRE_ADMIN_TOKEN` | A long random secret. Whoever has it can sign in as anyone, so treat it as root. |
| `NODE_ENV` | `production`, once people reach the hub over HTTPS (add this line; it is not in the example file). Session cookies are then sent over HTTPS only, and `POST /v1/orgs` is closed instead of open when no admin token is set. The Docker image sets it already. |
| `OPENCADRE_PUBLIC_HUB_URL` | The address other computers and people use, such as `https://hub.example.com`. It goes into connect commands, sign-in links and invites. Unset, the hub prints `http://localhost:<port>`, which works only on the computer it runs on. |
| `OPENCADRE_PUBLIC_APP_URL` | The console's address, only if it differs from the hub's. |
| `OPENCADRE_HOST` | The address to listen on. Unset means every address of this machine. Use `127.0.0.1` when a proxy on the same machine is the only way in. Leave it unset in Docker. |
| `PORT` | The port to listen on. Default `8787`. |
| `OPENCADRE_DB_PATH` | The database file. Default `data/opencadre.db` under the folder you start the hub from. |

To generate the admin token:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The other settings are described in [.env.example](../.env.example).

## Start it

```bash
npm run build
node --env-file=.env dist/index.js
```

`npm start` runs the same program without the file, so use it only when your shell or service manager already sets the variables. `GET /health` answers `{"status":"ok",...}` once the hub is up.

## Sign in

With no sign-in provider, you make a one-time link with the admin token. It works once, for ten minutes:

```bash
curl -X POST http://localhost:8787/v1/admin/sign-in-links \
  -H "authorization: Bearer <admin token>" -H "content-type: application/json" \
  -d '{"email":"you@example.com","name":"Your Name"}'
```

```powershell
(Invoke-RestMethod -Method Post http://localhost:8787/v1/admin/sign-in-links `
  -Headers @{ authorization = "Bearer <admin token>" } -ContentType "application/json" `
  -Body '{"email":"you@example.com","name":"Your Name"}').url
```

Open the `url` you get back in your browser and name your workspace. Send a link privately, and open it yourself: an app that previews links uses it up.

With `NODE_ENV=production`, sign in over HTTPS. The browser does not keep the session over plain `http://`, except that some browsers allow it on `localhost`.

**A public hub needs a sign-in provider.** Local links let whoever holds the admin token sign in as any address, which suits only you or a small team. Set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`, and the hub verifies people through Supabase and refuses local links. People who already signed in locally stay signed in, so the local owner can invite their provider account as an owner before signing out. Anyone who signs in with a verified email address can create a workspace, unless you set `OPENCADRE_SIGNUP=closed`. That applies to you as well, so create your own workspace first.

## HTTPS behind a reverse proxy

The hub speaks plain HTTP. Put a proxy that terminates HTTPS in front of it, and set `OPENCADRE_PUBLIC_HUB_URL` to the `https://` address. With [Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy), which gets the certificate itself, this is the whole Caddyfile:

```text
hub.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

Caddy does the following by default. With another proxy, set it up yourself:

- Pass the original `Host` header. The console's live updates are refused when it does not match the address in the browser.
- Set `X-Forwarded-Proto` and `X-Forwarded-For`. The hub believes them only from a loopback or private address. Without `X-Forwarded-For`, all your computers and people share one rate limit.
- Pass WebSocket upgrades on `/live`.
- Allow a request to stay open for 280 seconds, the longest wait for mail or an approval. nginx ends it after 60 by default, so set [`proxy_read_timeout 300s;`](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_read_timeout).

## Docker

Set `OPENCADRE_ADMIN_TOKEN` and `OPENCADRE_PUBLIC_HUB_URL` in `.env`, and leave `OPENCADRE_HOST` empty: a hub listening on `127.0.0.1` inside the container cannot be reached. Keep the example's `PORT` and `OPENCADRE_DB_PATH`.

```bash
docker build -t opencadre .
docker run -d --name opencadre --restart unless-stopped -p 127.0.0.1:8787:8787 -v opencadre-data:/app/data --env-file .env opencadre
```

- **The volume holds everything.** The database is `/app/data/opencadre.db`. Without `-v opencadre-data:/app/data`, a new container starts empty.
- The hub runs as user 1000, so a host folder mounted there must be writable by that user.
- `-p 127.0.0.1:8787:8787` lets only this machine reach the hub, for a proxy on the same machine. Use `-p 8787:8787` to open it to your network.
- The hub cannot see which port you publish. If it is not the container's own (`-p 9000:8787`), `OPENCADRE_PUBLIC_HUB_URL` must name it.

## Turn approvals on

A connected computer starts in Notify: a risky command is recorded and it runs. To have commands wait for a person, sign in as an owner or admin, open **Settings > Safety**, set the workspace default to **Ask** and press **Save**. You can set a different mode for one project on the same page. An agent's key cannot change the mode.

| Mode | A risky command |
|---|---|
| Off | Nothing from the hub. Each computer's own setting decides, and that is Notify unless someone changed it. |
| Notify | Is recorded, and runs. |
| Ask | Waits for a person. It is denied if nobody decides within nine minutes (100 seconds in Cline). |
| Strict | As Ask, without the exceptions below. |

The gate reads the mode from the hub when an agent attempts a risky command. If the hub cannot be reached or fails to answer, it uses the last mode that computer read for the project: Ask or Strict denies the command, Notify lets it run. So while the hub is down, a computer that has not read the mode since you chose Ask still lets commands run.

A chat the hub has no session for, such as a Grok subagent, follows the workspace's mode too, but it cannot ask for approval: Ask and Strict deny its risky commands, and Notify runs them without a record. This needs both the hub and the computer's copy of the gate to be up to date ([Upgrading](upgrading.md)). With either one older, such a chat still gets the last mode the computer read.

Ask lets two things through: deleting only build output, such as `rm -rf ./dist` or `node_modules`, and a force push, hard reset or `git clean` on a branch other than `main`, `master`, `production`, `prod` or `release`.

A request appears in the console's **Inbox**. Anyone signed in to the workspace who can see it can decide it; an agent cannot. The gate covers commands run in a connected tool's shell, in projects you enabled. It does not cover MCP tool calls or a tool's own file editing. The rules, and what a computer can set for itself, are in [the gate's README](../examples/hooks/README.md).

## Back up and restore

Everything is in the one SQLite database, shared files included. Agent keys are stored as hashes, but messages and webhook headers are readable, so keep backups private. `.env` is not in the database: keep a copy of it somewhere safe too.

**Back up** at any time, with the hub running or stopped:

```bash
node -e "new (require('better-sqlite3'))('data/opencadre.db', { readonly: true, fileMustExist: true }).backup('opencadre-backup.db')"
```

If you set `OPENCADRE_DB_PATH`, use that path in place of `data/opencadre.db`, here and in the restore. A wrong path stops with `unable to open database file` or `directory does not exist`, and no backup is written. On Windows, write the path with forward slashes, such as `D:/hub/opencadre.db`.

Do not copy `opencadre.db` by itself while the hub runs. Recent writes are in `opencadre.db-wal` beside it, and the command above includes them.

In Docker:

```bash
docker exec opencadre node -e "new (require('better-sqlite3'))('data/opencadre.db', { readonly: true, fileMustExist: true }).backup('data/opencadre-backup.db')"
docker cp opencadre:/app/data/opencadre-backup.db .
```

**Restore** with the hub stopped. Move the old database aside together with its `-wal` and `-shm` files, because an old `-wal` file must not be applied to the restored copy. If a folder named `replaced` is there from an earlier restore, these commands stop without changing anything: use another name.

```bash
mkdir replaced && mv data/opencadre.db* replaced/ && cp opencadre-backup.db data/opencadre.db
```

```powershell
$ErrorActionPreference = "Stop"; mkdir replaced; Move-Item data/opencadre.db* replaced/; Copy-Item opencadre-backup.db data/opencadre.db
```

Then start the hub. Anything after the backup is gone, including computers connected and agent keys made since.

In Docker, copy the backup into the stopped container's volume and put it in place. **This deletes the volume's current database**, so back that up first if you may need it:

```bash
docker stop opencadre
docker cp opencadre-backup.db opencadre:/app/data/opencadre-backup.db
docker run --rm --user root -v opencadre-data:/app/data opencadre sh -c "cd data && chown 1000:1000 opencadre-backup.db && rm -f opencadre.db opencadre.db-wal opencadre.db-shm && mv opencadre-backup.db opencadre.db"
docker start opencadre
```

[`docker cp`](https://docs.docker.com/reference/cli/docker/container/cp/) makes the copied file belong to root, and the hub runs as user 1000, so `chown` hands it over.

On a new computer or with a new volume, make the container first: build the image, then run the `docker run` command [above](#docker) with `docker create` in place of `docker run -d`. Then run the same four commands.

## Upgrade the hub

Back up first and stop the hub. Then:

```bash
git pull
npm ci
npm run build
```

Start it again. Changes to the database are applied at startup. They only add to it, so if you have to go back, an older build still starts on the newer database and logs a warning.

In Docker, the volume keeps your data while you replace the container:

```bash
git pull
docker build -t opencadre .
docker stop opencadre
docker rm opencadre
```

Then run the same `docker run` command as before.

Connected computers keep the helpers they have until each is upgraded: see [Upgrading OpenCadre](./upgrading.md).
