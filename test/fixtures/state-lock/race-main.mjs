/*
 * Two workers P and Q race on a stale lock plus a stale break lock, the order
 * is forced by fs hooks in race-worker.mjs. Prints the messages of both and
 * the most workers that held the lock at once.
 */
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
const [base, worker] = process.argv.slice(2);
const dir = fs.mkdtempSync(path.join(base, 'break-'));
fs.chmodSync(dir, 0o700);
const file = path.join(dir, 'state.json');
const old = new Date(Date.now() - 60_000);
fs.writeFileSync(file + '.lock', 'dead\n', { mode: 0o600 });
fs.utimesSync(file + '.lock', old, old);
fs.writeFileSync(file + '.lock.break', 'dead\n', { mode: 0o600 });
fs.utimesSync(file + '.lock.break', old, old);
const sab = new SharedArrayBuffer(16);
const flags = new Int32Array(sab);
const mk = (role) => new Worker(worker, { workerData: { role, file, sab } });
const res = [];
for (const w of [mk('P'), mk('Q')]) {
  w.on('message', (m) => {
    res.push(m);
    if (res.length === 2) {
      process.stdout.write(`${JSON.stringify({ res, max: flags[2] })}\n`);
      process.exit(0);
    }
  });
  w.on('error', (e) => {
    process.stderr.write(`${String(e)}\n`);
    process.exit(1);
  });
}
