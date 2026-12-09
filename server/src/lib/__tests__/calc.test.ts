import { describe, expect, it, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATABASE_PATH = path.join(mkdtempSync(path.join(os.tmpdir(), "iqos-calc-")), "test.sqlite3");
const { computeStats } = await import("../stats");
const { localDayRangeUtc, addDays, todayKey, localMidnightUtc, DISPLAY_TZ } = await import("../time");
const { ensureDevice } = await import("../ingest");
const { getSqlite } = await import("@/db");
const queries = await import("../queries");
const { shortTermStats } = await import("../shortterm");

const TZ = "Europe/Prague";
const row = (ts: string, puffs: number | null, serial = "A", suspect = 0) => ({ serial, timestampUtc: ts, puffCount: puffs, clockSuspect: suspect });

describe("computeStats: local days across DST", () => {
  it("puts records into the right Prague day on 2026-03-29 and 2026-10-25", () => {
    const rows = [
      row("2026-03-28T22:30:00+00:00", 10), // 23:30 CET on 28 March
      row("2026-03-28T23:30:00+00:00", 10), // 00:30 CET on 29 March
      row("2026-03-29T21:59:00+00:00", 10), // 23:59 CEST on 29 March
      row("2026-03-29T22:00:00+00:00", 10), // 00:00 CEST on 30 March
    ];
    const r = computeStats(rows, "2026-03-28", "2026-03-30", "day", TZ);
    expect(r.buckets.map((b) => b.sessions)).toEqual([1, 2, 1]);
    const f = computeStats([row("2026-10-24T22:30:00+00:00", 10), row("2026-10-25T22:59:00+00:00", 10), row("2026-10-25T23:00:00+00:00", 10)], "2026-10-25", "2026-10-26", "day", TZ);
    expect(f.buckets.map((b) => b.sessions)).toEqual([2, 1]);
    // The 23- and 25-hour days have the right UTC bounds.
    expect(localDayRangeUtc("2026-03-29", "2026-03-29", TZ)).toEqual({ startUtc: new Date("2026-03-28T23:00:00Z"), endUtcExclusive: new Date("2026-03-29T22:00:00Z") });
    expect(localDayRangeUtc("2026-10-25", "2026-10-25", TZ)).toEqual({ startUtc: new Date("2026-10-24T22:00:00Z"), endUtcExclusive: new Date("2026-10-25T23:00:00Z") });
  });
  it("hour view on the fall-back day folds the repeated 02 hour into one bucket (24 buckets)", () => {
    const r = computeStats([row("2026-10-25T00:30:00+00:00", 10), row("2026-10-25T01:30:00+00:00", 10)], "2026-10-25", "2026-10-25", "hour", TZ);
    expect(r.buckets).toHaveLength(24);
    expect(r.buckets.find((b) => b.key === "2026-10-25T02")?.sessions).toBe(2);
  });
});

describe("computeStats: denominators", () => {
  it("empty range gives zeros, never NaN", () => {
    const r = computeStats([], "2026-12-01", "2026-12-07", "day", TZ);
    expect(r.totals).toMatchObject({ sessions: 0, avgSessionsPerDay: 0, avgSessionsPerActiveDay: 0, avgPuffsPerSession: null, avgLastPuffS: null });
  });
  it("per-day averages count only days up to countTo (period still running)", () => {
    // Week Mon 7 – Sun 13 Dec 2026, today Wed 9: six sticks in three days = 2 per day, not 6/7.
    const rows = ["2026-12-07T10:00:00Z", "2026-12-07T12:00:00Z", "2026-12-08T10:00:00Z", "2026-12-08T12:00:00Z", "2026-12-09T08:00:00Z", "2026-12-09T09:00:00Z"].map((t) => row(t, 12));
    const r = computeStats(rows, "2026-12-07", "2026-12-13", "day", TZ, 1, "2026-12-09");
    expect(r.buckets).toHaveLength(7); // the chart still shows the whole week
    expect(r.totals.daysInRange).toBe(3);
    expect(r.totals.avgSessionsPerDay).toBe(2);
    expect(r.buckets.map((b) => b.days)).toEqual([1, 1, 1, 0, 0, 0, 0]);
    expect(r.weekdayDays).toEqual([1, 1, 1, 0, 0, 0, 0]);
    // Month view: 9 elapsed days, not 31.
    const m = computeStats(rows, "2026-12-01", "2026-12-31", "week", TZ, 1, "2026-12-09");
    expect(m.totals.daysInRange).toBe(9);
    expect(m.buckets.reduce((a, b) => a + b.days, 0)).toBe(9);
  });
  it("a period entirely in the future has 0 days and 0 averages", () => {
    const r = computeStats([], "2026-12-14", "2026-12-20", "day", TZ, 1, "2026-12-09");
    expect(r.totals.daysInRange).toBe(0);
    expect(r.totals.avgSessionsPerDay).toBe(0);
  });
  it("days before countFrom (before the first record ever) do not dilute the average", () => {
    const rows = [row("2026-12-01T10:00:00Z", 10), row("2026-12-02T10:00:00Z", 10)];
    const r = computeStats(rows, "2015-01-01", "2026-12-02", "month", TZ, 1, "2026-12-02", "2026-12-01");
    expect(r.totals.daysInRange).toBe(2);
    expect(r.totals.avgSessionsPerDay).toBe(1);
  });
  it("weekdayDays counts every weekday occurrence exactly", () => {
    // 2026-12-01 (Tue) .. 2026-12-10 (Thu): Tue, Wed, Thu twice, the rest once.
    const r = computeStats([], "2026-12-01", "2026-12-10", "day", TZ);
    expect(r.weekdayDays).toEqual([1, 2, 2, 2, 1, 1, 1]);
  });
});

function insert(serial: string, id: number, ts: string, puffs: number, suspect = 0) {
  getSqlite()
    .prepare(
      `INSERT INTO events (serial, event_id, timestamp_utc, status, puff_count, clock_suspect, fetched_at_utc, received_at_utc)
       VALUES (?, ?, ?, 'ok', ?, ?, ?, ?)`,
    )
    .run(serial, id, ts, puffs, suspect, ts, ts);
}
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "+00:00");

