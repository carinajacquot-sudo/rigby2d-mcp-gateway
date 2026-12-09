// SPDX-License-Identifier: MIT
// Rigby2D MCP gateway: a Streamable HTTP MCP endpoint in front of the official Rigby2D stdio
// server, plus a project store the agent and the browser editor both use.
//
//   Agent (Claude) --HTTP--> this gateway --stdio--> Rigby2D MCP server --files--> project store
//
// Environment:
//   AUTH_TOKENS        "label:token" entries, comma separated, seeded as valid bearer tokens.
//                      When empty, a token is generated at boot and printed to the log once.
//   PUBLIC_BASE_URL    https://<service>.onrender.com (used in the /files/upload links)
//   PROJECTS_DIR       where projects live (default /var/data/projects when writable, else ./data/projects)
//   DATA_DIR           tokens + runtime copy (default next to PROJECTS_DIR)
//   MAX_UPLOAD_MB      largest upload accepted (default 80; Render free has 512 MB of RAM)
//   ALLOW_ANON_TOOLS   "1" lets /mcp run without a token (health checks only, not recommended)

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';
import multer from 'multer';

import { RigbyPool } from './pool.js';
import { McpSessions, mcpRouter } from './mcp-http.js';
import { Store, HttpError } from './store.js';
import { TokenStore } from './tokens.js';
import { extractZip, mergeWorkFile, readWorkFile } from './merge.js';
import { HEAVY_TOOLS, memoryHeadroom, memoryLimit, memoryUsed, mb } from './memory.js';
import { zip } from '../vendor/rigby2d/src/editor/zip.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.resolve(here, '../vendor/rigby2d');
const VERSION = fs.readFileSync(path.join(VENDOR, 'version'), 'utf8').trim();
const startedAt = new Date();

const log = (...args) => console.log(new Date().toISOString(), ...args);

// ---- configuration ---------------------------------------------------------------------------

function pickDir(preferred, fallback) {
  try {
    fs.mkdirSync(preferred, { recursive: true });
    fs.accessSync(preferred, fs.constants.W_OK);
    return preferred;
  } catch {
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

const DATA_DIR = process.env.DATA_DIR
  ? pickDir(process.env.DATA_DIR, path.resolve(here, '../data'))
  : pickDir('/var/data', path.resolve(here, '../data'));
const PROJECTS_DIR = process.env.PROJECTS_DIR
  ? pickDir(process.env.PROJECTS_DIR, path.resolve(here, '../data/projects'))
  : pickDir(path.join(DATA_DIR, 'projects'), path.resolve(here, '../data/projects'));
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB ?? 80);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PROJECTS_DIR, { recursive: true });

const store = new Store(PROJECTS_DIR);
const tokens = new TokenStore({
  dataDir: DATA_DIR,
  seedTokens: (process.env.AUTH_TOKENS ?? '')
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean),
  ttlMs: Number(process.env.TOKEN_TTL_DAYS ?? 0) * 86_400_000,
});
const pool = new RigbyPool({ vendorDir: VENDOR, cacheDir: DATA_DIR, log });
const sessions = new McpSessions();

if (tokens.list().length === 0) {
  const { label, token } = tokens.create('boot');
  log(`[tokens] no AUTH_TOKENS set: generated token for '${label}' (shown once): ${token}`);
  log('[tokens] set AUTH_TOKENS="agent:<token>" in Render to keep the same token across restarts.');
}

// ---- app -------------------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
});

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Frame-Options', 'DENY');
  next();
});

