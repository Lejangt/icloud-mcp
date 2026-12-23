import {
  deleteOccurrence,
  detachedOverrides,
  describeEvent,
  describeOverrides,
  describeTodo,
  componentParticipants,
  expandCompact,
  hiddenContent,
  objectParticipants,
  parseObject,
  participantValue,
  participantsOf,
  seriesProblem,
  respondToEvent,
  serializeForAudience,
  todoDueMs,
  updateEventDetailed,
  updateTodo,
  type EventData,
  type CompactExpansion,
  type ComponentParticipants,
  type EventPatch,
  type ExpandOptions,
  type OrganizerInfo,
  type ParsedObject,
  type Participants,
  type Response,
  type TodoData,
  type TodoPatch,
} from './ical.js';
import { eventAttachments, inlineAttachment } from './ical-attachments.js';
import { cleanImport, splitImport, type CleanedEvent } from './ical-import.js';
import { splitCards } from './vcard-import.js';

/*
 * Everything the tools do with calendar objects from iCloud, as functions
 * from text to plain data. They run in a worker thread (ical-worker.ts,
 * started by ical-runner.ts) with a time limit, because ical.js works
 * through objects that other people write synchronously and a single step
 * can take forever. Arguments and results are structured clone safe: no
 * ical.js objects, no Date, no functions.
 */

export interface EventView {
  /** The master as stored. */
  data: EventData;
  /** Changed single occurrences as stored. */
  overrides: EventData[];
  /** ORGANIZER and ATTENDEE values of every component. */
  participants: Participants;
  /** The same per component, the master and each changed occurrence. */
  components: ComponentParticipants[];
  /** ORGANIZER values of the master only. */
  masterOrganizers: string[];
  /** Notes for the agent, for example a time zone read as UTC. */
  warnings: string[];
  /** Other component types in the same object (ParsedObject.otherComponents). */
  otherComponents: string[];
  /** Content a confirmation question does not show (hiddenContent), empty when it shows all. */
  hidden: string[];
}

function viewOf(obj: ParsedObject): EventView {
  return {
    data: describeEvent(obj),
    overrides: describeOverrides(obj),
    participants: participantsOf(obj),
    components: componentParticipants(obj),
    masterOrganizers: obj.master
      .getAllProperties('organizer')
      .map((p) => participantValue(p))
      .filter((v) => v !== ''),
    warnings: [...obj.warnings],
    otherComponents: [...obj.otherComponents],
    hidden: hiddenContent(obj),
  };
}

function viewEvent(text: string): EventView {
  return viewOf(parseObject(text, 'VEVENT'));
}

export interface AudienceEvent {
  /** The object as it goes to people who did not see it before (serializeForAudience). */
  text: string;
  /** That object as read back, its hidden content included. */
  view: EventView;
}

/**
 * An event as it may reach people who did not see it before, with the
 * view of exactly that text, so the question and the check of hidden
 * content look at what is written.
 */
function audienceEvent(text: string): AudienceEvent {
  const clean = serializeForAudience(parseObject(text, 'VEVENT'));
  return { text: clean, view: viewEvent(clean) };
}

export interface ExpandedEvent extends CompactExpansion {
  warnings: string[];
  /** True for a series whose rule is not expanded, occurrences then holds the master only. */
  notExpanded: boolean;
}

/**
 * The occurrences of an event in a range, see expandCompact: the shared
 * fields once per component, each occurrence only its times. `options`
 * bounds what leaves the worker, so a series with a long text cannot fill
 * the memory of the main thread.
 */
function expandEventText(
  text: string,
  fromMs: number,
  toMs: number,
  options: ExpandOptions,
): ExpandedEvent {
  const obj = parseObject(text, 'VEVENT', { fromMs, toMs });
  const warnings = [...obj.warnings];
  const series = obj.master.hasProperty('rrule') || obj.master.hasProperty('rdate');
  const notExpanded = series && seriesProblem(obj, fromMs, toMs, options) !== undefined;
  const expanded = expandCompact(obj, fromMs, toMs, options, warnings);
  return { ...expanded, warnings, notExpanded };
}

export interface EventChange {
  /** The new iCalendar text. */
  text: string;
  /** The event as it was read. */
  before: EventView;
  /** ORGANIZER and ATTENDEE values after the change. */
  after: Participants;
  /** The same per component after the change. */
  afterComponents: ComponentParticipants[];
}

function afterOf(text: string): Pick<EventChange, 'after' | 'afterComponents'> {
  const obj = parseObject(text, 'VEVENT');
  return { after: participantsOf(obj), afterComponents: componentParticipants(obj) };
}

export interface EventUpdate extends EventChange {
  /** The changed component after the change: the master, or the occurrence. */
  changed: EventData;
  /** Changed occurrences the change of the series takes away, as they were. */
  lost: LostOccurrence[];
}

