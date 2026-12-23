import type { AnyToolDef } from '../server/registry.js';
import { calendarTools } from './calendar.js';
import { calendarAttachmentTools } from './calendar-attachments.js';
import { calendarImportTools } from './calendar-import.js';
import { calendarReadTools } from './calendar-read.js';
import { calendarSharingTools } from './calendar-sharing.js';
import { contactTools } from './contacts.js';
import { contactImportTools } from './contacts-import.js';
import { contactPhotoTools } from './contacts-photo.js';
import { contactReadTools } from './contacts-read.js';
import { coreTools } from './core.js';
import { mailTools } from './mail.js';
import { reminderTools } from './reminders.js';

/*
 * Every tool of the server, the single source of truth for registration,
 * the settings file and the JSON schema. Each category module adds one
 * import and one spread line here (calendar.ts, reminders.ts, contacts.ts,
 * mail.ts), in the order of CATEGORIES in src/server/registry.ts.
 */
export const ALL_TOOLS: AnyToolDef[] = [
  ...coreTools,
  ...calendarTools,
  ...calendarReadTools,
  ...calendarImportTools,
  ...calendarAttachmentTools,
  ...calendarSharingTools,
  ...reminderTools,
  ...contactTools,
  ...contactReadTools,
  ...contactPhotoTools,
  ...contactImportTools,
  ...mailTools,
];
