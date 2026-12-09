# Rigby2D MCP gateway — what was studied, built and tested

## 1. The official server (read from source, tag 0.6.2)

`jaisurya-dev-art/rigby2d` ships the MCP server at `src/mcp/server.js`:

- **Transport: stdio only.** `serveStdio()` in `src/mcp/protocol.js` reads newline-delimited JSON-RPC
  on stdin and writes one JSON line per response on stdout. `npm run` is unusable (npm prints to
  stdout); the doc says to run `node src/mcp/server.js --root <dir>`.
- **Protocol revisions implemented: `2025-06-18`, `2025-03-26`, `2024-11-05`.** Methods:
  `initialize` (negotiates and echoes the version), `ping`, `tools/list`, `tools/call`,
  `notifications/*` (ignored). Unknown methods → `-32601`; a non-object message → `-32600`;
  unparsable line → `-32700`; batches are refused.
- **No sessions, no auth, no HTTP**: session ids, headers and the MCP `Mcp-Session-Id` handshake are
  the gateway's job.
- **61 tools** built in seven modules (`tools.js` 12 read/convert, `edits.js` 8 + constraint and
  authoring tools, `film.js` 15, `rigging.js` 7, `scene.js` 5, `scripting.js` 1, `authoring.js`
  meshes/poses/face controls). Names confirmed at runtime: `tools/list` → 61.
- **Dependencies**: zero for everything except `run_script` (Pyodide) and reading PSD files
  (`ag-psd`). Everything else — sprite sheets (`SoftRenderer` in `src/editor/raster.js`, a pure-JS
  rasteriser), ZIP I/O, binary `.skel` — runs on plain Node 20.
- **Filesystem confinement**: `Workspace.open(roots)` resolves the folders given on the command line
  and every tool path goes through `workspace.existing()` / `writable()`, which refuse anything
  outside those roots (`realpath` based, so symlinks cannot escape). That is the security boundary
  the gateway relies on instead of re-implementing it.

Consequence for the architecture: one child process **per project folder**, each spawned with that
single folder as its root. The tools then cannot reach any other project, the gateway's own data, or
the host.

## 2. What the gateway adds