describe("DB-backed numbers", () => {
  const S = "CALCDEVICE0001";
  const today = todayKey(DISPLAY_TZ);
  const at = (day: string, hours: number) => iso(new Date(localMidnightUtc(day).getTime() + hours * 3600_000));
  beforeAll(() => {
    ensureDevice(S);
    insert(S, 1, at(today, 0.5), 10);
    insert(S, 2, at(today, 0.6), 0); // aborted heating: a record, not a stick
    insert(S, 3, at(today, 0.7), 14, 1); // suspicious clock
    insert(S, 4, at(addDays(today, -1), 12), 12);
    insert(S, 5, at(addDays(today, -40), 12), 8); // first record ever
  });
  it("overview 'today' leaves suspicious-clock records out, like the short-term stats", () => {
    const d = queries.deviceOverview(queries.getDevice(S)!);
    expect(d.today).toEqual({ records: 2, sessions: 1, puffs: 10 });
    expect(shortTermStats([S]).totals.today).toEqual({ sessions: 1, puffs: 10 });
  });
  it("statsFor: running week counts elapsed days only and compares with the same part of the previous week", () => {
    const from = addDays(today, -1);
    const to = addDays(today, 5); // period runs into the future
    const r = queries.statsFor({ serials: [S], from, to, groupBy: "day", excludeSuspect: true });
    expect(r.totals.daysInRange).toBe(2);
    expect(r.totals.sessions).toBe(2);
    expect(r.totals.avgSessionsPerDay).toBe(1);
    // previous: the 2 days starting one full period (7 days) earlier
    expect(r.previous?.daysInRange).toBe(2);
  });
  it("statsFor: 'all' preset does not divide by the years before the first record", () => {
    const r = queries.statsFor({ serials: [S], from: "2015-01-01", to: today, groupBy: "month", excludeSuspect: true });
    expect(r.totals.daysInRange).toBe(41);
    expect(r.totals.sessions).toBe(3);
  });
});
