import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { ICloudError, markNotSent } from './errors.js';
import { UnreadableObjectError } from './ical.js';
import type { IcalTaskName, IcalTasks } from './ical-tasks.js';
import type { TaskError, TaskReply } from './ical-worker.js';

/*
 * Runs the calendar object work of one tool call (ical-tasks.ts) in a
 * worker thread with a hard time limit. ical.js is synchronous, and a
 * crafted object (a recurrence rule no date satisfies, a VTIMEZONE with a
 * secondly rule, thousands of time zones) can make a single call into it
 * run for minutes. In the main thread that would stop the event loop and
 * with it every client of the server. ical.ts refuses the cases it knows,
 * this is the net for everything else: a task over its limit ends the
 * worker with terminate(), the object counts as unreadable, and the next
 * task starts a fresh worker.
 *
 * One runner belongs to one tool call (src/tools/dav-common.ts), so one
 * worker serves all objects of the call and a slow object of one client
 * never waits in the queue of another. A budget bounds the total time of
 * a call, so a calendar full of slow objects cannot keep a worker busy for
 * long, and a smaller one bounds each budget group of a call
 * (startCalendar): every calendar of the account shared with nobody has its
 * own, all calendars other people can write share one, so objects that
 * others put there cannot use up the time of the account's own calendars. The worker gets an empty environment (no secrets), a memory limit,
 * and its stdout is drained, because in stdio mode stdout carries the MCP
 * protocol.
 *
 * Every worker has its own heap, so the number of workers in the process
 * is bounded too (maxWorkers): a call that finds them all in use waits for
 * one in turn and is refused with IcalBusyError after slotWaitMs, so many
 * calls at once cannot take the memory of the process.
 */

export interface IcalRunnerOptions {
  /** Longest time one task may take before the object counts as unreadable. */
  taskTimeoutMs?: number;
  /** Total task time of one runner, later tasks are refused as unreadable. */
  budgetMs?: number;
  /** Task time of one budget group (startCalendar), later tasks of it are refused as unreadable. */
  calendarBudgetMs?: number;
  /** An idle worker is ended after this time. */
  idleMs?: number;
  /** Longest time for a worker to start. */
  startTimeoutMs?: number;
  /** Longest wait for a free worker slot (maxWorkers), then the call is refused. */
  slotWaitMs?: number;
}

export interface IcalWorkerSettings extends IcalRunnerOptions {
  /** Most workers alive in the process at the same time. */
  maxWorkers?: number;
}

const settings: Required<IcalWorkerSettings> = {
  taskTimeoutMs: 3_000,
  budgetMs: 30_000,
  calendarBudgetMs: 10_000,
  idleMs: 1_000,
  startTimeoutMs: 20_000,
  slotWaitMs: 10_000,
  maxWorkers: 4,
};

/*
 * Heap of one worker. One task reads one object of at most MAX_OBJECT_CHARS
 * (1 MiB of text, ical.ts), and the results are bounded by the callers
 * (ExpandOptions), so a fraction of the default heap is enough. With
 * maxWorkers this bounds what calendar reads can take: 4 * (64 + 16) MiB.
 */
export const WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 64,
  maxYoungGenerationSizeMb: 16,
} as const;
let entryOverride: URL | undefined;

/**
 * Changes the limits of runners created afterwards, the process wide
 * maxWorkers and, for tests, the worker entry (a bundled build of
 * ical-worker.ts, so the tests do not start a TypeScript loader per worker).
 */
export function configureIcalWorker(options: IcalWorkerSettings & { entry?: URL }): void {
  const { entry, ...limits } = options;
  if (entry !== undefined) entryOverride = entry;
  for (const [key, value] of Object.entries(limits)) {
    if (typeof value === 'number' && value > 0) settings[key as keyof IcalWorkerSettings] = value;
  }
  grantSlots();
}

/** The current limits, for tests that change and restore them. */
export function icalWorkerLimits(): Required<IcalWorkerSettings> {
  return { ...settings };
}

/* ------------------------------------------------------------ worker slots */

/**
 * A call was refused because every worker slot stayed in use for
 * slotWaitMs. Raised before the worker read anything for the call, so
 * nothing was changed or sent because of it (markNotSent).
 */
