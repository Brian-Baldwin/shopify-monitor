const BUSINESS_START_HOUR = 9; // 9am ET
const BUSINESS_END_HOUR = 21; // 9pm ET
export const OFF_HOURS_MULTIPLIER = 4;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Stock report slots: when each report fires (Eastern Time) and how it is
 * labelled. This table drives the report timers, the snapshot timestamps
 * and the report titles.
 */
export const REPORT_SLOTS = {
  midnight: { hour: 0, weekdaysOnly: false, label: 'Daily Report', display: 'midnight' },
  noon: { hour: 12, weekdaysOnly: true, label: '12pm Stock Update', display: '12pm' },
  '4pm': { hour: 16, weekdaysOnly: true, label: '4pm Stock Update', display: '4pm' },
  '9pm': { hour: 21, weekdaysOnly: true, label: '9pm Stock Update', display: '9pm' },
} as const;

export type ReportSlot = keyof typeof REPORT_SLOTS;

export const REPORT_SLOT_NAMES = Object.keys(REPORT_SLOTS) as ReportSlot[];

/** The slot's wall-clock time, 'HH:MM', as stored in snapshot_datetime. */
export function getSlotTime(slot: ReportSlot): string {
  return `${String(REPORT_SLOTS[slot].hour).padStart(2, '0')}:00`;
}

interface EasternParts {
  year: string;
  month: string;
  day: string;
  weekday: number; // 0 = Sunday
  msSinceMidnight: number;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Breaks `date` into Eastern Time calendar/clock parts (handles EST/EDT). */
function getEasternParts(date: Date): EasternParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false,
  }).formatToParts(date);

  const lookup: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') lookup[part.type] = part.value;
  }

  const hour = parseInt(lookup.hour, 10) % 24;
  const minute = parseInt(lookup.minute, 10);
  const second = parseInt(lookup.second, 10);

  return {
    year: lookup.year,
    month: lookup.month,
    day: lookup.day,
    weekday: WEEKDAYS[lookup.weekday] ?? 0,
    msSinceMidnight: (hour * 3600 + minute * 60 + second) * 1000 + date.getMilliseconds(),
  };
}

function isWeekday(weekday: number): boolean {
  return weekday >= 1 && weekday <= 5;
}

/**
 * Returns true if `date` falls on a weekday between 9am-9pm Eastern Time.
 */
export function isBusinessHours(date: Date = new Date()): boolean {
  const { weekday, msSinceMidnight } = getEasternParts(date);
  const hour = Math.floor(msSinceMidnight / 3600000);
  return isWeekday(weekday) && hour >= BUSINESS_START_HOUR && hour < BUSINESS_END_HOUR;
}

/**
 * Returns the check interval in minutes for the current time: the base
 * interval during Mon-Fri 9am-9pm ET, and OFF_HOURS_MULTIPLIER x that
 * interval outside of that window.
 */
export function getIntervalMinutes(baseIntervalMinutes: number, date: Date = new Date()): number {
  return isBusinessHours(date) ? baseIntervalMinutes : baseIntervalMinutes * OFF_HOURS_MULTIPLIER;
}

/** Returns `date`'s calendar date in Eastern Time, as YYYY-MM-DD. */
export function getEasternDateString(date: Date = new Date()): string {
  const { year, month, day } = getEasternParts(date);
  return `${year}-${month}-${day}`;
}

/**
 * Returns milliseconds until the next `targetHour:00` Eastern Time, strictly
 * after `date`. With `weekdaysOnly`, only Mon-Fri occurrences count.
 * Computed from the current ET wall-clock time rather than fixed offsets
 * from a previous run, so it self-corrects across DST transitions.
 */
export function getMsUntilNextEasternTime(
  targetHour: number,
  weekdaysOnly: boolean,
  date: Date = new Date()
): number {
  const { weekday, msSinceMidnight } = getEasternParts(date);
  const targetMs = targetHour * 3600 * 1000;

  let daysAhead = msSinceMidnight < targetMs ? 0 : 1;
  while (weekdaysOnly && !isWeekday((weekday + daysAhead) % 7)) daysAhead++;

  return daysAhead * DAY_MS - msSinceMidnight + targetMs;
}

/** Returns milliseconds until `slot`'s next report time. */
export function getMsUntilNextReport(slot: ReportSlot, date: Date = new Date()): number {
  const { hour, weekdaysOnly } = REPORT_SLOTS[slot];
  return getMsUntilNextEasternTime(hour, weekdaysOnly, date);
}