/** Bearer token check: Authorization: Bearer <t>, X-Api-Key: <t> or ?key=<t>. */
function bearer(req) {
  const header = req.get('Authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  return m ? m[1].trim() : (req.get('X-Api-Key') ?? req.query.key ?? '').toString().trim();
}

function requireToken(req, res, next) {
  if (process.env.ALLOW_ANON_TOOLS === '1' && req.path === '/mcp') return next();
  const token = bearer(req);
  if (!token || !tokens.verify(token)) {
    res
      .status(401)
      .set('WWW-Authenticate', 'Bearer realm="rigby2d"')
      .json({ error: 'unauthorized', message: 'Send Authorization: Bearer <token>. GET /health for status, /help for setup.' });
    return;
  }
  next();
}

/** Wraps an async route so HttpErrors keep their status. */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---- health (public) -------------------------------------------------------------------------

app.get('/health', wrap(async (req, res) => {
  const projects = store.list();
  const rigby = [...pool.servers.values()].length;
  const body = {
    status: 'ok',
    role: 'rigby2d-mcp-gateway',
    gateway_version: encodeURIComponent(VERSION),
    rigby2d_version: VERSION,
    protocol_versions: ['2025-06-18', '2025-03-26', '2024-11-05'],
    transport: 'streamable-http',
    endpoint: '/mcp',
    auth: 'bearer',
    uptime_seconds: Math.round((Date.now() - startedAt.getTime()) / 1000),
    projects_dir: PROJECTS_DIR,
    projects: projects.map((p) => p.project),
    running_servers: rigby,
    memory: { used: mb(memoryUsed()), limit: mb(memoryLimit()), headroom: mb(memoryHeadroom()) },
    now: new Date().toISOString(),
    limits: {
      upload_mb: MAX_UPLOAD_MB,
      note: 'Render free: the service sleeps after 15 min of inactivity and its disk is ephemeral unless a persistent disk is mounted.',
    },
  };
  res.json(body);
}));

app.get('/help', wrap((req, res) => {
  res.type('text/plain').send(HELP);
}));

app.get('/', wrap((req, res) => {
  res.type('text/plain').send(HELP);
}));

// ---- MCP endpoint ----------------------------------------------------------------------------

const router = mcpRouter({ store, pool, sessions, log });
app.post('/mcp', requireToken, express.json({ limit: `${Math.max(8, MAX_UPLOAD_MB)}mb` }), wrap(router));
app.get('/mcp', requireToken, wrap(router));
app.delete('/mcp', requireToken, wrap(router));

// ---- API (token protected) -------------------------------------------------------------------

const api = express.Router();
api.use(requireToken);
api.use(express.json({ limit: '4mb' }));

api.get('/projects', wrap((req, res) => {
  res.json({ projects: store.list(), projects_dir: PROJECTS_DIR });
}));

api.post('/projects', wrap((req, res) => {
  const name = String(req.body?.name ?? '').trim();
  if (!name) throw new HttpError(400, "body needs { name: 'my-character' }");
  const dir = store.ensureProject(name);
  store.write(name, '.keep', Buffer.from(`project ${name}\n`));
  res.status(201).json({ project: name, path: dir });
}));

api.delete('/projects/:project', wrap((req, res) => {
  store.deleteProject(req.params.project);
  res.json({ deleted: req.params.project });
}));

api.get('/projects/:project/files', wrap((req, res) => {
  const project = store.list().find((p) => p.project === req.params.project);
  if (!project) throw new HttpError(404, `no project '${req.params.project}'`);
  res.json(project);
}));

api.get('/projects/:project/raw/*', wrap((req, res) => {
  const ref = req.params[0];
  const { target, st } = store.stat(req.params.project, ref);
  res.type(path.extname(target) || 'application/octet-stream');
  res.set('Content-Length', String(st.size));
  fs.createReadStream(target).pipe(res);
}));

api.put('/projects/:project/files/*', wrap((req, res) => {
  const ref = req.params[0];
  const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body));
  if (!Buffer.isBuffer(req.body)) throw new HttpError(415, 'send the raw bytes (Content-Type: application/octet-stream)');
  res.json(store.write(req.params.project, ref, buffer));
}));

api.delete('/projects/:project/files/*', wrap((req, res) => {
  store.remove(req.params.project, req.params[0]);
  res.json({ removed: req.params[0] });
}));