export class IcalBusyError extends ICloudError {
  constructor(waitMs: number) {
    super(
      `Too many calendar reads run in this server at the same time, no worker became free within ${waitMs} ms. ` +
        'The call was stopped before it changed anything, try again in a moment.',
      { service: 'caldav', code: 'unavailable' },
    );
    markNotSent(this);
  }
}

interface Waiter {
  grant(): void;
  timer: NodeJS.Timeout;
}

/* Slots in use and the calls waiting for one, in order. A slot is held from start to exit of a worker. */
const pool: { active: number; waiting: Waiter[] } = { active: 0, waiting: [] };
/* Runners whose worker is idle, they give their slot up as soon as a call waits for one. */
const idleRunners = new Set<{ stop(): void }>();

function grantSlots(): void {
  while (pool.active < settings.maxWorkers && pool.waiting.length > 0) {
    const next = pool.waiting.shift()!;
    clearTimeout(next.timer);
    pool.active++;
    next.grant();
  }
}

function releaseSlot(): void {
  pool.active = Math.max(0, pool.active - 1);
  grantSlots();
}

interface SlotRequest {
  promise: Promise<void>;
  /** Gives up waiting. A slot granted already is not affected. */
  cancel(err: Error): void;
}

function acquireSlot(waitMs: number): SlotRequest {
  if (pool.active < settings.maxWorkers && pool.waiting.length === 0) {
    pool.active++;
    return { promise: Promise.resolve(), cancel: () => undefined };
  }
  let waiter: Waiter | undefined;
  let fail: (err: Error) => void = () => undefined;
  const promise = new Promise<void>((resolve, reject) => {
    fail = reject;
    waiter = {
      grant: resolve,
      timer: setTimeout(() => leave(new IcalBusyError(waitMs)), waitMs),
    };
    waiter.timer.unref();
    pool.waiting.push(waiter);
  });
  // An idle worker ends now instead of after idleMs, its exit hands the slot to the first waiter.
  const idle = idleRunners.values().next();
  if (!idle.done) idle.value.stop();
  const leave = (err: Error) => {
    const i = waiter ? pool.waiting.indexOf(waiter) : -1;
    if (i < 0) return;
    pool.waiting.splice(i, 1);
    clearTimeout(waiter!.timer);
    fail(err);
  };
  return { promise, cancel: leave };
}

/** Workers alive and calls waiting for one, for tests. */
export function icalWorkerUsage(): { active: number; waiting: number } {
  return { active: pool.active, waiting: pool.waiting.length };
}

function workerEntry(): { url: URL; execArgv: string[] } {
  if (entryOverride) return { url: entryOverride, execArgv: [] };
  // From source (npm run dev) the worker needs the TypeScript loader, the build ships JavaScript.
  const fromSource = import.meta.url.endsWith('.ts');
  return {
    url: new URL(`./ical-worker.${fromSource ? 'ts' : 'js'}`, import.meta.url),
    execArgv: fromSource ? ['--import', 'tsx'] : [],
  };
}

function errorFrom(error: TaskError): ICloudError {
  switch (error.kind) {
    case 'unreadable':
      return new UnreadableObjectError(error.reason, error.message);
    case 'icloud':
      return new ICloudError(error.message, { service: error.service, code: error.code });
    default:
      return new ICloudError(
        'The calendar object could not be read: it is not valid iCalendar data or uses a feature this server does not read.',
        { service: 'caldav', code: 'invalid' },
      );
  }
}

type Result<K extends IcalTaskName> = ReturnType<IcalTasks[K]>;

/** How many objects that ran over the time limit the process remembers. */
export const SLOW_OBJECTS_MAX = 1000;

/**
 * Objects that ran over the time limit of a task, by task, time limit, range and
 * a hash of the text, the oldest dropped first. The text is the object as
 * iCloud stores it under one href and ETag, so a changed object (new ETag,
 * new text) is read again. A later call refuses such an object at once
 * instead of spending the time limit on it again: a slow object in a shared
 * calendar would otherwise use up seconds of every list call.
 */
const slowObjects = new Map<string, true>();

function slowKey(name: string, timeoutMs: number, args: unknown[]): string | undefined {
  const text = args[0];
  if (typeof text !== 'string') return undefined;
  // The range of an expansion (fromMs, toMs) is part of the key: an object that was slow for
  // one range is not refused for every other range. No other argument is: the time of a plan
  // (planTodoUpdate, planOccurrenceDelete) changes with every call.
  const range =
    name === 'expandEventText'
      ? args
          .slice(1, 3)
          .map((a) => String(a))
          .join(' ')
      : '';
  return `${name} ${timeoutMs} ${range} ${createHash('sha256').update(text).digest('base64')}`;
}

