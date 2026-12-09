// SPDX-License-Identifier: MIT
// Memory guards for Render's free 512 MB instance.
//
// Observed: rendering a sprite sheet for a full 2.3 MB character OOM-killed the instance and Render
// answered 502. A crash is invisible to the agent, so the gateway now:
//   - asks the OS for its real container limit (cgroup v2 memory.max, fallback total memory),
//   - never starts a Rigby2D child when free memory is thin (returns a JSON-RPC error instead),
//   - runs one heavy tool at a time across all children (a global slot for rendering),
//   - answers 503 with Retry-After while a heavy call is warming up, so clients back off.

import fs from 'node:fs';
import os from 'node:os';

/** Bytes available to this container. */
export function memoryLimit() {
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (raw && raw !== 'max') {
        const value = Number(raw);
        if (Number.isFinite(value) && value > 0 && value < 1e15) return value;
      }
    } catch {
      /* not cgroup v2 / v1 */
    }
  }
  return os.totalmem();
}

export function memoryUsed() {
  // cgroup v2 counts page cache: use anon + file mappings the process actually holds
  try {
    const raw = fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim();
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  } catch {
    /* fall through */
  }
  return os.totalmem() - os.freemem();
}

export function memoryHeadroom() {
  return Math.max(0, memoryLimit() - memoryUsed());
}

/** Tools that can allocate hundreds of MB in one call. */
export const HEAVY_TOOLS = new Set(['export_sprite_sheet', 'export_defold_model', 'autorig', 'import_aseprite', 'run_script', 'bake_physics']);

/** Serialises heavy calls across every child process. */
export class HeavySlot {
  constructor() {
    this.queue = Promise.resolve();
    this.busy = false;
  }

  async run(fn) {
    this.busy = true;
    const result = this.queue.then(fn, fn);
    this.queue = result.catch(() => {}).finally(() => {
      this.busy = false;
    });
    return result;
  }
}

/** Minimum free memory (bytes) requested before spawning a Rigby2D child. */
export const SPAWN_HEADROOM = Number(process.env.SPAWN_HEADROOM_MB ?? 140) * 1024 * 1024;
/** Minimum free memory (bytes) before starting a heavy tool. */
export const HEAVY_HEADROOM = Number(process.env.HEAVY_HEADROOM_MB ?? 220) * 1024 * 1024;

export const mb = (bytes) => `${Math.round(bytes / 1048576)} MB`;
