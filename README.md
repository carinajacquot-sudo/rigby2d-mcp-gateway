# Rigby2D MCP gateway (Streamable HTTP on Render)

A remote **MCP (Model Context Protocol)** endpoint that drives **Rigby2D**'s official MCP server,
plus a token-protected **project store** so the agent works on real `.rigby` files.

```
Agent (Claude) ──HTTPS /mcp──► gateway (Render, Node) ──stdio──► Rigby2D MCP server ──► project files
                                    └── /files/upload, /files/download ──► your browser / the Rigby2D editor
```

- **All 61 official tools**, unchanged: the gateway forwards JSON-RPC to the unmodified server from
  `jaisurya-dev-art/rigby2d` (`vendor/rigby2d/src`, MIT/Apache-2.0), one child process per project
  folder — so `add_bone`, `set_ik_target_key`, `make_mesh`, `lip_sync`, `run_script`,
  `export_sprite_sheet`, `autorig` … behave exactly as in the official release.
- **Transport**: Streamable HTTP, protocol revisions `2025-06-18`, `2025-03-26`, `2024-11-05`.
  `initialize` issues `Mcp-Session-Id`, later calls must send it (404 → the client re-initialises),
  notifications answer `202`, `GET /mcp` opens the server stream, `DELETE /mcp` ends the session.
- **Files**: projects live in `PROJECTS_DIR`, one folder per project, and every tool path is
  confined to that folder by the official `Workspace` class. Upload the editor's `.rigby` (or the
  `.zip` an export produces), download the project back as a `.rigby` to reopen it in the editor.
- **Security**: bearer token on `/mcp` and `/api/*`, only the SHA-256 of tokens is stored, project
  slugs are validated, no arbitrary filesystem access, no secrets in responses, `X-Frame-Options: DENY`.

## Quick start

```bash
npm ci
AUTH_TOKENS="agent:$(node -e "console.log('rgby_'+require('crypto').randomBytes(24).toString('base64url'))")" \
  PUBLIC_BASE_URL=http://localhost:8080 npm start
node test/smoke.mjs http://localhost:8080 <token> demo test/fixture-nila.rigby
```

## Deploy on Render (free)

1. Push this repo to GitHub (already done: `carinajacquot-sudo/rigby2d-mcp-gateway`).
2. Render ▸ **New** ▸ **Blueprint** (or **Web Service** → *Deploy from a Git repository*).
   - Runtime **Node**, Plan **Free**, Build `npm ci --omit=dev`, Start `node src/index.js`,
     Health check path `/health`.
   - Env: `AUTH_TOKENS=agent:<token>`, `PUBLIC_BASE_URL=https://<service>.onrender.com`,
     optional `MAX_UPLOAD_MB=80`, `MAX_SERVERS=2`, `TOKEN_TTL_DAYS=0`.
   - Optional (keeps files across restarts): add a **Disk** mounted at `/var/data` — it is paid on
     Render; without it the disk is ephemeral (see *Limits*).
3. `node test/smoke.mjs https://<service>.onrender.com <token> hero test/fixture-nila.rigby`

## Connect Claude

Claude Code / any client with remote MCP support (`mcpServers` with `type: "http"`):

```bash
claude mcp add --transport http rigby2d https://<service>.onrender.com/mcp \
  --header "Authorization: Bearer <token>" --header "Mcp-Param: project=hero"
```

Claude Desktop, `claude_desktop_config.json` (needs a client build that supports remote servers;
otherwise use the `mcp-remote` bridge shown in `docs/CLAUDE.md`):

```json
{
  "mcpServers": {
    "rigby2d": {
      "type": "http",
      "url": "https://<service>.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer <token>",
        "Mcp-Param": "project=hero"
      }
    }
  }
}
```

## Keeping the editor and the store in sync

The gateway cannot reach into the rigby2d.com tab: the browser editor has no remote-control API.
The loop is explicit, and it keeps the agent on real files:

| Direction | How |
| --- | --- |
| Editor → gateway | In the editor *File ▸ Save* the `.rigby`, then `/files/upload` (or `POST /api/projects/<name>/workfile`). `mode=replace` takes the whole file; `mode=images` keeps the agent's edited `project.json` and only takes the new artwork. |
| Agent → project | The agent calls the tools; they write into the project folder on the gateway. |
| Gateway → editor | `GET /api/projects/<name>/archive` (or `/files/download`) returns a `.rigby`; open it at <https://rigby2d.com/editor/>. |
| Automated | `scripts/sync.mjs` uploads a local folder on change and pulls the archive back (`npm run sync -- pull <project>`). |

## Limits (honest list)

- **Render free sleeps** after ~15 min idle: the first MCP call after that block waits ~30–60 s while
  the container boots. Clients retry; nothing is lost except open sessions, which the client
  re-initialises (the gateway answers 404 on an unknown session, as the spec requires). A ping script
  only keeps it warm while it runs and is not a guarantee.
- **Ephemeral disk on free**: projects and tokens survive a *sleep/wake* (same container) but not a
  *redeploy* or a restart on another instance. Mount a disk at `/var/data` (paid) for durability, or
  keep the master copy in git / on your machine and push it again — `mode=images` makes that cheap.
- **`run_script`** needs Pyodide (~64 MB download on first use, ~170 MB RAM): included in
  `dependencies`, first call is slow; uses a lot of the free 512 MB.
- **PSD (`autorig` from a PSD)** needs `ag-psd` (not installed by default; it also needs a canvas).
  AutoRig on a layered **.rigby** works out of the box.
- **Video rendering** is an editor feature (File ▸ Render animation), not an MCP tool: the gateway
  can prepare scenes, cameras, film output settings and sprite sheets, not encode a film.
- **Uploads** are capped (`MAX_UPLOAD_MB`, 80 by default) to fit Render free's RAM.
- The Rigby2D server is mirrored in `vendor/rigby2d` at version **0.6.2**; update with
  `node scripts/vendor.mjs <tag>` when upstream changes.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | – | status, versions, project list |
| POST/GET/DELETE | `/mcp` | bearer | MCP endpoint (Streamable HTTP) |
| GET | `/files/upload`, `/files/download` | UI + token | human in the loop |
| GET | `/api/projects` | bearer | projects and files |
| POST | `/api/projects/<name>/workfile` | bearer | upload `.rigby` / `.zip` |
| POST | `/api/projects/<name>/assets` | bearer | upload images or a zip |
| GET | `/api/projects/<name>/archive` | bearer | download `.rigby` |
| GET | `/api/tools` | bearer | official tool catalogue |
| GET | `/api/status` | bearer | child processes, sessions, memory |
| POST | `/admin/tokens` | bearer | mint another token |

## Licence

Gateway: MIT. `vendor/rigby2d` is Rigby2D, MIT OR Apache-2.0 (see `vendor/rigby2d/LICENSE-*`).

## Live instance

- MCP endpoint: `https://rigby2d-mcp-gateway.onrender.com/mcp`
- Health: `https://rigby2d-mcp-gateway.onrender.com/health`
- Service: Render free, Node 20, Frankfurt (see `LIVRAISON.md` for the token and the client config)
- Smoke test against production: `TOKEN=… node test/smoke.mjs https://rigby2d-mcp-gateway.onrender.com $TOKEN hero test/fixture-nila.rigby`

## Deploying with the Render API (script)

```bash
RENDER_API_KEY=rnd_... node scripts/deploy-render.mjs
# creates/updates the free web service, sets AUTH_TOKENS, deploys, waits, then runs the smoke test
```
