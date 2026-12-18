// Serialize cooperating CLI, MCP and hook writers on the same local filesystem.
// Never steal a live lock based on its age. A crashed owner requires inspection.
import fs from 'node:fs';
import path from 'node:path';
import { VAULT } from './memory-lib.mjs';

export function withVaultLock(fn) {
  const dir = path.join(VAULT, '.state');
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'anchordex.lock');
  const until = Date.now() + 10000;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() >= until) throw new Error(`Vault busy. Check owner PID in ${lock} before retrying.`);
      Atomics.wait(signal, 0, 0, 20);
    }
  }
  try {
    return fn(); // Synchronous critical section only.
  } finally {
    fs.unlinkSync(lock);
  }
}