function rememberSlow(key: string): void {
  slowObjects.delete(key);
  slowObjects.set(key, true);
  while (slowObjects.size > SLOW_OBJECTS_MAX) {
    const oldest = slowObjects.keys().next().value;
    if (oldest === undefined) break;
    slowObjects.delete(oldest);
  }
}

/** How many slow objects the process remembers, for tests. */
export function slowObjectCount(): number {
  return slowObjects.size;
}

export class IcalRunner {
  private readonly limits: Required<IcalRunnerOptions>;
  private worker: Worker | undefined;
  private starting: Promise<Worker> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private usedMs = 0;
  /** Task time per budget group (startCalendar). */
  private readonly groupUsedMs = new Map<string, number>();
  private group = '';
  private idleTimer: NodeJS.Timeout | undefined;
  private nextId = 1;
  private closed = false;
  /** Set once the call waited too long for a slot, later tasks fail at once. */
  private busy: IcalBusyError | undefined;
  private slotRequest: SlotRequest | undefined;

  constructor(options: IcalRunnerOptions = {}) {
    this.limits = {
      taskTimeoutMs: settings.taskTimeoutMs,
      budgetMs: settings.budgetMs,
      calendarBudgetMs: settings.calendarBudgetMs,
      idleMs: settings.idleMs,
      startTimeoutMs: settings.startTimeoutMs,
      slotWaitMs: settings.slotWaitMs,
    };
    for (const [key, value] of Object.entries(options)) {
      if (typeof value === 'number' && value > 0)
        this.limits[key as keyof IcalRunnerOptions] = value;
    }
  }

  /** Runs one task. Tasks of a runner run one after the other, each with its own time limit. */
  run<K extends IcalTaskName>(name: K, ...args: Parameters<IcalTasks[K]>): Promise<Result<K>> {
    const result = this.queue.then(() => this.execute(name, args));
    this.queue = result.catch(() => undefined);
    return result as Promise<Result<K>>;
  }

  /**
   * The tasks queued after this call count against the budget of `group`
   * (calendarBudgetMs), which goes on where the group left off. The budget
   * of the call stays. Groups come from readOrder in src/tools/dav-common.ts.
   */
  startCalendar(group: string): void {
    this.queue = this.queue.then(() => {
      this.group = group;
    });
  }

  /** Ends the worker. Later tasks are refused. */
  close(): void {
    this.closed = true;
    this.slotRequest?.cancel(ended());
    this.stop();
  }

  /** Ends the worker now and frees its slot, a later task starts a new one. */
  stop(): void {
    idleRunners.delete(this);
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const w = this.worker;
    this.worker = undefined;
    if (w) void w.terminate().catch(() => undefined);
  }

