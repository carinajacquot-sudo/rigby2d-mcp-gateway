// SPDX-License-Identifier: MIT
// Project store: the folders the agent may touch, one sub-folder per project.
//
// Layout (PROJECTS_DIR, /var/data/projects on Render with a disk):
//   <slug>/            the files the official Rigby2D tools read and write (.rigby, images, .json/.skel)
//   .state/<slug>/     ingest folders for browser uploads and baselines for pull
//
// Every write goes through here so `..`, absolute paths and symlinks stay inside the store.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RESERVED = new Set(['.state', '.trash']);
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export class Store {
  constructor(root) {
    this.root = path.resolve(root);
    fs.mkdirSync(this.root, { recursive: true });
    fs.mkdirSync(this.stateDir(), { recursive: true });
  }

  stateDir() {
    return path.join(this.root, '.state');
  }

  projectDir(slug) {
    if (!SLUG_RE.test(slug) || RESERVED.has(slug)) throw new HttpError(400, `invalid project name '${slug}'`);
    return path.join(this.root, slug);
  }

  /** Parses "hero.rigby" or "/hero.rigby" or "hero.rigby:images/x.png" into safe parts. */
  static splitRef(ref) {
    const clean = String(ref ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || clean.includes('\0')) throw new HttpError(400, 'empty path');
    const parts = clean.split('/').filter((p) => p !== '' && p !== '.');
    if (parts.some((p) => p === '..' || RESERVED.has(p))) throw new HttpError(400, `path '${ref}' is not allowed`);
    return parts;
  }

  list() {
    const out = [];
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || RESERVED.has(entry.name) || !SLUG_RE.test(entry.name)) continue;
      const dir = path.join(this.root, entry.name);
      const files = listFiles(dir, entry.name);
      out.push({
        project: entry.name,
        files,
        bytes: files.reduce((sum, f) => sum + f.size, 0),
        updated: fs.statSync(dir).mtime.toISOString(),
      });
    }
    return out.sort((a, b) => a.project.localeCompare(b.project));
  }

  ensureProject(slug) {
    const dir = this.projectDir(slug);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  deleteProject(slug) {
    const dir = this.projectDir(slug);
    if (!fs.existsSync(dir)) throw new HttpError(404, `no project '${slug}'`);
    const trash = path.join(this.root, '.trash', `${slug}-${Date.now()}`);
    fs.mkdirSync(path.dirname(trash), { recursive: true });
    fs.renameSync(dir, trash);
    fs.rmSync(trash, { recursive: true, force: true });
    fs.rmSync(path.join(this.stateDir(), slug), { recursive: true, force: true });
  }

  /** File inside a project (created if missing parent traversal is fine). */
  file(slug, ref) {
    const dir = this.projectDir(slug);
    const parts = Store.splitRef(ref);
    const target = path.join(dir, ...parts);
    const rel = path.relative(dir, target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new HttpError(400, 'path escapes the project');
    return target;
  }

  stat(slug, ref) {
    const target = this.file(slug, ref);
    if (!fs.existsSync(target)) throw new HttpError(404, `no such file: ${ref}`);
    const st = fs.statSync(target);
    if (!st.isFile()) throw new HttpError(400, `${ref} is not a file`);
    return { target, st };
  }

  write(slug, ref, buffer) {
    const target = this.file(slug, ref);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buffer);
    return { path: ref, size: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex') };
  }

  remove(slug, ref) {
    const target = this.file(slug, ref);
    if (!fs.existsSync(target)) throw new HttpError(404, `no such file: ${ref}`);
    fs.rmSync(target, { recursive: true, force: true });
  }

  /** Ingestion folder used by zip uploads and pull baselines. */
  stateFolder(slug, kind) {
    const dir = path.join(this.stateDir(), `${slug}-${kind}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Copies the project into a temp folder and returns the zip buffer (pull from the editor). */
  async zipProject(slug, makeZip) {
    const dir = this.projectDir(slug);
    if (!fs.existsSync(dir)) throw new HttpError(404, `no project '${slug}'`);
    const files = [];
    for (const file of walk(dir)) {
      files.push({ path: path.relative(dir, file).replace(/\\/g, '/'), bytes: new Uint8Array(fs.readFileSync(file)) });
    }
    return makeZip(files);
  }
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, rel));
    else if (entry.isFile()) {
      const st = fs.statSync(full);
      out.push({ path: rel, size: st.size, updated: st.mtime.toISOString() });
    }
  }
  return out;
}
