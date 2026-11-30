import { t } from "../i18n";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const UNIT_KEY = { m: "time.minutes", h: "time.hours", d: "time.days" } as const;

function ageWith(thenMs: number, nowMs: number, write: (count: number, unit: keyof typeof UNIT_KEY) => string): string {
  const diff = Math.max(0, nowMs - thenMs);
  if (diff < MINUTE) return t("time.now");
  if (diff < HOUR) return write(Math.floor(diff / MINUTE), "m");
  if (diff < DAY) return write(Math.floor(diff / HOUR), "h");
  return write(Math.floor(diff / DAY), "d");
}

/** Compact age for list rows: "now", "6m", "3h", "2d". */
export function formatAge(thenMs: number, nowMs: number): string {
  return ageWith(thenMs, nowMs, (count, unit) => `${count}${unit}`);
}

/** The same age with units in the UI language, for use inside a sentence. */
export function formatSentenceAge(thenMs: number, nowMs: number): string {
  return ageWith(thenMs, nowMs, (count, unit) => t(UNIT_KEY[unit]).replace("{count}", String(count)));
}