/** Upload a .rigby (or the .zip an editor export produces) into a project. */
api.post('/projects/:project/workfile', upload.single('file'), wrap((req, res) => {
  if (!req.file) throw new HttpError(400, 'multipart field "file" is required');
  const entries = readWorkFile(req.file.buffer);
  const merged = mergeWorkFile(store.ensureProject(req.params.project), entries, {
    mode: String(req.query.mode ?? req.body?.mode ?? 'replace') === 'images' ? 'images' : 'replace',
    target: String(req.query.as ?? req.body?.as ?? 'project.rigby'),
  });
  res.json({ project: req.params.project, ...merged });
}));

/** Upload loose files (artwork, an exported atlas, a JSON skeleton). */
api.post('/projects/:project/assets', upload.single('file'), wrap((req, res) => {
  if (!req.file) throw new HttpError(400, 'multipart field "file" is required');
  const name = String(req.query.as ?? req.body?.as ?? req.file.originalname ?? 'upload.bin');
  if (name.toLowerCase().endsWith('.zip')) {
    const out = extractZip(store.ensureProject(req.params.project), req.file.buffer);
    res.json({ project: req.params.project, ...out });
    return;
  }
  res.json(store.write(req.params.project, name, req.file.buffer));
}));

/** Download the whole project as a .rigby-ready zip (what the editor opens). */
api.get('/projects/:project/archive', wrap(async (req, res) => {
  const buffer = await store.zipProject(req.params.project, (files) => zip(files));
  res.type('application/zip');
  res.set('Content-Disposition', `attachment; filename="${req.params.project}.rigby"`);
  res.send(Buffer.from(buffer));
}));

/** The tool catalogue, straight from the official server (61 tools). */
api.get('/tools', wrap(async (req, res) => {
  const folder = store.ensureProject(req.query.project ?? '_scratch');
  const response = await pool.request(folder, { jsonrpc: '2.0', id: 'tools', method: 'tools/list', params: {} });
  res.json(response.result ?? response.error);
}));

/** Observability: which project servers are running, sessions, tokens. */
api.get('/status', wrap((req, res) => {
  res.json({
    projects_dir: PROJECTS_DIR,
    running: [...pool.servers.entries()].map(([folder, entry]) => ({
      project: path.basename(folder),
      pid: entry.child.pid,
      started: entry.info?.serverInfo ?? null,
    })),
    sessions: sessions.sessions?.size ?? 0,
    tokens: tokens.list(),
    memory: { used: mb(memoryUsed()), limit: mb(memoryLimit()), headroom: mb(memoryHeadroom()) },
    heavy_tools: [...HEAVY_TOOLS],
    rss_mb: Math.round(process.memoryUsage().rss / 1048576),
    load: os.loadavg().map((n) => Math.round(n * 100) / 100),
  });
}));

app.use('/api', api);

// ---- token management (loopback or bootstrap only) --------------------------------------------

/**
 * Token creation is open only while no AUTH_TOKENS is configured (first boot), so a lost token can
 * be recovered by redeploying; with AUTH_TOKENS set the seeded token can create more.
 */
app.post('/admin/tokens', wrap((req, res) => {
  const seeded = Boolean((process.env.AUTH_TOKENS ?? '').trim());
  const token = bearer(req);
  if (seeded && !tokens.verify(token)) {
    throw new HttpError(401, 'unauthorized: send an existing token');
  }
  const created = tokens.create(String(req.body?.label ?? 'agent').slice(0, 40));
  res.status(201).json({ ...created, warning: 'Store this token now: only its hash is kept.' });
}));