export interface LostOccurrence {
  data: EventData;
  /**
   * `deleted`: not in the object any more. `detached`: still in it, but its
   * date is none of the series any more. `unknown`: the new rule is not
   * expanded, so it is not known.
   */
  fate: 'deleted' | 'detached' | 'unknown';
}

function lostOccurrences(
  before: ParsedObject,
  overrides: EventData[],
  after: ParsedObject,
  patch: EventPatch,
): LostOccurrence[] {
  if (overrides.length === 0) return [];
  if (patch.recurrence === null) return overrides.map((data) => ({ data, fate: 'deleted' }));
  if (patch.recurrence === undefined && patch.start === undefined) return [];
  // Neither change adds, removes or reorders a component, so the positions match.
  const was = detachedOverrides(before);
  const is = detachedOverrides(after);
  return overrides.flatMap((data, i): LostOccurrence[] => {
    if (was?.has(i)) return [];
    if (is === undefined) return [{ data, fate: 'unknown' }];
    return is.has(i) ? [{ data, fate: 'detached' }] : [];
  });
}

function planEventUpdate(
  text: string,
  patch: EventPatch,
  options: { organizer: OrganizerInfo; nowMs: number; occurrence?: string },
): EventUpdate {
  const obj = parseObject(text, 'VEVENT');
  const before = viewOf(obj);
  const next = updateEventDetailed(text, patch, {
    organizer: options.organizer,
    now: new Date(options.nowMs),
    ...(options.occurrence !== undefined ? { occurrence: options.occurrence } : {}),
  });
  return {
    text: next.text,
    before,
    ...afterOf(next.text),
    changed: next.changed,
    lost:
      options.occurrence === undefined
        ? lostOccurrences(obj, before.overrides, parseObject(next.text, 'VEVENT'), patch)
        : [],
  };
}

function planOccurrenceDelete(text: string, occurrence: string, nowMs: number): EventChange {
  const before = viewEvent(text);
  const next = deleteOccurrence(text, occurrence, new Date(nowMs));
  return { text: next, before, ...afterOf(next) };
}

function planEventRespond(
  text: string,
  ownAddresses: string[],
  response: Response,
  options: { nowMs: number; occurrence?: string },
): EventChange {
  const before = viewEvent(text);
  const next = respondToEvent(text, ownAddresses, response, {
    now: new Date(options.nowMs),
    ...(options.occurrence !== undefined ? { occurrence: options.occurrence } : {}),
  });
  return { text: next, before, ...afterOf(next) };
}

export interface TodoView {
  data: TodoData;
  dueMs?: number;
  participants: Participants;
  warnings: string[];
  /** Other component types in the same object (ParsedObject.otherComponents). */
  otherComponents: string[];
}

function todoViewOf(obj: ParsedObject): TodoView {
  const dueMs = todoDueMs(obj);
  return {
    data: describeTodo(obj),
    ...(dueMs !== undefined ? { dueMs } : {}),
    participants: participantsOf(obj),
    warnings: [...obj.warnings],
    otherComponents: [...obj.otherComponents],
  };
}

function viewTodo(text: string): TodoView {
  return todoViewOf(parseObject(text, 'VTODO'));
}

function planTodoUpdate(
  text: string,
  patch: TodoPatch,
  nowMs: number,
): { text: string; before: TodoView; after: TodoData } {
  const before = viewTodo(text);
  const next = updateTodo(text, patch, new Date(nowMs));
  return { text: next, before, after: describeTodo(parseObject(next, 'VTODO')) };
}

/** ORGANIZER and ATTENDEE values of every component of an object, of any type. */
function participantsOfObject(text: string): Participants {
  return objectParticipants(text);
}

export interface ImportedEvent extends CleanedEvent {
  summary: string;
  start: string;
  /** The event as it is stored, for a question. */
  view: EventView;
}

/** cleanImport with the title and start of the result, and all of it for the question. */
function importEvent(
  text: string,
  options: { forceNewUid: boolean; audience: boolean; nowMs: number },
): ImportedEvent {
  const cleaned = cleanImport(text, options);
  const view = viewEvent(cleaned.text);
  return {
    ...cleaned,
    summary: view.data.summary,
    start: view.data.start,
    view,
  };
}

/** The operations a worker runs, by name. */
export const ICAL_TASKS = {
  viewEvent,
  audienceEvent,
  expandEventText,
  planEventUpdate,
  planOccurrenceDelete,
  planEventRespond,
  viewTodo,
  planTodoUpdate,
  participantsOfObject,
  eventAttachments,
  inlineAttachment,
  splitImport,
  importEvent,
  splitCards,
} as const;

export type IcalTasks = typeof ICAL_TASKS;
export type IcalTaskName = keyof IcalTasks;