  private async execute(name: IcalTaskName, args: unknown[]): Promise<unknown> {
    idleRunners.delete(this);
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.closed) throw ended();
    if (this.busy) throw this.busy;
    const refusal =
      this.usedMs >= this.limits.budgetMs
        ? `Reading calendar objects in this call took more than ${this.limits.budgetMs} ms, the object was not read. Ask for a smaller range or fewer calendars.`
        : (this.groupUsedMs.get(this.group) ?? 0) >= this.limits.calendarBudgetMs
          ? `Reading the objects of this group took more than ${this.limits.calendarBudgetMs} ms, the object was not read. A group is one calendar of the account shared with nobody, or everything other people can write (shared calendars and lists, calendars of someone else, invitations and tasks from other people).`
          : undefined;
    if (refusal !== undefined) {
      // The worker of an earlier task stays idle and gives its slot back as after a task.
      this.scheduleIdle();
      throw new UnreadableObjectError('budget', refusal);
    }
    const key = slowKey(name, this.limits.taskTimeoutMs, args);
    if (key !== undefined && slowObjects.has(key)) {
      this.scheduleIdle();
      throw new UnreadableObjectError(
        'timeout',
        `Reading the calendar object took longer than ${this.limits.taskTimeoutMs} ms before, it is not read again until it changes.`,
      );
    }
    const worker = await this.start();
    const began = performance.now();
    try {
      return await this.send(worker, name, args);
    } catch (err) {
      if (key !== undefined && err instanceof UnreadableObjectError && err.reason === 'timeout') {
        rememberSlow(key);
      }
      throw err;
    } finally {
      const spent = performance.now() - began;
      this.usedMs += spent;
      this.groupUsedMs.set(this.group, (this.groupUsedMs.get(this.group) ?? 0) + spent);
      this.scheduleIdle();
    }
  }

  private send(worker: Worker, name: IcalTaskName, args: unknown[]): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('exit', onExit);
        worker.off('error', onError);
      };
      const lost = (err: ICloudError) => {
        cleanup();
        if (this.worker === worker) this.worker = undefined;
        void worker.terminate().catch(() => undefined);
        reject(err);
      };
      const timer = setTimeout(
        () =>
          lost(
            new UnreadableObjectError(
              'timeout',
              `Reading the calendar object took longer than ${this.limits.taskTimeoutMs} ms, it is treated as unreadable.`,
            ),
          ),
        this.limits.taskTimeoutMs,
      );
      const onMessage = (reply: TaskReply) => {
        if (reply.id !== id) return;
        cleanup();
        if (reply.ok) resolve(reply.value);
        else reject(errorFrom(reply.error));
      };
      const onExit = () =>
        lost(
          new UnreadableObjectError(
            'crashed',
            'Reading the calendar object stopped the worker (memory limit or crash), it is treated as unreadable.',
          ),
        );
      const onError = onExit;
      worker.on('message', onMessage);
      worker.on('exit', onExit);
      worker.on('error', onError);
      worker.postMessage({ id, name, args });
    });
  }

  private scheduleIdle(): void {
    clearTimeout(this.idleTimer);
    // Another call waits for a slot: hand this one over now instead of keeping it idle.
    if (pool.waiting.length > 0) {
      this.idleTimer = undefined;
      this.stop();
      return;
    }
    this.idleTimer = setTimeout(() => this.stop(), this.limits.idleMs);
    this.idleTimer.unref();
    if (this.worker) idleRunners.add(this);
  }

  private start(): Promise<Worker> {
    if (this.worker) return Promise.resolve(this.worker);
    this.starting ??= this.launch().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async launch(): Promise<Worker> {
    const request = acquireSlot(this.limits.slotWaitMs);
    this.slotRequest = request;
    try {
      await request.promise;
    } catch (err) {
      if (err instanceof IcalBusyError) this.busy = err;
      throw err;
    } finally {
      this.slotRequest = undefined;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseSlot();
    };
    if (this.closed) {
      release();
      throw ended();
    }
    const { url, execArgv } = workerEntry();
    let worker: Worker;
    try {
      worker = new Worker(url, {
        execArgv,
        env: {},
        stdout: true,
        stderr: true,
        resourceLimits: { ...WORKER_RESOURCE_LIMITS },
      });
    } catch {
      release();
      throw notStarted();
    }
    // The slot belongs to the worker until it has exited, however it ends.
    worker.once('exit', release);
    return new Promise<Worker>((resolve, reject) => {
      worker.stdout.resume();
      worker.stderr.resume();
      worker.unref();
      // Without a listener an error of an idle worker would be thrown in the main thread.
      worker.on('error', () => undefined);
      worker.on('exit', () => {
        if (this.worker === worker) this.worker = undefined;
      });
      const fail = () => {
        clearTimeout(timer);
        worker.off('message', onMessage);
        void worker.terminate().catch(() => undefined);
        reject(notStarted());
      };
      const timer = setTimeout(fail, this.limits.startTimeoutMs);
      const onMessage = (msg: unknown) => {
        if (!(typeof msg === 'object' && msg !== null && 'ready' in msg)) return;
        clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('error', fail);
        worker.off('exit', fail);
        if (this.closed) {
          void worker.terminate().catch(() => undefined);
          reject(ended());
          return;
        }
        this.worker = worker;
        resolve(worker);
      };
      worker.on('message', onMessage);
      worker.once('error', fail);
      worker.once('exit', fail);
    });
  }
}

function ended(): ICloudError {
  return new ICloudError('The call has ended.', { service: 'caldav', code: 'unavailable' });
}

function notStarted(): ICloudError {
  return new ICloudError('The worker for reading calendar objects could not be started.', {
    service: 'caldav',
    code: 'unavailable',
  });
}
