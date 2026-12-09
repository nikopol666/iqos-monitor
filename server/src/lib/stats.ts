import { addDays, daysBetweenInclusive, localParts, monthKey, weekStartOf, DISPLAY_TZ } from "./time";

import { puffSpan } from "./protocol/history";

export type GroupBy = "hour" | "day" | "week" | "month";

export interface StatRow {
  serial: string;
  timestampUtc: string;
  puffCount: number | null;
  clockSuspect: number;
  /** JSON array of puff pairs (hex), when available. */
  puffPairsJson?: string | null;
}

export interface Bucket {
  key: string;
  /** First calendar day of the bucket (YYYY-MM-DD). */
  start: string;
  /** Last calendar day of the bucket inside the range. */
  end: string;
  /** Days of the bucket that count for per-day figures (inside [countFrom, countTo]). */
  days: number;
  records: number;
  sessions: number;
  puffs: number;
  suspect: number;
  /** Average seconds from session start to the last puff (sessions with pair data). */
  avgLastPuffS: number | null;
  perSerial: Record<string, { records: number; sessions: number; puffs: number }>;
}

export interface StatTotals {
  records: number;
  sessions: number;
  puffs: number;
  suspect: number;
  /** Days that count for the per-day averages: [from, to] cut to [countFrom, countTo]. */
  daysInRange: number;
  daysWithData: number;
  avgRecordsPerDay: number;
  avgSessionsPerDay: number;
  avgPuffsPerDay: number;
  avgRecordsPerActiveDay: number;
  avgSessionsPerActiveDay: number;
  avgPuffsPerActiveDay: number;
  avgPuffsPerSession: number | null;
  /** Average seconds from session start to the last puff, and to the first puff. */
  avgLastPuffS: number | null;
  avgFirstPuffS: number | null;
}

export interface StatsResult {
  groupBy: GroupBy;
  from: string;
  to: string;
  tz: string;
  buckets: Bucket[];
  totals: StatTotals;
  /** Sessions (records with puffs) by local hour of day, 0–23. */
  byHour: number[];
  /** Sessions by local weekday, Monday first. */
  byWeekday: number[];
  /** How many of each weekday (Monday first) count for per-day figures. */
  weekdayDays: number[];
}

