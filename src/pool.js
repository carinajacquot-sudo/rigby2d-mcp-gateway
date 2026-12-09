// SPDX-License-Identifier: MIT
// One long-lived Rigby2D MCP server process per project folder.
//
// The official server (vendor/rigby2d/src/mcp/server.js) speaks newline-delimited JSON-RPC on
// stdio and takes its allowed folders as arguments, so every project folder gets its own child
// process rooted at that folder: the tools cannot reach outside it.
//
// The child is spawned from a copy of the official tree placed in DATA_DIR/cache (not in the
// project folder), so project uploads can never overwrite the server code.

import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { HEAVY_TOOLS, SPAWN_HEADROOM, memoryHeadroom, mb } from './memory.js';

const START_TIMEOUT_MS = 20_000;
const IDLE_MS = 15 * 60_000;

export class RigbyPool {
  constructor({ vendorDir, cacheDir, log = console.log, maxServers = Number(process.env.MAX_SERVERS ?? 2) }) {
    this.maxServers = Math.max(1, maxServers);
    this.vendorDir = vendorDir;
    this.cacheDir = cacheDir;
    this.log = log;
    this.servers = new Map(); // folder -> entry
    this.runtimeDir = path.join(cacheDir, 'runtime');
    this.ready = this.#installRuntime();
  }

