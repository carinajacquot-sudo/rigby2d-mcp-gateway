// SPDX-License-Identifier: MIT
// Streamable HTTP transport (MCP revision 2025-06-18 / 2025-03-26) in front of the official
// Rigby2D stdio server, one child process per project.
//
// What this implements, from the spec:
//   POST /mcp      a single JSON-RPC message; a request gets `application/json` back, a
//                  notification or response gets 202 with no body. The client names the project
//                  folder with Mcp-Param `project`, or `?project=` / `?path=` (older revisions).
//   GET  /mcp      opens the SSE stream of server-initiated messages (202 when no session is open).
//   DELETE /mcp    ends a session.
//   Mcp-Session-Id  issued on initialize, required on later calls, 404 when unknown (the client
//                  then re-initialises), `MCP-Protocol-Version` checked against what was negotiated.
// Errors are JSON-RPC errors with the official server's own codes, forwarded unchanged.

import crypto from 'node:crypto';

import { HEAVY_HEADROOM, HeavySlot, memoryHeadroom, mb } from './memory.js';
import { HttpError } from './store.js';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export class McpSessions {
  constructor({ ttlMs = 30 * 60_000 } = {}) {
    this.ttlMs = ttlMs;
    this.sessions = new Map();
  }

  create(folder, protocolVersion) {
    const id = crypto.randomUUID();
    this.sessions.set(id, { id, folder, protocolVersion, createdAt: Date.now(), lastUsed: Date.now(), sse: null });
    return this.sessions.get(id);
  }

  get(id) {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (Date.now() - session.lastUsed > this.ttlMs) {
      this.sessions.delete(id);
      return null;
    }
    session.lastUsed = Date.now();
    return session;
  }

  drop(id) {
    this.sessions.delete(id);
  }

  sweep() {
    for (const [id, session] of this.sessions) {
      if (Date.now() - session.lastUsed > this.ttlMs) {
        try {
          session.sse?.end();
        } catch {
          /* closed already */
        }
        this.sessions.delete(id);
      }
    }
  }
}