/** Bucket key: the day, the week's first day, the month, or day + hour ("YYYY-MM-DDTHH"). */
function bucketKeyFor(dateKey: string, groupBy: GroupBy, firstDay: number, hour = 0): string {
  if (groupBy === "hour") return `${dateKey}T${String(hour).padStart(2, "0")}`;
  if (groupBy === "day") return dateKey;
  if (groupBy === "week") return weekStartOf(dateKey, firstDay);
  return monthKey(dateKey);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function weekdayIndex(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

/**
 * Aggregates archive records into calendar buckets of the display zone.
 * Every bucket in [from, to] is present even when empty, so charts stay
 * continuous. "records" = timestamped archive entries, "sessions" = records
 * with at least one decoded puff event, "puffs" = sum of decoded puff counts.
 * Per-day figures divide only by the days inside [countFrom, countTo]: days
 * that have not happened yet (countTo = today) or lie before the first record
 * ever (countFrom) are shown but would only dilute the averages.
 */
export function computeStats(
  rows: StatRow[],
  from: string,
  to: string,
  groupBy: GroupBy,
  tz: string = DISPLAY_TZ,
  firstDay: number = 1,
  countTo: string = to,
  countFrom: string = from,
): StatsResult {
  const buckets = new Map<string, Bucket>();
  const counts = (day: string) => day >= countFrom && day <= countTo;
  const weekdayDays = new Array<number>(7).fill(0);
  // Pre-create buckets for the whole range.
  for (let day = from; day <= to; day = addDays(day, 1)) {
    if (counts(day)) weekdayDays[weekdayIndex(day)]++;
    if (groupBy === "hour") {
      for (let h = 0; h < 24; h++) {
        const key = bucketKeyFor(day, "hour", firstDay, h);
        buckets.set(key, { key, start: day, end: day, days: counts(day) ? 1 : 0, records: 0, sessions: 0, puffs: 0, suspect: 0, avgLastPuffS: null, perSerial: {} });
      }
      continue;
    }
    const key = bucketKeyFor(day, groupBy, firstDay);
    let b = buckets.get(key);
    if (!b) {
      const start = groupBy === "week" ? weekStartOf(day, firstDay) : groupBy === "month" ? day.slice(0, 7) + "-01" : day;
      b = { key, start: start < from ? from : start, end: day, days: 0, records: 0, sessions: 0, puffs: 0, suspect: 0, avgLastPuffS: null, perSerial: {} };
      buckets.set(key, b);
    }
    b.end = day;
    if (counts(day)) b.days++;
  }
  const activeDays = new Set<string>();
  const spanSum = new Map<string, { last: number; n: number }>();
  let lastSum = 0;
  let firstSum = 0;
  let spanN = 0;
  const byHour = new Array<number>(24).fill(0);
  const byWeekday = new Array<number>(7).fill(0);
  let records = 0;
  let sessions = 0;
  let puffs = 0;
  let suspect = 0;
  for (const row of rows) {
    const when = new Date(row.timestampUtc);
    const parts = localParts(when, tz);
    const day = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
    if (day < from || day > to) continue;
    if ((row.puffCount ?? 0) > 0) {
      byHour[parts.hour]++;
      byWeekday[weekdayIndex(day)]++;
    }
    const b = buckets.get(bucketKeyFor(day, groupBy, firstDay, parts.hour));
    if (!b) continue;
    activeDays.add(day);
    const isSession = (row.puffCount ?? 0) > 0;
    const p = row.puffCount ?? 0;
    b.records++;
    records++;
    if (isSession) {
      b.sessions++;
      sessions++;
    }
    b.puffs += p;
    puffs += p;
    if (row.clockSuspect) {
      b.suspect++;
      suspect++;
    }
    const ps = (b.perSerial[row.serial] ??= { records: 0, sessions: 0, puffs: 0 });
    ps.records++;
    if (isSession) ps.sessions++;
    ps.puffs += p;
    if (isSession && row.puffPairsJson) {
      let span: { first: number; last: number } | null = null;
      try {
        span = puffSpan(JSON.parse(row.puffPairsJson) as string[]);
      } catch {
        span = null;
      }
      if (span) {
        const acc = spanSum.get(b.key) ?? { last: 0, n: 0 };
        acc.last += span.last;
        acc.n++;
        spanSum.set(b.key, acc);
        lastSum += span.last;
        firstSum += span.first;
        spanN++;
      }
    }
  }
  for (const [key, acc] of spanSum) {
    const b = buckets.get(key);
    if (b) b.avgLastPuffS = acc.n ? Math.round(acc.last / acc.n) : null;
  }
  const lo = countFrom > from ? countFrom : from;
  const hi = countTo < to ? countTo : to;
  const daysInRange = lo <= hi ? daysBetweenInclusive(lo, hi) : 0;
  const daysWithData = activeDays.size;
  const perDay = (n: number) => (daysInRange ? round2(n / daysInRange) : 0);
  const totals: StatTotals = {
    records,
    sessions,
    puffs,
    suspect,
    daysInRange,
    daysWithData,
    avgRecordsPerDay: perDay(records),
    avgSessionsPerDay: perDay(sessions),
    avgPuffsPerDay: perDay(puffs),
    avgRecordsPerActiveDay: daysWithData ? round2(records / daysWithData) : 0,
    avgSessionsPerActiveDay: daysWithData ? round2(sessions / daysWithData) : 0,
    avgPuffsPerActiveDay: daysWithData ? round2(puffs / daysWithData) : 0,
    avgPuffsPerSession: sessions ? round2(puffs / sessions) : null,
    avgLastPuffS: spanN ? Math.round(lastSum / spanN) : null,
    avgFirstPuffS: spanN ? Math.round(firstSum / spanN) : null,
  };
  return { groupBy, from, to, tz, buckets: [...buckets.values()], totals, byHour, byWeekday, weekdayDays };
}