  /** Copies the vendored Rigby2D tree once into DATA_DIR/cache/runtime. */
  async #installRuntime() {
    const target = path.join(this.runtimeDir, 'src');
    const stamp = path.join(this.runtimeDir, 'version');
    const want = `${(await fs.promises.readFile(path.join(this.vendorDir, 'version'), 'utf8')).trim()}`;
    let have = '';
    try {
      have = (await fs.promises.readFile(stamp, 'utf8')).trim();
    } catch {
      /* not installed yet */
    }
    if (have !== want) {
      await fs.promises.rm(this.runtimeDir, { recursive: true, force: true });
      await fs.promises.mkdir(this.runtimeDir, { recursive: true });
      await fs.promises.cp(path.join(this.vendorDir, 'src'), target, { recursive: true });
      // the official server reads its version from ../package.json next to src/
      await fs.promises.copyFile(path.join(this.vendorDir, 'package.json'), path.join(this.runtimeDir, 'package.json'));
      // node_modules of the gateway (express, optional pyodide / ag-psd) for the child to resolve
      const gatewayModules = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'node_modules');
      const runtimeModules = path.join(this.runtimeDir, 'node_modules');
      try {
        await fs.promises.rm(runtimeModules, { recursive: true, force: true });
        await fs.promises.symlink(gatewayModules, runtimeModules, 'dir');
      } catch (e) {
        this.log(`[rigby] cannot link node_modules: ${e.message}`);
      }
      await fs.promises.writeFile(stamp, want);
      this.log(`[rigby] runtime ${want} installed in ${this.runtimeDir}`);
    }
    return this.runtimeDir;
  }

  serverFile() {
    return path.join(this.runtimeDir, 'src', 'mcp', 'server.js');
  }

  async #spawn(folder) {
    const runtime = await this.ready;
    const child = fork(this.serverFile(), [folder], {
      cwd: runtime,
      // Optional dependencies (pyodide, ag-psd) installed at the gateway root are resolved by the
      // runtime copy through this symlink-carrying NODE_PATH.
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        NODE_PATH: path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'node_modules'),
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      // Cap the child's JS heap so an oversized render fails inside the child instead of the OS
      // killing the whole container (Render free: 512 MB, where a full-res sheet of a 2.3 MB
      // character wanted ~1.2 GB). The gateway reports the failure and respawns on the next call.
      execArgv: [`--max-old-space-size=${Number(process.env.NODE_MAX_OLD_SPACE_MB ?? 384)}`],
    });
    const entry = { child, folder, stdout: '', seq: 0, pending: new Map(), busy: Promise.resolve(), lastUsed: Date.now(), queue: [] };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      entry.stdout += chunk;
      let nl;
      while ((nl = entry.stdout.indexOf('\n')) >= 0) {
        const line = entry.stdout.slice(0, nl).trim();
        entry.stdout = entry.stdout.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          this.log(`[rigby] unparsable output: ${line.slice(0, 200)}`);
          continue;
        }
        const waiter = entry.pending.get(msg.id);
        if (waiter) {
          entry.pending.delete(msg.id);
          waiter(msg);
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) this.log(`[rigby:${path.basename(folder)}] ${line.trim()}`);
      }
    });
    child.on('exit', (code, signal) => {
      this.log(`[rigby:${path.basename(folder)}] exited code=${code} signal=${signal}`);
      const how = signal ?? `code ${code}`;
      for (const [, waiter] of entry.pending) {
        waiter({
          error: {
            code: -32603,
            message: `Rigby2D stopped while running that call (${how}). A heavy render probably ran out of memory: retry with fewer animations, a lower fps or scale, and a smaller max_width. The next call restarts the project automatically.`,
          },
        });
      }
      entry.pending.clear();
      this.servers.delete(folder);
    });
    this.servers.set(folder, entry);
    // initialize so the process is warm and reports its protocol version
    const init = await this.#write(entry, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rigby2d-gateway', version: '1.0.0' } } }, START_TIMEOUT_MS);
    if (init?.error) throw new Error(`Rigby2D did not start: ${JSON.stringify(init.error)}`);
    entry.info = init?.result;
    return entry;
  }

  #write(entry, message, timeoutMs = 120_000) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        entry.pending.delete(message.id);
        resolve({ error: { code: -32603, message: `Rigby2D timed out after ${Math.round(timeoutMs / 1000)}s` } });
      }, timeoutMs);
      entry.pending.set(message.id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      entry.child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  async #entry(folder) {
    let entry = this.servers.get(folder);
    if (entry && entry.child.exitCode === null) return entry;
    if (entry) this.servers.delete(folder);
    if (this.servers.size === 0 && memoryHeadroom() < SPAWN_HEADROOM) {
      throw new Error(`not enough memory to start Rigby2D (${mb(memoryHeadroom())} free, ${mb(SPAWN_HEADROOM)} needed): retry in a moment`);
    }
    // Render free has 512 MB: keep at most MAX_SERVERS Rigby2D processes, dropping the idlest.
    if (this.servers.size >= this.maxServers) {
      const [oldestFolder, oldest] = [...this.servers.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0] ?? [];
      if (oldest) {
        this.log(`[rigby] at MAX_SERVERS=${this.maxServers}: stopping ${oldestFolder}`);
        try {
          oldest.child.kill('SIGKILL');
        } catch {
          /* gone */
        }
        this.servers.delete(oldestFolder);
      }
    }
    return this.#spawn(folder);
  }

  /** JSON-RPC request/response against the child rooted at `folder`. Requests are serialised;
   * notifications are written straight through. */
  /** True when the call is a tool the gateway serialises and guards for memory. */
  static isHeavy(message) {
    return message.method === 'tools/call' && HEAVY_TOOLS.has(message.params?.name);
  }

  async request(folder, message) {
    const entry = await this.#entry(folder);
    entry.lastUsed = Date.now();
    const id = message.id ?? ++entry.seq;
    const seq = message.id ?? id;
    return entry.busy = entry.busy.then(async () => {
      const response = await this.#write(entry, { ...message, id: seq }, timeoutFor(message));
      entry.lastUsed = Date.now();
      if (message.id === undefined) return null;
      return { ...response, id: message.id };
    });
  }

  /** Notification (no id): forwarded without waiting. */
  notify(folder, message) {
    const entry = this.servers.get(folder);
    if (!entry) return;
    try {
      entry.child.stdin.write(`${JSON.stringify({ ...message, id: undefined })}\n`);
    } catch {
      /* the process went away; the next request respawns it */
    }
  }

  info(folder) {
    return this.servers.get(folder)?.info ?? null;
  }

  /** Kills servers whose folder vanished or that sat idle. */
  sweep(validFolders, now = Date.now()) {
    for (const [folder, entry] of this.servers) {
      const gone = !validFolders.has(folder);
      const idle = now - entry.lastUsed > IDLE_MS;
      if (gone || idle || entry.child.exitCode !== null) {
        this.log(`[rigby] stopping ${folder} (${gone ? 'folder removed' : idle ? 'idle' : 'dead'})`);
        try {
          entry.child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        this.servers.delete(folder);
      }
    }
  }

  stopAll() {
    for (const [, entry] of this.servers) {
      try {
        entry.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
    this.servers.clear();
  }
}

function timeoutFor(message) {
  if (message.method === 'tools/call') {
    const name = message.params?.name;
    // sprite sheets, autorig and script runs are the slow ones
    if (name === 'export_sprite_sheet' || name === 'export_defold_model' || name === 'autorig') return 240_000;
    if (name === 'run_script') return 120_000;
    return 90_000;
  }
  return 30_000;
}
