import type { OffPeakDay, OffPeakSchedule, OffPeakWindow } from "./types.js";

export const OFF_PEAK_DAYS: readonly OffPeakDay[] = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
];

const DAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const CLOCK = /^(\d{1,2}):(\d{2})$/;
const MAX_WINDOWS_PER_DAY = 24;
const MAX_TIME_ZONES = 32;

const DISABLED: OffPeakSchedule = { enabled: false, timezone: "UTC", days: {} };

let schedule: OffPeakSchedule = DISABLED;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** `HH:MM` or `H:MM` → zero-padded `HH:MM`, or null when out of range. */
export function normalizeClock(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = CLOCK.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function isValidTimeZone(value: string): boolean {
  if (!value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate an operator schedule. Returns null when the payload is malformed so
 * the HTTP layer can reject it instead of silently pricing with a typo.
 */
export function normalizeOffPeakSchedule(input: unknown): OffPeakSchedule | null {
  if (input === undefined || input === null) return { enabled: false, timezone: "UTC", days: {} };
  if (typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const timezone = typeof raw.timezone === "string" && raw.timezone.trim()
    ? raw.timezone.trim()
    : "UTC";
  if (!isValidTimeZone(timezone)) return null;
  const rawDays = raw.days;
  if (rawDays !== undefined && rawDays !== null && (typeof rawDays !== "object" || Array.isArray(rawDays))) {
    return null;
  }
  const days: Partial<Record<OffPeakDay, OffPeakWindow[]>> = {};
  for (const day of OFF_PEAK_DAYS) {
    const entries = (rawDays as Record<string, unknown> | undefined)?.[day];
    if (entries === undefined || entries === null) continue;
    if (!Array.isArray(entries) || entries.length > MAX_WINDOWS_PER_DAY) return null;
    const windows: OffPeakWindow[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
      const start = normalizeClock((entry as Record<string, unknown>).start);
      const end = normalizeClock((entry as Record<string, unknown>).end);
      if (!start || !end || start === end) return null;
      windows.push({ start, end });
    }
    if (windows.length) days[day] = windows;
  }
  return { enabled: raw.enabled === true, timezone, days };
}

export function setOffPeakSchedule(next: OffPeakSchedule | undefined): void {
  schedule = normalizeOffPeakSchedule(next) ?? DISABLED;
}

export function getOffPeakSchedule(): OffPeakSchedule {
  return structuredClone(schedule);
}

function minutesOfDay(value: string): number {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function formatterFor(timezone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timezone);
  if (cached) return cached;
  if (formatters.size >= MAX_TIME_ZONES) formatters.clear();
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  formatters.set(timezone, formatter);
  return formatter;
}

function localPosition(at: number, timezone: string): { day: number; minutes: number } | null {
  const parts = formatterFor(timezone).formatToParts(new Date(at));
  let weekday = "";
  let hour = NaN;
  let minute = NaN;
  for (const part of parts) {
    if (part.type === "weekday") weekday = part.value.toLowerCase().slice(0, 3);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
  }
  const day = DAY_INDEX[weekday];
  if (day === undefined || !Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return { day, minutes: hour * 60 + minute };
}

function dayName(index: number): OffPeakDay {
  return OFF_PEAK_DAYS[(index + 6) % 7];
}

/**
 * A schedule wraps when its end is before its start: the evening belongs to the
 * declared day and the morning to the following day.
 */
function scheduleMatches(candidate: OffPeakSchedule, instant: number): boolean {
  if (!candidate.enabled) return false;
  const days = Object.keys(candidate.days).length;
  if (!days) return false;
  if (!Number.isFinite(instant)) return false;
  const position = localPosition(instant, candidate.timezone);
  if (!position) return false;
  const today = dayName(position.day);
  const yesterday = dayName((position.day + 6) % 7);
  for (const window of candidate.days[today] ?? []) {
    const start = minutesOfDay(window.start);
    const end = minutesOfDay(window.end);
    if (start < end) {
      if (position.minutes >= start && position.minutes < end) return true;
    } else if (position.minutes >= start) {
      return true;
    }
  }
  for (const window of candidate.days[yesterday] ?? []) {
    const start = minutesOfDay(window.start);
    const end = minutesOfDay(window.end);
    if (start > end && position.minutes < end) return true;
  }
  return false;
}

/** Whether `at` falls inside `candidate`, without reading the active schedule. */
export function isOffPeakIn(
  candidate: OffPeakSchedule | undefined,
  at: number | Date = Date.now(),
): boolean {
  if (!candidate) return false;
  const instant = at instanceof Date ? at.getTime() : at;
  return scheduleMatches(candidate, instant);
}

/** Whether the active operator schedule marks `at` as off-peak. */
export function isOffPeakAt(at: number | Date = Date.now()): boolean {
  const instant = at instanceof Date ? at.getTime() : at;
  return scheduleMatches(schedule, instant);
}

const DAY_LABEL: Record<OffPeakDay, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

function windowsText(windows: readonly OffPeakWindow[]): string {
  return windows.map((window) => `${window.start}–${window.end}`).join(", ");
}

/** Compress the days sharing one window list into a short range label. */
function daysText(days: readonly OffPeakDay[]): string {
  const indexes = days
    .map((day) => OFF_PEAK_DAYS.indexOf(day))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b);
  if (indexes.length === OFF_PEAK_DAYS.length) return "every day";
  const contiguous = indexes.every(
    (value, position) => position === 0 || value === indexes[position - 1] + 1,
  );
  if (indexes.length > 2 && contiguous) {
    return `${DAY_LABEL[OFF_PEAK_DAYS[indexes[0]]]}–${DAY_LABEL[OFF_PEAK_DAYS[indexes[indexes.length - 1]]]}`;
  }
  return indexes.map((index) => DAY_LABEL[OFF_PEAK_DAYS[index]]).join(", ");
}

/**
 * One-line description of an operator's off-peak calendar, for an email.
 *
 * Days that share the same windows are folded together (`Mon–Fri 22:00–06:00`)
 * and an over-long result is truncated, because the label sits in a narrow
 * column. A disabled or empty schedule yields an empty string.
 */
export function offPeakScheduleLabel(
  candidate: OffPeakSchedule | undefined,
  maxLength = 80,
): string {
  if (!candidate?.enabled) return "";
  const groups = new Map<string, OffPeakDay[]>();
  for (const day of OFF_PEAK_DAYS) {
    const windows = candidate.days[day];
    if (!windows?.length) continue;
    const key = windowsText(windows);
    groups.set(key, [...(groups.get(key) ?? []), day]);
  }
  if (groups.size === 0) return "";
  const parts = [...groups].map(
    ([windows, days]) => `${daysText(days)} ${windows}`,
  );
  const label = `${parts.join("; ")} (${candidate.timezone})`;
  return label.length > maxLength ? `${label.slice(0, maxLength - 1)}…` : label;
}