/** Builds the /mcp router. `deps`: { store, pool, sessions, log }. */
export function mcpRouter(deps) {
  const { store, pool, sessions, log } = deps;
  const heavy = new HeavySlot();
  const json = (res, status, body, headers = {}) => {
    res.status(status).type('application/json').set(headers).send(JSON.stringify(body));
  };

  /** Resolves the project folder from the request, confined to the project store. */
  const resolveFolder = (req, session) => {
    // Spec form is one header: `Mcp-Param: project=hero`. Older clients pass ?project= / ?path=.
    const mcpParam = req.get('Mcp-Param') ?? '';
    const m = /project\s*=\s*"?([^",;]+)"?/i.exec(mcpParam);
    const raw = (m ? m[1] : null) ?? req.get('Mcp-Param-project') ?? req.query.project ?? req.query.path ?? session?.folder;
    if (!raw) {
      throw new HttpError(400, "Missing project. Add Mcp-Param: project=<name> (header), or ?project=<name> on the URL. GET /projects lists the names.");
    }
    // keep dots and dashes, drop separators: a path like /var/data/projects/hero becomes "hero"
    const slug = String(raw)
      .trim()
      .split(/[\\/]/)
      .filter(Boolean)
      .pop()
      ?.replace(/[^a-zA-Z0-9._-]/g, '') ?? '';
    if (!slug) throw new HttpError(400, `invalid project '${raw}'`);
    return { slug, folder: store.ensureProject(slug) };
  };

  return async (req, res) => {
    try {
      if (req.method === 'POST') return await post(req, res);
      if (req.method === 'GET') return await get(req, res);
      if (req.method === 'DELETE') return await del(req, res);
      res.status(405).set('Allow', 'GET, POST, DELETE').send('method not allowed');
    } catch (e) {
      if (e instanceof HttpError) return json(res, e.status, { error: { code: -32600, message: e.message } });
      log(`[mcp] ${e.stack ?? e}`);
      return json(res, 500, { error: { code: -32603, message: `internal error: ${e.message}` } });
    }
  };

  async function post(req, res) {
    const accept = req.get('Accept') ?? '*/*';
    if (!accept.includes('application/json') && !accept.includes('*/*')) {
      throw new HttpError(406, "Accept must allow application/json (text/event-stream too, if you want server messages)");
    }
    const body = req.body;
    if (body === undefined || body === null || (typeof body !== 'object' && !Array.isArray(body))) {
      return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    }
    if (Array.isArray(body)) {
      return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'JSON-RPC batches are not supported' } });
    }
    if (body.jsonrpc !== '2.0') {
      return json(res, 400, { jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'not a JSON-RPC 2.0 message' } });
    }

    // --- session handling -----------------------------------------------------
    const sessionId = req.get('Mcp-Session-Id');
    let session = null;
    if (sessionId) {
      session = sessions.get(sessionId);
      if (!session) {
        return json(res, 404, { jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'Session not found: re-initialize' } }, { 'Mcp-Session-Id': sessionId });
      }
      const version = req.get('MCP-Protocol-Version');
      if (version && !SUPPORTED_VERSIONS.includes(version)) {
        return json(res, 400, { jsonrpc: '2.0', id: body.id ?? null, error: { code: -32600, message: `unsupported MCP-Protocol-Version '${version}'` } });
      }
    } else if (body.method !== 'initialize') {
      // A request that needs a session, sent without one: the spec says 400.
      if (body.id !== undefined) {
        return json(res, 400, { jsonrpc: '2.0', id: body.id, error: { code: -32600, message: 'Missing Mcp-Session-Id: call initialize first' } });
      }
    }

    const { slug, folder } = resolveFolder(req, session);
    log(`[mcp] ${body.method ?? 'response'} -> ${slug}${body.params?.name ? ` (${body.params.name})` : ''}`);

    // Notifications and client responses: forward, answer 202.
    if (body.id === undefined) {
      if (session) pool.notify(session.folder ?? folder, body);
      else pool.notify(folder, body);
      return res.status(202).end();
    }

    // Requests.
    const target = session?.folder ?? folder;
    let response;
    if (pool.constructor.isHeavy(body)) {
      // One heavy tool at a time, and only with room for it: on Render free a sprite sheet can take
      // several hundred MB and an OOM kill would look like a dead service to the agent.
      if (memoryHeadroom() < HEAVY_HEADROOM) {
        return json(
          res,
          503,
          {
            jsonrpc: '2.0',
            id: body.id,
            error: {
              code: -32603,
              message: `${body.params.name} needs more free memory (${mb(memoryHeadroom())} free, ${mb(HEAVY_HEADROOM)} needed for heavy tools). Retry in a few seconds, or render fewer or shorter animations.`,
            },
          },
          { 'Retry-After': '15' },
        );
      }
      response = await heavy.run(() => pool.request(target, body));
    } else {
      response = await pool.request(target, body);
    }

    const headers = {};
    if (body.method === 'initialize' && response?.result && !session) {
      const version = response.result.protocolVersion ?? '2025-06-18';
      session = sessions.create(target, version);
      response.result = {
        ...response.result,
        instructions: `${response.result.instructions ?? ''}\n\nRigby2D gateway: files live in the project store (/projects). Upload with GET /files/upload or POST /projects/<name>/files, read with GET /files/download, list with GET /projects.`.trim(),
      };
      headers['Mcp-Session-Id'] = session.id;
    }
    if (session) headers.session = session.id;
    if (session?.protocolVersion && body.method !== 'initialize') headers['MCP-Protocol-Version'] = session.protocolVersion;
    // surfaced to the agent path, so a container restart is visible
    headers['X-Rigby-Project'] = target.replace(/.*\//, '');

    return json(res, 200, response?.error && !response.jsonrpc ? { jsonrpc: '2.0', id: body.id, error: response.error } : response, headers);
  }

  async function get(req, res) {
    const accept = req.get('Accept') ?? '';
    if (!accept.includes('text/event-stream')) {
      return json(res, 400, { error: { code: -32600, message: 'GET /mcp needs Accept: text/event-stream' } });
    }
    const sessionId = req.get('Mcp-Session-Id');
    const session = sessionId ? sessions.get(sessionId) : null;
    if (!session) return res.status(202).end();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': rigby2d gateway stream open\n\n');
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 25_000);
    session.sse = res;
    req.on('close', () => {
      clearInterval(keepAlive);
      if (session.sse === res) session.sse = null;
    });
  }

  async function del(req, res) {
    const sessionId = req.get('Mcp-Session-Id');
    if (sessionId) sessions.drop(sessionId);
    res.status(204).end();
  }
}
