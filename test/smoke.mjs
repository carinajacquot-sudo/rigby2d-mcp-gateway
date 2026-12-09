#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// End-to-end check of a running gateway (local or deployed).
//   node test/smoke.mjs https://rigby2d-mcp-gateway.onrender.com <token> [project] [fixture.rigby]
// Exits 0 only when every step passes.

import fs from 'node:fs';
import path from 'node:path';

const base = (process.argv[2] ?? 'http://127.0.0.1:8099').replace(/\/$/, '');
const token = process.argv[3] ?? process.env.TOKEN ?? '';
const project = process.argv[4] ?? `smoke-${Date.now().toString(36)}`;
const fixture = process.argv[5] ?? '';

const results = [];
const ok = (name, detail = '') => {
  results.push({ name, pass: true, detail });
  console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
};
const bad = (name, detail = '') => {
  results.push({ name, pass: false, detail });
  console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
};
const headers = (extra = {}) => ({ Authorization: `Bearer ${token}`, ...extra });

async function mcp(session, message) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: headers({
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(session ? { 'Mcp-Session-Id': session } : { 'Mcp-Param': `project=${project}` }),
    }),
    body: JSON.stringify(message),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { res, body };
}

console.log(`\nRigby2D MCP gateway smoke test — ${base} (project: ${project})\n`);

// 1 health
try {
  const res = await fetch(`${base}/health`);
  const body = await res.json();
  res.ok ? ok('GET /health', `${body.status} · Rigby2D ${body.rigby2d_version} · ${body.running_servers} servers`) : bad('GET /health', res.status);
} catch (e) {
  bad('GET /health', e.message);
}

// 2 auth
{
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  res.status === 401 ? ok('auth: request without token is refused', '401') : bad('auth', `status ${res.status}`);
}

// 3 initialize
let session = null;
{
  const { res, body } = await mcp(null, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } },
  });
  session = res.headers.get('Mcp-Session-Id');
  const good = res.ok && body?.result?.serverInfo?.name === 'rigby2d' && session;
  good ? ok('initialize', `${body.result.protocolVersion} · session ${session.slice(0, 8)}…`) : bad('initialize', JSON.stringify(body).slice(0, 200));
}

if (!session) {
  console.log('\nNo session: stopping here.\n');
  process.exit(1);
}

// 4 tools/list
let tools = [];
{
  const { body } = await mcp(session, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  tools = body?.result?.tools ?? [];
  tools.length >= 61 ? ok('tools/list', `${tools.length} tools`) : bad('tools/list', `${tools.length} tools`);
}

// 5 notification is accepted with 202
{
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json', 'Mcp-Session-Id': session }),
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  res.status === 202 ? ok('notifications/initialized', '202') : bad('notifications/initialized', res.status);
}

// 6 bad session -> 404 so the client re-initialises
{
  const { res } = await mcp('00000000-0000-4000-8000-000000000000', { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  res.status === 404 ? ok('unknown session returns 404', 'client re-initialises') : bad('unknown session', res.status);
}

// 7 unknown method -> JSON-RPC error from the official server
{
  const { body } = await mcp(session, { jsonrpc: '2.0', id: 4, method: 'nope/nope', params: {} });
  body?.error?.code === -32601 ? ok('unknown method', `${body.error.code} ${body.error.message}`) : bad('unknown method', JSON.stringify(body).slice(0, 160));
}

// 8 upload a work file
if (fixture && fs.existsSync(fixture)) {
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(fixture)]), path.basename(fixture));
  const res = await fetch(`${base}/api/projects/${project}/workfile`, { method: 'POST', body: form, headers: headers() });
  const body = await res.json().catch(() => ({}));
  res.ok ? ok('upload .rigby', `${body.bones} bones · ${body.animations} animations · ${body.entries} entries`) : bad('upload .rigby', JSON.stringify(body).slice(0, 200));
  if (res.ok) {
    const { body: ins } = await mcp(session, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'inspect_project', arguments: { path: 'project.rigby' } },
    });
    const name = ins?.result?.structuredContent?.name ?? '';
    ins?.result?.isError === false ? ok('tools/call inspect_project', `name=${name}`) : bad('tools/call inspect_project', JSON.stringify(ins).slice(0, 200));

    const { body: desc } = await mcp(session, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'describe_rig', arguments: { path: 'project.rigby' } },
    });
    desc?.result?.structuredContent?.bones?.length ? ok('tools/call describe_rig', `${desc.result.structuredContent.bones.length} bones`) : bad('describe_rig');

    const { body: val } = await mcp(session, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'validate_project', arguments: { path: 'project.rigby' } },
    });
    val?.result?.structuredContent?.valid ? ok('tools/call validate_project', 'valid') : bad('validate_project', JSON.stringify(val).slice(0, 200));
  }
}

// 9 write tool: add a bone, then read it back
{
  const { body: add } = await mcp(session, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'add_bone', arguments: { path: 'project.rigby', name: 'smoke_bone', parent: 'root', length: 30 } },
  });
  if (add?.result?.isError === false) {
    ok('tools/call add_bone', 'written');
    const { body: desc } = await mcp(session, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'describe_rig', arguments: { path: 'project.rigby' } },
    });
    const found = (desc?.result?.structuredContent?.bones ?? []).some((b) => b.name === 'smoke_bone');
    found ? ok('write is visible on the next call', 'same project folder') : bad('write not visible');
  } else {
    // empty project: create one through the tool instead
    const { body: created } = await mcp(session, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'add_animation', arguments: { path: 'project.rigby', name: 'smoke_anim', duration: 1 } },
    });
    created?.result?.isError === false ? ok('tools/call add_animation (empty project)', 'written') : bad('write tool', JSON.stringify(add).slice(0, 200));
  }
}

// 10 archive pull
{
  const res = await fetch(`${base}/api/projects/${project}/archive?key=${encodeURIComponent(token)}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const zipOk = buffer.length > 100 && buffer.subarray(0, 2).toString() === 'PK';
  zipOk ? ok('GET /archive (.rigby download)', `${(buffer.length / 1024).toFixed(0)} KB`) : bad('archive', `${res.status} ${buffer.length} bytes`);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? ` — ${failed.length} FAILED` : ''}\n`);
process.exit(failed.length ? 1 : 0);
