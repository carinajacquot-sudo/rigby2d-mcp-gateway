#!/usr/bin/env node
// Deploys this repo to Render Free through the Render API — idempotent.
//   RENDER_API_KEY=rnd_... node scripts/deploy-render.mjs [--name rigby2d-mcp-gateway] [--region frankfurt]
// It creates (or updates) the web service, sets AUTH_TOKENS + PUBLIC_BASE_URL, waits for the deploy
// and runs test/smoke.mjs against the live URL. Prints the token when it had to mint one.
//
// Render API docs: https://api-docs.render.com/reference/create-service
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const API = 'https://api.render.com/v1';
const key = process.env.RENDER_API_KEY;
if (!key) {
  console.error('RENDER_API_KEY is missing. Create one at https://dashboard.render.com/u/settings#api-keys');
  process.exit(2);
}
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const name = arg('name', 'rigby2d-mcp-gateway');
const region = arg('region', 'frankfurt');
const repo = arg('repo', 'https://github.com/carinajacquot-sudo/rigby2d-mcp-gateway');
const branch = arg('branch', 'main');
const here = path.dirname(new URL(import.meta.url).pathname);
const envFile = path.join(here, '..', '.render-token');

const api = async (method, endpoint, body) => {
  const res = await fetch(`${API}${endpoint}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  if (!res.ok) throw new Error(`${method} ${endpoint} -> ${res.status}: ${typeof json === 'string' ? json : JSON.stringify(json).slice(0, 400)}`);
  return json;
};

// 1 owner
const owners = await api('GET', '/owners?limit=20');
const owner = Array.isArray(owners) ? owners[0]?.owner ?? owners[0] : null;
if (!owner?.id) throw new Error('no Render workspace found for this API key');
console.log(`workspace: ${owner.name} (${owner.id})`);

// 2 token: reuse the one in .render-token, else mint
let token = process.env.GATEWAY_TOKEN ?? '';
if (!token && fs.existsSync(envFile)) token = fs.readFileSync(envFile, 'utf8').trim();
const fresh = !token;
if (fresh) {
  token = `rgby_${crypto.randomBytes(24).toString('base64url')}`;
  fs.writeFileSync(envFile, `${token}\n`, { mode: 0o600 });
}

// 3 service (idempotent: look it up first)
const existing = (await api('GET', `/services?name=${encodeURIComponent(name)}&limit=20`)) ?? [];
const found = (Array.isArray(existing) ? existing : []).map((e) => e.service ?? e).find((s) => s?.name === name);
const envVars = [
  { key: 'AUTH_TOKENS', value: `agent:${token}` },
  { key: 'NODE_VERSION', value: '20.20.2' },
  { key: 'MAX_UPLOAD_MB', value: '80' },
  { key: 'MAX_SERVERS', value: '2' },
  { key: 'TOKEN_TTL_DAYS', value: '0' },
];
const serviceDetails = {
  env: 'node',
  plan: 'free',
  region,
  healthCheckPath: '/health',
  envSpecificDetails: { buildCommand: 'npm ci --omit=dev', startCommand: 'node src/index.js' },
};

let service = found;
if (service) {
  console.log(`service exists: ${service.id} (${service.serviceDetails?.url ?? 'url pending'})`);
  await api('PUT', `/services/${service.id}`, { serviceDetails, ...(found.autoDeploy ? {} : {}) });
  // refresh env vars (keep the ones we manage)
  const current = (await api('GET', `/services/${service.id}/env-vars?limit=50`)) ?? [];
  for (const e of current.map((x) => x.envVar ?? x)) {
    if (envVars.some((v) => v.key === e.key)) await api('DELETE', `/services/${service.id}/env-vars/${e.key}`).catch(() => {});
  }
  const url = service.serviceDetails?.url ?? `https://${name}.onrender.com`;
  envVars.push({ key: 'PUBLIC_BASE_URL', value: url });
  for (const v of envVars) await api('PUT', `/services/${service.id}/env-vars/${v.key}`, { value: v.value });
} else {
  envVars.push({ key: 'PUBLIC_BASE_URL', value: `https://${name}.onrender.com` });
  service = await api('POST', '/services', {
    type: 'web_service',
    name,
    ownerId: owner.id,
    repo,
    branch,
    autoDeploy: 'yes',
    envVars,
    serviceDetails,
  });
  console.log(`service created: ${service.id}`);
}

const url = (service.serviceDetails?.url ?? `https://${name}.onrender.com`).replace(/\/$/, '');
if (fresh) {
  await api('PUT', `/services/${service.id}/env-vars/PUBLIC_BASE_URL`, { value: url }).catch(() => {});
}

// 4 deploy
const deploy = await api('POST', `/services/${service.id}/deploys`, { clearCache: 'do_not_clear' });
const deployId = deploy.id ?? deploy.deploy?.id;
console.log(`deploy ${deployId} started; waiting for live…`);
const started = Date.now();
let status = 'created';
while (Date.now() - started < 15 * 60_000) {
  await new Promise((r) => setTimeout(r, 10_000));
  const d = await api('GET', `/services/${service.id}/deploys/${deployId}`);
  status = d.status ?? d.deploy?.status;
  process.stdout.write(`\r  ${status} ${Math.round((Date.now() - started) / 1000)}s   `);
  if (status === 'live') break;
  if (status === 'build_failed' || status === 'canceled' || status === 'deactivated') {
    console.error(`\ndeploy ended as ${status}`);
    process.exit(1);
  }
}
console.log(`\nservice URL: ${url}`);

// 5 health + smoke
await new Promise((r) => setTimeout(r, 5000));
try {
  const health = await (await fetch(`${url}/health`)).json();
  console.log(`health: ${health.status} · Rigby2D ${health.rigby2d_version}`);
} catch (e) {
  console.error(`health check failed: ${e.message}`);
}
execFileSync(process.execPath, [path.join(here, '..', 'test', 'smoke.mjs'), url, token, 'smoke', path.join(here, '..', 'test', 'fixture-nila.rigby')], { stdio: 'inherit' });

console.log(`\nMCP endpoint : ${url}/mcp`);
console.log(`Token        : ${token}${fresh ? '  (new — stored in .render-token, git-ignored)' : ''}`);
console.log(`Claude Code  : claude mcp add --transport http rigby2d ${url}/mcp --header "Authorization: Bearer ${token}" --header "Mcp-Param: project=hero"`);