// ---- browser helpers (human in the loop) -----------------------------------------------------

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>
 :root { color-scheme: dark }
 body { font: 15px/1.5 ui-sans-serif, system-ui, sans-serif; background:#0B1512; color:#E9DFC6;
        margin:0; padding:40px 24px; }
 main { max-width: 760px; margin: 0 auto }
 h1 { font-size: 22px; letter-spacing:.02em; margin:0 0 6px }
 p.sub { color:#9fb3ab; margin:0 0 28px }
 .card { border:1px solid #1F3A34; border-radius:10px; padding:18px 20px; margin:0 0 18px;
         background:#0F1E1A }
 label { display:block; font-weight:600; margin:14px 0 6px }
 input[type=text], input[type=password], input[type=file] { width:100%; box-sizing:border-box;
   padding:10px 12px; border-radius:8px; border:1px solid #234a41; background:#0a1411;
   color:#E9DFC6; font:inherit }
 button { margin-top:16px; padding:11px 18px; border-radius:8px; border:0; font:inherit;
          font-weight:700; background:#E0922E; color:#151005; cursor:pointer }
 code { background:#0a1411; padding:2px 6px; border-radius:5px; color:#7fd3c0 }
 pre { background:#0a1411; padding:14px; border-radius:8px; overflow:auto; font-size:13px }
 a { color:#E0922E }
 small { color:#8fa39c }
</style></head><body><main>${body}</main></body></html>`;

app.get('/files/upload', wrap((req, res) => {
  const project = String(req.query.project ?? 'main').replace(/[^a-zA-Z0-9._-]/g, '') || 'main';
  res.type('html').send(
    page(
      'Rigby2D gateway · upload',
      `<h1>Send a project to the agent</h1>
       <p class="sub">Pick the <b>.rigby</b> your editor saved (File ▸ Save): the gateway stores it in the
       project folder the AI works in.</p>
       <div class="card">
         <form id="f">
           <label>Token</label>
           <input type="password" id="token" placeholder="rgby_…" autocomplete="off">
           <label>Project name</label>
           <input type="text" id="project" value="${project}">
           <label>Work file (.rigby) or .zip</label>
           <input type="file" id="file" accept=".rigby,.zip,application/zip">
           <label>Mode</label>
           <select id="mode" style="width:100%;padding:10px;border-radius:8px;background:#0a1411;color:#E9DFC6;border:1px solid #234a41">
             <option value="replace">replace — the uploaded file becomes the project</option>
             <option value="images">images — keep the agent's edits, take only the new artwork</option>
           </select>
           <button type="submit">Upload</button>
         </form>
         <pre id="out">—</pre>
       </div>
       <p><small>Download what the agent has: <a id="dl" href="#">project archive</a> (paste a token above first).</small></p>
       <script>
         const $ = (id) => document.getElementById(id);
         $('f').addEventListener('submit', async (e) => {
           e.preventDefault();
           const project = $('project').value.trim();
           const body = new FormData();
           body.append('file', $('file').files[0]);
           $('out').textContent = 'uploading…';
           const r = await fetch('/api/projects/' + encodeURIComponent(project) + '/workfile?mode=' + $('mode').value, {
             method: 'POST', body, headers: { Authorization: 'Bearer ' + $('token').value.trim() } });
           $('out').textContent = JSON.stringify(await r.json().catch(() => ({ status: r.status })), null, 2);
         });
         $('token').addEventListener('input', () => {
           const p = $('project').value.trim() || 'main';
           $('dl').href = '/api/projects/' + encodeURIComponent(p) + '/archive?key=' + encodeURIComponent($('token').value.trim());
         });
       </script>`,
    ),
  );
}));

app.get('/files/download', wrap((req, res) => {
  const project = String(req.query.project ?? 'main').replace(/[^a-zA-Z0-9._-]/g, '') || 'main';
  res.type('html').send(
    page(
      'Rigby2D gateway · download',
      `<h1>Bring the agent's work into the editor</h1>
       <p class="sub">This downloads the project as a <b>.rigby</b> archive: drop it on
       <a href="https://rigby2d.com/editor/" target="_blank" rel="noopener">rigby2d.com/editor</a> to open it.</p>
       <div class="card">
         <label>Token</label><input type="password" id="token" placeholder="rgby_…">
         <label>Project name</label><input type="text" id="project" value="${project}">
         <button id="go">Download .rigby</button>
         <p><small id="hint"></small></p>
       </div>
       <script>
         document.getElementById('go').addEventListener('click', () => {
           const t = document.getElementById('token').value.trim();
           const p = document.getElementById('project').value.trim() || 'main';
           window.location.href = '/api/projects/' + encodeURIComponent(p) + '/archive?key=' + encodeURIComponent(t);
         });
       </script>`,
    ),
  );
}));

// ---- errors ----------------------------------------------------------------------------------

app.use((req, res) => res.status(404).json({ error: 'not found', see: '/help' }));

app.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({ error: 'file too large', max_mb: MAX_UPLOAD_MB });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }
  if (/memory|ENOMEM/i.test(String(err?.message ?? ''))) {
    res.status(503).set('Retry-After', '20').json({ error: 'out of memory', message: String(err.message) });
    return;
  }
  log(`[http] ${err?.stack ?? err}`);
  res.status(500).json({ error: 'internal error', message: String(err?.message ?? err) });
});

// ---- background upkeep ------------------------------------------------------------------------

const sweeper = setInterval(() => {
  const valid = new Set(store.list().map((p) => path.join(PROJECTS_DIR, p.project)));
  pool.sweep(valid);
  sessions.sweep();
}, 60_000);
sweeper.unref?.();

// ---- start -------------------------------------------------------------------------------------

const PORT = Number(process.env.PORT ?? 8080);
const server = app.listen(PORT, '0.0.0.0', () => {
  const url = PUBLIC_BASE_URL || `http://127.0.0.1:${PORT}`;
  log(`[gateway] Rigby2D MCP gateway up on :${PORT} · Rigby2D ${VERSION}`);
  log(`[gateway] MCP endpoint: ${url}/mcp · health: ${url}/health`);
  log(`[gateway] projects: ${PROJECTS_DIR}`);
  log(`[gateway] upload UI: ${url}/files/upload · download: ${url}/files/download`);
  pool.ready.then((dir) => log(`[gateway] Rigby2D runtime ready in ${dir}`)).catch((e) => log(`[gateway] runtime failed: ${e.message}`));
});

const shutdown = (signal) => {
  log(`[gateway] ${signal}: shutting down`);
  pool.stopAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => log(`[gateway] unhandled rejection: ${e?.stack ?? e}`));

export { app, server };

const HELP = `Rigby2D MCP gateway ${VERSION} — Streamable HTTP in front of the official Rigby2D MCP server.

MCP endpoint     POST /mcp          (Authorization: Bearer <token>, Mcp-Param: project=<name>)
                 GET  /mcp          (Accept: text/event-stream — server stream, 202 when no session)
                 DELETE /mcp        (ends a session)

Health           GET  /health       (public: status, versions, projects)
Browser          GET  /files/upload (send a .rigby to the agent)
                 GET  /files/download (take the agent's .rigby back to rigby2d.com/editor)

API (Bearer)     GET    /api/projects
                 POST   /api/projects                      {"name":"hero"}
                 GET    /api/projects/<name>/files
                 GET    /api/projects/<name>/raw/<file>
                 PUT    /api/projects/<name>/files/<file>  (raw bytes)
                 DELETE /api/projects/<name>/files/<file>
                 POST   /api/projects/<name>/workfile      multipart file=<.rigby|.zip>&mode=replace|images
                 POST   /api/projects/<name>/assets        multipart file=<png|zip>&as=<path>
                 GET    /api/projects/<name>/archive       (.rigby zip)
                 GET    /api/tools?project=<name>          (the official tool list)
                 GET    /api/status
                 POST   /admin/tokens {"label":"claude"}   (existing token required once seeded)

Environment      AUTH_TOKENS, PROJECTS_DIR, DATA_DIR, PUBLIC_BASE_URL, MAX_UPLOAD_MB, TOKEN_TTL_DAYS
`;
