// SPDX-License-Identifier: MIT
// Token store: one bearer token per caller, persisted so it survives restarts.
// Render's free plan has an ephemeral disk, so tokens live in DATA_DIR (/var/data if a disk is
// mounted, else the service folder) and are re-seeded from AUTH_TOKENS on boot.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class TokenStore {
  constructor({ dataDir, seedTokens = [], ttlMs = 0 }) {
    this.file = path.join(dataDir, 'tokens.json');
    this.ttlMs = ttlMs;
    this.tokens = new Map(); // sha256(token) -> { label, createdAt, lastUsed }
    this.#load();
    for (const entry of seedTokens) {
      const [label, token] = parseSeed(entry);
      if (token) this.#add(label, token);
    }
    this.#save();
  }

  #load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [hash, rec] of Object.entries(raw.tokens ?? {})) this.tokens.set(hash, rec);
    } catch {
      /* first boot: no store yet */
    }
  }

  #save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ tokens: Object.fromEntries(this.tokens) }, null, 2), { mode: 0o600 });
    } catch (e) {
      console.error(`[tokens] cannot persist: ${e.message}`);
    }
  }

  #add(label, token) {
    const hash = sha256(token);
    this.tokens.set(hash, { label, createdAt: new Date().toISOString(), lastUsed: null });
    return { label, token };
  }

  /** Creates a fresh token (shown once) and stores only its hash. */
  create(label = 'agent') {
    const token = `rgby_${crypto.randomBytes(24).toString('base64url')}`;
    this.#add(label, token);
    this.#save();
    return { label, token };
  }

  /** True when `token` is a known token; records last use. `notBefore` rejects tokens issued
   * after a restart when revocation by rotation is wanted. */
  verify(token, notBeforeMs = 0) {
    if (typeof token !== 'string' || token.length < 16) return false;
    const rec = this.tokens.get(sha256(token));
    if (!rec) return false;
    if (this.ttlMs > 0) {
      const created = Date.parse(rec.createdAt);
      if (Number.isFinite(created) && Date.now() - created > this.ttlMs) return false;
    }
    if (notBeforeMs > 0) {
      const created = Date.parse(rec.createdAt);
      if (Number.isFinite(created) && created < notBeforeMs) return false;
    }
    rec.lastUsed = new Date().toISOString();
    this.#save();
    return true;
  }

  list() {
    return [...this.tokens.entries()].map(([hash, rec]) => ({
      fingerprint: hash.slice(0, 12),
      label: rec.label,
      createdAt: rec.createdAt,
      lastUsed: rec.lastUsed,
    }));
  }

  revoke(fingerprint) {
    for (const hash of this.tokens.keys()) {
      if (hash.startsWith(fingerprint)) {
        this.tokens.delete(hash);
        this.#save();
        return true;
      }
    }
    return false;
  }
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** AUTH_TOKENS accepts "label:token" entries separated by commas or newlines. */
function parseSeed(entry) {
  const text = String(entry).trim();
  if (!text) return [null, null];
  const at = text.indexOf(':');
  const label = at > 0 ? text.slice(0, at) : 'seed';
  const token = at > 0 ? text.slice(at + 1) : text;
  return [label, token.trim()];
}
