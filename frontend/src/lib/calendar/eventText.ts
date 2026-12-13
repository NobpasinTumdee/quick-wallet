/**
 * Calendar events live in the Inbox as dated `note` items. The optional time
 * rides at the very start of `text`, the description after the first line
 * break, so no column is added (Code.gs and the Sheet are unchanged):
 *
 *   `09:00 Dentist`
 *   `09:00–10:30 Dentist\nBring the referral letter`
 *
 * Parsing is strict: `HH:MM` or `HH:MM–HH:MM` (`-` or `–`) at the very start,
 * followed by a space. Anything else is plain text. Writing always uses one
 * canonical form: en dash, one space, `\n` before the description.
 */

/** Inbox `text` limit (Code.gs INBOX_MAX_TEXT). Title, time and description share it. */
export const EVENT_TEXT_MAX = 200;

const TIME = '([01]\\d|2[0-3]):([0-5]\\d)';
const PREFIX = new RegExp(`^${TIME}(?:[-\\u2013]${TIME})? `);

export interface EventFields {
  /** `HH:MM`, or null for an all-day event. */
  start: string | null;
  /** `HH:MM` after `start`, or null. */
  end: string | null;
  title: string;
  description: string;
}

export function parseEventText(text: string | null | undefined): EventFields {
  const raw = String(text ?? '');
  const breakAt = raw.indexOf('\n');
  const firstLine = breakAt === -1 ? raw : raw.slice(0, breakAt);
  const description = breakAt === -1 ? '' : raw.slice(breakAt + 1).trim();
  const m = PREFIX.exec(firstLine);
  const rest = m ? firstLine.slice(m[0].length).trim() : '';
  if (!m || !rest) return { start: null, end: null, title: firstLine.trim(), description };
  const start = `${m[1]}:${m[2]}`;
  /* An end that is not after the start is ignored; the start still counts. */
  const end = m[3] !== undefined && `${m[3]}:${m[4]}` > start ? `${m[3]}:${m[4]}` : null;
  return { start, end, title: rest, description };
}

function oneLine(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

export function formatEventText(fields: EventFields): string {
  const title = oneLine(fields.title);
  const time = fields.start ? `${fields.start}${fields.end ? `–${fields.end}` : ''} ` : '';
  const description = fields.description.replace(/\r\n?/g, '\n').trim();
  return `${time}${title}${description ? `\n${description}` : ''}`;
}

/** Characters left for the user, after the time prefix and line break. */
export function eventCharsLeft(fields: EventFields): number {
  return EVENT_TEXT_MAX - formatEventText(fields).length;
}

/**
 * An all-day title that would read back as timed (`10:00 deadline`). The
 * form refuses it and points at the time fields instead.
 */
export function titleLooksTimed(title: string): boolean {
  return PREFIX.test(`${oneLine(title)}`) && oneLine(title).replace(PREFIX, '').trim().length > 0;
}
