#!/usr/bin/env node
// Refreshes vendor/rigby2d/src from the upstream Rigby2D release (needs network access).
//   node scripts/vendor.mjs main
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ref = process.argv[2] ?? 'main';
const here = path.dirname(new URL(import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rigby-'));
const tar = path.join(tmp, 'rigby2d.tar.gz');
const url = `https://codeload.github.com/jaisurya-dev-art/rigby2d/tar.gz/refs/${ref.includes('/') ? '' : 'heads/'}${ref}`;
console.log(`downloading ${url}`);
execFileSync('curl', ['-sL', '-o', tar, url]);
execFileSync('tar', ['-xzf', tar, '-C', tmp]);
const src = path.join(tmp, fs.readdirSync(tmp).find((n) => n.startsWith('rigby2d-')));
const vendor = path.join(here, '..', 'vendor', 'rigby2d');
for (const dir of ['src/core', 'src/editor', 'src/mcp']) {
  fs.rmSync(path.join(vendor, dir), { recursive: true, force: true });
  fs.cpSync(path.join(src, dir), path.join(vendor, dir), { recursive: true });
}
const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
fs.copyFileSync(path.join(src, 'package.json'), path.join(vendor, 'package.json'));
for (const lic of ['LICENSE-MIT', 'LICENSE-APACHE']) fs.copyFileSync(path.join(src, lic), path.join(vendor, lic));
fs.writeFileSync(path.join(vendor, 'version'), `${pkg.version}\n`);
console.log(`vendored Rigby2D ${pkg.version}`);
