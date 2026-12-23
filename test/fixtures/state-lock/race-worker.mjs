/*
 * One of the two workers of race-main.mjs. fs hooks force the order in which
 * the two pass the stale lock and the stale break lock: both see the stale
 * break lock, P goes first, Q acts on what it saw before. Each step waits at
 * most 3 seconds, so a lock that behaves differently cannot hang the test.
 * Inside the lock the worker counts how many hold it at once (flags[2]).
 */
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const fs = require('fs');
const { role, file, sab } = workerData;
const f = new Int32Array(sab);
const lock = `${file}.lock`;
const brk = `${file}.lock.break`;
const waitStep = (n) => {
  const end = Date.now() + 3000;
  while (Atomics.load(f, 0) < n && Date.now() < end) {
    Atomics.wait(f, 0, Atomics.load(f, 0), 50);
  }
};
const step = (n) => {
  Atomics.store(f, 0, n);
  Atomics.notify(f, 0);
};
const origLstat = fs.lstatSync;
const origRm = fs.rmSync;
const origOpen = fs.openSync;
let lockLstats = 0;
let brkLstats = 0;
let brkRms = 0;
let lockRms = 0;
fs.lstatSync = function (p, ...a) {
  if (p === lock && role === 'P' && lockLstats === 1) {
    lockLstats++;
    waitStep(4);
    return origLstat.call(this, p, ...a);
  }
  const r = origLstat.call(this, p, ...a);
  if (p === lock) {
    lockLstats++;
    if (role === 'Q' && lockLstats === 2) step(4);
  }
  if (p === brk) {
    brkLstats++;
    if (brkLstats === 1) {
      if (role === 'P') step(1);
      else {
        waitStep(1);
        step(2);
      }
    }
  }
  return r;
};
fs.rmSync = function (p, ...a) {
  if (p === brk) {
    brkRms++;
    if (brkRms === 1 && role === 'P') waitStep(2);
    if (brkRms === 1 && role === 'Q') waitStep(3);
  }
  if (p === lock) {
    lockRms++;
    if (role === 'Q' && lockRms === 1) waitStep(5);
  }
  return origRm.call(this, p, ...a);
};
fs.openSync = function (p, ...a) {
  const r = origOpen.call(this, p, ...a);
  if (p === brk && role === 'P') step(Math.max(3, Atomics.load(f, 0)));
  return r;
};
syncBuiltinESMExports();

const { withStateLock } = await import(process.env.STATE_MODULE);
let msg;
try {
  withStateLock(file, () => {
    const n = Atomics.add(f, 1, 1) + 1;
    if (n > Atomics.load(f, 2)) Atomics.store(f, 2, n);
    if (role === 'P') {
      step(5);
      const end = Date.now() + 300;
      while (Date.now() < end) Atomics.wait(f, 3, 0, 10);
    }
    Atomics.sub(f, 1, 1);
  });
  msg = `${role} held the lock`;
} catch (e) {
  msg = `${role} ${e.message}`;
}
parentPort.postMessage(msg);
