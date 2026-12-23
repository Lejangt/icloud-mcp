import { parentPort } from 'node:worker_threads';
import { ICloudError } from './errors.js';
import { UnreadableObjectError } from './ical.js';
import { ICAL_TASKS } from './ical-tasks.js';

/*
 * Worker thread entry for ical-runner.ts. Runs one task at a time and
 * answers with the result or a description of the error. Library errors
 * are not passed on as text, their messages may quote the object.
 */

export interface TaskRequest {
  id: number;
  name: string;
  args: unknown[];
}

export type TaskError =
  | { kind: 'unreadable'; reason: UnreadableObjectError['reason']; message: string }
  | { kind: 'icloud'; message: string; code: ICloudError['code']; service: ICloudError['service'] }
  | { kind: 'other' };

export type TaskReply =
  { id: number; ok: true; value: unknown } | { id: number; ok: false; error: TaskError };

function describe(err: unknown): TaskError {
  if (err instanceof UnreadableObjectError) {
    return { kind: 'unreadable', reason: err.reason, message: err.message };
  }
  if (err instanceof ICloudError) {
    return { kind: 'icloud', message: err.message, code: err.code, service: err.service };
  }
  return { kind: 'other' };
}

const port = parentPort;
if (port) {
  port.on('message', (msg: TaskRequest) => {
    let reply: TaskReply;
    try {
      if (!Object.hasOwn(ICAL_TASKS, msg.name)) throw new Error('unknown task');
      const fn = ICAL_TASKS[msg.name as keyof typeof ICAL_TASKS] as (...a: unknown[]) => unknown;
      reply = { id: msg.id, ok: true, value: fn(...msg.args) };
    } catch (err) {
      reply = { id: msg.id, ok: false, error: describe(err) };
    }
    port.postMessage(reply);
  });
  port.postMessage({ ready: true });
}
