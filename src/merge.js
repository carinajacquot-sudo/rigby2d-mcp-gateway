// SPDX-License-Identifier: MIT
// Merging an incoming Rigby2D work file (.rigby, ZIP) into a project folder.
//
// Two modes, because the editor and the agent write the same files:
//   - replace: the incoming file wins (agent or user pushes a new state).
//   - images : keep the project's current project.json (bones, animations, edits the agent made)
//              and take only the images from the incoming file (the artist re-exported artwork).
// project.json is a JSON entry inside the ZIP; images sit under images/ (see src/editor/io.js).

import fs from 'node:fs';
import path from 'node:path';

import { unzip, zip } from '../vendor/rigby2d/src/editor/zip.js';

const MAX_ENTRIES = 5_000;
const MAX_BYTES = 120 * 1024 * 1024;

/** Reads an uploaded .rigby / .zip into { entries: Map<name, Uint8Array>, changed }. */
export function readWorkFile(buffer) {
  if (buffer.length > MAX_BYTES) throw new Error(`file is larger than ${MAX_BYTES / 1024 / 1024} MB`);
  const entries = unzip(new Uint8Array(buffer));
  if (!entries.has('project.json')) throw new Error('not a Rigby2D work file: project.json is missing');
  if (entries.size > MAX_ENTRIES) throw new Error('too many entries in the archive');
  for (const name of entries.keys()) {
    if (name.startsWith('/') || name.split('/').some((p) => p === '..' || p === '.state')) throw new Error(`unsafe entry '${name}'`);
  }
  return entries;
}

/**
 * Writes an incoming work file into `projectDir`.
 * `mode`: 'replace' (default) or 'images'.
 * Returns a summary for the caller.
 */
export function mergeWorkFile(projectDir, entries, { mode = 'replace', target = 'project.rigby' } = {}) {
  if (mode === 'images') {
    const current = readCurrentEntries(projectDir, target);
    if (!current) throw new Error(`no ${target} in the project yet: upload with mode=replace first`);
    let replaced = 0;
    let added = 0;
    for (const [name, data] of entries) {
      if (!name.startsWith('images/') || !name.endsWith('.png')) continue;
      if (current.has(name)) replaced++;
      else added++;
      current.set(name, data);
    }
    const out = writeEntries(projectDir, current, target);
    return { mode, ...out, imagesReplaced: replaced, imagesAdded: added, projectKept: true };
  }
  const out = writeEntries(projectDir, entries, target);
  return { mode: 'replace', ...out, projectKept: false };
}

/** Rebuilds the .rigby from entries and writes it atomically. */
function writeEntries(projectDir, entries, target) {
  const files = [...entries.entries()].map(([name, bytes]) => ({ path: name, bytes }));
  const bytes = zip(files);
  const dest = path.join(projectDir, target);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.incoming`;
  fs.writeFileSync(tmp, Buffer.from(bytes));
  fs.renameSync(tmp, dest);
  const project = JSON.parse(new TextDecoder().decode(entries.get('project.json')));
  return {
    file: target,
    bytes: bytes.length,
    entries: files.length,
    name: project?.meta?.name ?? project?.name ?? null,
    animations: Array.isArray(project?.animations) ? project.animations.length : 0,
    bones: Array.isArray(project?.bones) ? project.bones.length : 0,
  };
}

function readCurrentEntries(projectDir, target) {
  const file = path.join(projectDir, target);
  if (!fs.existsSync(file)) {
    // a project may hold a differently named .rigby: take the first one
    const candidate = fs
      .readdirSync(projectDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.rigby'))
      .map((e) => e.name)[0];
    if (!candidate) return null;
    return unzip(new Uint8Array(fs.readFileSync(path.join(projectDir, candidate))));
  }
  return unzip(new Uint8Array(fs.readFileSync(file)));
}

/** Extracts a plain zip (images folder upload) into the project without touching project data. */
export function extractZip(projectDir, buffer, { only } = {}) {
  const entries = unzip(new Uint8Array(buffer));
  let written = 0;
  for (const [name, data] of entries) {
    if (name.endsWith('/')) continue;
    if (only && !only.some((prefix) => name.startsWith(prefix))) continue;
    if (name.split('/').some((p) => p === '..' || p === '.state')) continue;
    const dest = path.join(projectDir, name);
    const rel = path.relative(projectDir, dest);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(data));
    written++;
  }
  return { written };
}