| Layer | File | Notes |
| --- | --- | --- |
| Streamable HTTP transport | `src/mcp-http.js` | `POST/GET/DELETE /mcp`, `Mcp-Session-Id` issued at `initialize`, `MCP-Protocol-Version` checked, `202` for notifications, `404` for unknown sessions (client re-initialises), SSE stream on `GET`, spec revision `2025-06-18`/`2025-03-26`/`2024-11-05`. Errors keep the official server's JSON-RPC codes. |
| Process pool | `src/pool.js` | forks `vendor/rigby2d/src/mcp/server.js <folder>`, serialises requests per child, per-tool timeouts (240 s sprite sheets, 120 s scripts, 90 s else), respawn after a crash, idle sweep, `MAX_SERVERS` (2) so Render's 512 MB survives, runtime copied to `DATA_DIR/cache/runtime` so uploaded projects can never overwrite the server code. |
| Project store | `src/store.js` | `<PROJECTS_DIR>/<project>/…`, slug validation, `..`/absolute/symlink refusal, zip in/out. |
| Work-file merge | `src/merge.js` | `replace` (file wins) and `images` (keep the agent's `project.json`, take new artwork) using the official ZIP reader/writer so the archive stays a valid `.rigby`. |
| Auth | `src/tokens.js` | bearer tokens, SHA-256 at rest, seeded from `AUTH_TOKENS`, mint through `POST /admin/tokens`, optional TTL, persisted in `DATA_DIR`. |
| HTTP app | `src/index.js` | `/health`, `/help`, `/mcp`, `/api/*` (projects, files, archive, tools, status), `/files/upload` + `/files/download` (human in the loop), error handling, graceful shutdown. |

## 3. Tests actually run (local, Node 20.20.2, Rigby2D 0.6.2)

`node test/smoke.mjs http://127.0.0.1:8099 <token> final1 test/fixture-nila.rigby` → **14/14**

| # | Check | Result |
| --- | --- | --- |
| 1 | `GET /health` | ok, reports Rigby2D version and project list |
| 2 | request without token | `401` |
| 3 | `initialize` | `2025-06-18`, `Mcp-Session-Id` issued |
| 4 | `tools/list` | **61 tools** |
| 5 | `notifications/initialized` | `202` |
| 6 | unknown session id | `404` (client re-initialises) |
| 7 | unknown method | `-32601` from the official server |
| 8 | upload `.rigby` (2.3 MB, 74 entries) | 39 bones, 3 animations |
| 9 | `tools/call inspect_project` | name NILA, 39 bones, 42 slots, 3 animations |
| 10 | `tools/call describe_rig` | 39 bones |
| 11 | `tools/call validate_project` | `valid: true` |
| 12 | `tools/call add_bone` | bone written to the project |
| 13 | read-back after write | new bone visible on the next call (same folder) |
| 14 | `GET /api/projects/<p>/archive` | 2.3 MB `.rigby` zip, 3 entries after the sprite sheet |

Additional manual checks:

- `export_sprite_sheet` (the heavy tool: software renderer, 12 frames, packed, PNG encode) →
  `hero_sheet.png` 565 KB + `hero_sheet.json`, **11.5 s**, then downloadable through the archive.
- `run_script` with Pyodide installed → `{"dryRun":true,"output":["hello from python"]}`, ~2.8 s after
  a 2.5 s Pyodide load, +170 MB RSS. Without Pyodide the tool degrades to
  *"run_script needs Pyodide…"* instead of crashing.
- Path traversal: `inspect_project {"path":"../../etc/passwd"}` → *File not found* (official
  `Workspace`), `GET /api/projects/<p>/raw/../../tokens.json` → `404`, `POST /api/projects/..%2f..%2ftmp/...` → `400`.
- `GET /mcp` with `Accept: text/event-stream` → stream opens; `DELETE /mcp` → `204`, next call → `404`.
- `POST /admin/tokens` with a valid seeded token → new token returned once.

## 4. Deployment

The Render workspace is not reachable from this environment: `api.render.com` answers `401` without
a key, no Render credential exists in the workspace, and `rigby2d-mcp-gateway.onrender.com` answers
`404 x-render-routing: no-server` (the name is registered but nothing is deployed).

Two supported paths, both idempotent:

1. **Blueprint**: Render ▸ New ▸ Blueprint ▸ `carinajacquot-sudo/rigby2d-mcp-gateway` (the repo has
   `render.yaml`: Node, free plan, health check `/health`). Fill `AUTH_TOKENS` when asked.
2. **API script**: `RENDER_API_KEY=rnd_… node scripts/deploy-render.mjs` — creates/updates the
   service, sets the env vars, deploys, waits for `live`, runs the smoke test, prints the token and
   the Claude command.

The n8n service is not referenced anywhere in this repo or scripts: the deploy script only ever
touches the service named `rigby2d-mcp-gateway` (and refuses to run against another name unless
`--name` says so explicitly).

## 5. Remaining limits

- Free plan sleeps after ~15 min idle → 30–60 s cold start on the first call; the gateway answers
  `404` on a stale session so clients re-initialise. A ping loop keeps it warm only while it runs.
- Free disk is ephemeral: projects survive sleep/wake, not a redeploy. A disk mounted at `/var/data`
  (paid) makes them durable; otherwise keep the master `.rigby` locally / in git and re-upload with
  `mode=images`.
- `MAX_SERVERS=2` and `MAX_UPLOAD_MB=80` keep the process inside 512 MB. `run_script` (Pyodide,
  ~170 MB) works but is the heaviest call; sprite sheets of long animations can hit the 240 s timeout.
- The gateway cannot drive the rigby2d.com tab: the loop is save → `/files/upload` → tools →
  `/files/download` (or `scripts/sync.mjs`).
- PSD import needs `ag-psd` + a canvas; AutoRig from a layered `.rigby` works as is. Video encoding is
  an editor feature (File ▸ Render animation), not an MCP tool.
