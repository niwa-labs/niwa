// 5-field Vixie cron parser and DST-safe IANA timezone scheduler tests.

import { describe, expect, test } from "bun:test";

import { nextCronDue, nextTimeOfDayInZone, parseCron, parseTimeOfDay, validateTimeZone } from "../src/cron.ts";
import { cron, timerId } from "../src/index.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Format an epoch ms in an IANA zone as "YYYY-MM-DD HH:MM DOW" for readable assertions. */
function zonedStamp(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} ${get("weekday")}`;
}

describe("parseCron", () => {
  test("parses wildcards, lists, ranges, steps, and normalizes whitespace", () => {
    const all = parseCron("  *   *  * * *  ");
    expect(all.expr).toBe("* * * * *");
    expect(all.minutes.size).toBe(60);
    expect(all.hours.size).toBe(24);
    expect(all.doms.size).toBe(31);
    expect(all.months.size).toBe(12);
    expect(all.dows.size).toBe(7);
    expect(all.domWildcard).toBe(true);
    expect(all.dowWildcard).toBe(true);

    const parsed = parseCron("*/15 9-17/2 1,15 1-6/2 1-5");
    expect([...parsed.minutes].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
    expect([...parsed.hours].sort((a, b) => a - b)).toEqual([9, 11, 13, 15, 17]);
    expect([...parsed.doms].sort((a, b) => a - b)).toEqual([1, 15]);
    expect([...parsed.months].sort((a, b) => a - b)).toEqual([1, 3, 5]);
    expect([...parsed.dows].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.domWildcard).toBe(false);
    expect(parsed.dowWildcard).toBe(false);

    // Single value with step (`start/step` up to field max)
    const offsetStep = parseCron("5/15 20/2 25/3 10/2 4/2");
    expect([...offsetStep.minutes].sort((a, b) => a - b)).toEqual([5, 20, 35, 50]);
    expect([...offsetStep.hours].sort((a, b) => a - b)).toEqual([20, 22]);
    expect([...offsetStep.doms].sort((a, b) => a - b)).toEqual([25, 28, 31]);
    expect([...offsetStep.months].sort((a, b) => a - b)).toEqual([10, 12]);
    expect([...offsetStep.dows].sort((a, b) => a - b)).toEqual([4, 6]);
  });

  test("supports case-insensitive month names (JAN-DEC) and weekday names (SUN-SAT, 0 and 7 Sunday)", () => {
    const months = parseCron("0 0 1 JAN-DEC *");
    expect([...months.months].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    const mixedMonths = parseCron("0 0 1 jan,Mar-May,DEC *");
    expect([...mixedMonths.months].sort((a, b) => a - b)).toEqual([1, 3, 4, 5, 12]);

    const weekdays = parseCron("30 9 * * MON-FRI");
    expect([...weekdays.dows].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);

    const lowerWeekdays = parseCron("30 9 * * mon-fri");
    expect([...lowerWeekdays.dows].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);

    // Both 0 and 7 represent Sunday (normalized to 0)
    expect([...parseCron("0 0 * * 0").dows]).toEqual([0]);
    expect([...parseCron("0 0 * * 7").dows]).toEqual([0]);
    expect([...parseCron("0 0 * * SUN").dows]).toEqual([0]);
    expect([...parseCron("0 0 * * 0,7,sun").dows]).toEqual([0]);
    expect([...parseCron("0 0 * * 7-7").dows]).toEqual([0]);

    // End-of-week ranges wrapping to Sunday
    expect([...parseCron("0 0 * * FRI-SUN").dows].sort((a, b) => a - b)).toEqual([0, 5, 6]);
    expect([...parseCron("0 0 * * SAT-SUN").dows].sort((a, b) => a - b)).toEqual([0, 6]);
    expect([...parseCron("0 0 * * 5-7").dows].sort((a, b) => a - b)).toEqual([0, 5, 6]);
    expect([...parseCron("0 0 * * 0-7").dows].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect([...parseCron("0 0 * * 7/2").dows].sort((a, b) => a - b)).toEqual([0, 2, 4, 6]);
    expect([...parseCron("0 0 * * */2").dows].sort((a, b) => a - b)).toEqual([0, 2, 4, 6]);
  });

  test("cron() trigger helper builds normalized static definitions", () => {
    const plain = cron("  0   9 * * MON-FRI  ");
    expect(plain.timer).toBe(timerId("cron:0_9_*_*_MON-FRI"));
    expect(plain.def).toEqual({
      id: timerId("cron:0_9_*_*_MON-FRI"),
      cron: "0 9 * * MON-FRI",
    });

    const zoned = cron("30 18 * * 1-5", {
      id: "eod-report",
      timeZone: "Europe/Moscow",
      description: "weekday end of day",
    });
    expect(zoned.timer).toBe(timerId("eod-report"));
    expect(zoned.def).toEqual({
      id: timerId("eod-report"),
      cron: "30 18 * * 1-5",
      timeZone: "Europe/Moscow",
      description: "weekday end of day",
    });

    const defaultZoned = cron("0 8 * * *", { timeZone: "UTC" });
    expect(defaultZoned.timer).toBe(timerId("cron:0_8_*_*_*@UTC"));
  });

  test("rejects malformed expressions, out-of-range numbers, invalid steps, and reversed ranges", () => {
    expect(() => parseCron(123 as unknown as string)).toThrow(TypeError);
    for (const bad of [
      "",
      "   ",
      "* * * *",
      "* * * * * *",
      "60 * * * *",
      "-1 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * 32 * *",
      "* * * 0 *",
      "* * * 13 *",
      "* * * * 8",
      "*/0 * * * *",
      "*/-2 * * * *",
      "*/abc * * * *",
      "1-10/0 * * * *",
      "*/2/3 * * * *",
      "/5 * * * *",
      "1,,2 * * * *",
      ",1 * * * *",
      "1, * * * *",
      "1- * * * *",
      "-5 * * * *",
      "1-2-3 * * * *",
      "10-5 * * * *",
      "* * * DEC-JAN *",
      "* * * * FRI-MON",
      "* * * * 7-5",
      "* * * FOO *",
      "* * * * FUNDAY",
      "abc * * * *",
    ]) {
      expect(() => parseCron(bad), `expected "${bad}" to fail`).toThrow(RangeError);
    }
  });
});

describe("Vixie DOM + DOW union semantics", () => {
  test("matches only DOM when DOW is wildcard", () => {
    const start = Date.UTC(2024, 0, 1, 0, 0, 0); // 2024-01-01 Mon
    const due1 = nextCronDue("0 9 15 * *", start, "UTC");
    expect(due1).toBe(Date.UTC(2024, 0, 15, 9, 0, 0));
    const due2 = nextCronDue("0 9 15 * *", due1!, "UTC");
    expect(due2).toBe(Date.UTC(2024, 1, 15, 9, 0, 0));
  });

  test("matches only DOW when DOM is wildcard", () => {
    const start = Date.UTC(2024, 0, 1, 10, 0, 0); // 2024-01-01 Mon 10:00
    const due1 = nextCronDue("0 9 * * MON", start, "UTC");
    expect(due1).toBe(Date.UTC(2024, 0, 8, 9, 0, 0)); // next Monday
    const due2 = nextCronDue("0 9 * * MON", due1!, "UTC");
    expect(due2).toBe(Date.UTC(2024, 0, 15, 9, 0, 0));
  });

  test("matches EITHER DOM or DOW when both are restricted (union, not intersection)", () => {
    // 2024-01-12 is Friday; 2024-01-13 is Saturday; 2024-01-19 is Friday.
    // "0 9 13 * FRI" must fire on Fri Jan 12 (DOW), Sat Jan 13 (DOM), and Fri Jan 19 (DOW).
    const start = Date.UTC(2024, 0, 12, 0, 0, 0);
    const hit1 = nextCronDue("0 9 13 * FRI", start, "UTC");
    expect(hit1).toBe(Date.UTC(2024, 0, 12, 9, 0, 0));
    const hit2 = nextCronDue("0 9 13 * FRI", hit1!, "UTC");
    expect(hit2).toBe(Date.UTC(2024, 0, 13, 9, 0, 0));
    const hit3 = nextCronDue("0 9 13 * FRI", hit2!, "UTC");
    expect(hit3).toBe(Date.UTC(2024, 0, 19, 9, 0, 0));
  });

  test("handles impossible calendar dates and leap day (Feb 29)", () => {
    const start = Date.UTC(2024, 0, 1, 0, 0, 0);
    // Feb 30, Feb 31, Apr 31 never exist
    expect(nextCronDue("0 0 30 2 *", start, "UTC")).toBeUndefined();
    expect(nextCronDue("0 0 31 2 *", start, "UTC")).toBeUndefined();
    expect(nextCronDue("0 0 31 4 *", start, "UTC")).toBeUndefined();

    // Feb 29 exists in leap years (2024 -> next is 2028, within 5-year search window)
    const leap2024 = nextCronDue("15 12 29 2 *", start, "UTC");
    expect(leap2024).toBe(Date.UTC(2024, 1, 29, 12, 15, 0));
    const leap2028 = nextCronDue("15 12 29 2 *", leap2024!, "UTC");
    expect(leap2028).toBe(Date.UTC(2028, 1, 29, 12, 15, 0));
  });
});

describe("IANA timezone & DST transitions", () => {
  test("evaluates strictly > afterMs in UTC and Europe/Moscow", () => {
    const exact = Date.UTC(2024, 5, 10, 6, 0, 0, 0); // 09:00 Europe/Moscow (UTC+3)
    // Exact timestamp must advance to the next occurrence (not re-return `exact`)
    expect(nextCronDue("0 9 * * *", exact, "Europe/Moscow")).toBe(Date.UTC(2024, 5, 11, 6, 0, 0));
    // 1ms before 09:00 MSK matches 09:00 MSK today
    expect(nextCronDue("0 9 * * *", exact - 1, "Europe/Moscow")).toBe(exact);
    // 1ms after 09:00 MSK advances to tomorrow
    expect(nextCronDue("0 9 * * *", exact + 1, "Europe/Moscow")).toBe(Date.UTC(2024, 5, 11, 6, 0, 0));

    // Europe/Moscow has no DST: summer and winter are both UTC+3
    expect(nextCronDue("30 9 * * *", Date.UTC(2024, 0, 15, 0, 0, 0), "Europe/Moscow")).toBe(
      Date.UTC(2024, 0, 15, 6, 30, 0),
    );
    expect(nextCronDue("30 9 * * *", Date.UTC(2024, 6, 15, 0, 0, 0), "Europe/Moscow")).toBe(
      Date.UTC(2024, 6, 15, 6, 30, 0),
    );
  });

  test("America/New_York spring-forward DST transition (2024-03-10 02:00 EST -> 03:00 EDT)", () => {
    // 2024-03-10 01:00 EST = 06:00 UTC
    const beforeJump = Date.UTC(2024, 2, 10, 6, 0, 0);
    expect(zonedStamp(beforeJump, "America/New_York")).toBe("2024-03-10 01:00 Sun");

    // 02:30 does not exist on 2024-03-10 -> cron skips to next day 2024-03-11 02:30 EDT (06:30 UTC)
    const skipped = nextCronDue("30 2 * * *", beforeJump, "America/New_York");
    expect(skipped).toBe(Date.UTC(2024, 2, 11, 6, 30, 0));
    expect(zonedStamp(skipped!, "America/New_York")).toBe("2024-03-11 02:30 Mon");

    // 03:00 exists immediately after 01:59 EST -> 07:00 UTC (only 1 real hour after 01:00 EST)
    const threeAm = nextCronDue("0 3 * * *", beforeJump, "America/New_York");
    expect(threeAm).toBe(Date.UTC(2024, 2, 10, 7, 0, 0));
    expect(threeAm! - beforeJump).toBe(1 * HOUR_MS);
    expect(zonedStamp(threeAm!, "America/New_York")).toBe("2024-03-10 03:00 Sun");

    // Every 30 minutes jumps cleanly from 01:30 EST (06:30Z) to 03:00 EDT (07:00Z)
    const oneThirty = Date.UTC(2024, 2, 10, 6, 30, 0);
    const nextHalfHour = nextCronDue("*/30 * * * *", oneThirty, "America/New_York");
    expect(nextHalfHour).toBe(Date.UTC(2024, 2, 10, 7, 0, 0));
    expect(nextHalfHour! - oneThirty).toBe(30 * MINUTE_MS);
  });

  test("America/New_York fall-back DST transition (2024-11-03 02:00 EDT -> 01:00 EST)", () => {
    // 2024-11-03 00:00 EDT = 04:00 UTC
    const midnight = Date.UTC(2024, 10, 3, 4, 0, 0);
    expect(zonedStamp(midnight, "America/New_York")).toBe("2024-11-03 00:00 Sun");

    // 01:30 occurs twice: first in EDT (05:30Z), then again in EST (06:30Z), then next day (06:30Z)
    const first = nextCronDue("30 1 * * *", midnight, "America/New_York");
    expect(first).toBe(Date.UTC(2024, 10, 3, 5, 30, 0));
    expect(zonedStamp(first!, "America/New_York")).toBe("2024-11-03 01:30 Sun");

    const repeated = nextCronDue("30 1 * * *", first!, "America/New_York");
    expect(repeated).toBe(Date.UTC(2024, 10, 3, 6, 30, 0));
    expect(repeated! - first!).toBe(1 * HOUR_MS);
    expect(zonedStamp(repeated!, "America/New_York")).toBe("2024-11-03 01:30 Sun");

    const nextDay = nextCronDue("30 1 * * *", repeated!, "America/New_York");
    expect(nextDay).toBe(Date.UTC(2024, 10, 4, 6, 30, 0));
    expect(nextDay! - repeated!).toBe(DAY_MS);
    expect(zonedStamp(nextDay!, "America/New_York")).toBe("2024-11-04 01:30 Mon");

    // 02:00 happens 2 real hours after 01:00 EDT (05:00Z -> 07:00Z)
    const oneEdt = Date.UTC(2024, 10, 3, 5, 0, 0);
    const twoEst = nextCronDue("0 2 * * *", oneEdt, "America/New_York");
    expect(twoEst).toBe(Date.UTC(2024, 10, 3, 7, 0, 0));
    expect(twoEst! - oneEdt).toBe(2 * HOUR_MS);
  });
});

describe("nextTimeOfDayInZone", () => {
  test("computes next daily occurrence in explicit IANA timeZone including DST transitions", () => {
    // Normal day in Europe/Moscow (UTC+3)
    const mskMorning = Date.UTC(2024, 5, 10, 5, 59, 59); // 08:59:59 MSK
    expect(nextTimeOfDayInZone("09:00", mskMorning, "Europe/Moscow")).toBe(Date.UTC(2024, 5, 10, 6, 0, 0));
    // Strictly > fromMs: exact match moves to tomorrow
    expect(nextTimeOfDayInZone("09:00", Date.UTC(2024, 5, 10, 6, 0, 0), "Europe/Moscow")).toBe(
      Date.UTC(2024, 5, 11, 6, 0, 0),
    );

    // America/New_York spring-forward (2024-03-10): 02:30 gap shifts forward to 03:30 EDT (07:30Z),
    // and next day returns to 02:30 EDT (06:30Z).
    const beforeSpring = Date.UTC(2024, 2, 10, 5, 0, 0); // 00:00 EST
    const springDue = nextTimeOfDayInZone("02:30", beforeSpring, "America/New_York");
    expect(springDue).toBe(Date.UTC(2024, 2, 10, 7, 30, 0));
    expect(zonedStamp(springDue, "America/New_York")).toBe("2024-03-10 03:30 Sun");
    const dayAfterSpring = nextTimeOfDayInZone("02:30", springDue, "America/New_York");
    expect(dayAfterSpring).toBe(Date.UTC(2024, 2, 11, 6, 30, 0));
    expect(zonedStamp(dayAfterSpring, "America/New_York")).toBe("2024-03-11 02:30 Mon");

    // America/New_York fall-back (2024-11-03): 01:30 resolves to earliest occurrence (01:30 EDT = 05:30Z),
    // and calling again at 05:30Z advances to tomorrow (fires ONCE per calendar day, no duplicate).
    const beforeFall = Date.UTC(2024, 10, 3, 4, 0, 0); // 00:00 EDT
    const fallDue = nextTimeOfDayInZone("01:30", beforeFall, "America/New_York");
    expect(fallDue).toBe(Date.UTC(2024, 10, 3, 5, 30, 0));
    const dayAfterFall = nextTimeOfDayInZone("01:30", fallDue, "America/New_York");
    expect(dayAfterFall).toBe(Date.UTC(2024, 10, 4, 6, 30, 0));
    expect(zonedStamp(dayAfterFall, "America/New_York")).toBe("2024-11-04 01:30 Mon");
  });

  test("falls back to host local time when timeZone is omitted", () => {
    const start = new Date(2024, 0, 15, 8, 0, 0, 0).getTime();
    expect(nextTimeOfDayInZone("09:30", start)).toBe(new Date(2024, 0, 15, 9, 30, 0, 0).getTime());

    const atTarget = new Date(2024, 0, 15, 9, 30, 0, 0).getTime();
    expect(nextTimeOfDayInZone("09:30", atTarget)).toBe(new Date(2024, 0, 16, 9, 30, 0, 0).getTime());

    const afterTarget = new Date(2024, 0, 15, 22, 0, 0, 0).getTime();
    expect(nextTimeOfDayInZone("09:30", afterTarget)).toBe(new Date(2024, 0, 16, 9, 30, 0, 0).getTime());
  });
});

describe("validation failures", () => {
  test("validateTimeZone rejects unknown, empty, and whitespace-padded zones", () => {
    expect(validateTimeZone("UTC")).toBe("UTC");
    expect(validateTimeZone("Europe/Moscow")).toBe("Europe/Moscow");
    expect(validateTimeZone("America/New_York")).toBe("America/New_York");

    for (const bad of ["", "   ", " UTC", "UTC ", "Mars/Olympus", "Not/A_Zone", "Etc/GMT+99"]) {
      expect(() => validateTimeZone(bad), `expected tz "${bad}" to fail`).toThrow(RangeError);
    }
    expect(() => validateTimeZone(null as unknown as string)).toThrow(RangeError);
    expect(() => nextCronDue("0 9 * * *", Date.UTC(2024, 0, 1), "Mars/Olympus")).toThrow(RangeError);
    expect(() => nextTimeOfDayInZone("09:00", Date.UTC(2024, 0, 1), "Mars/Olympus")).toThrow(RangeError);
  });

  test("parseTimeOfDay and non-finite timestamps throw TypeError", () => {
    expect(parseTimeOfDay("00:00")).toBe("00:00");
    expect(parseTimeOfDay("23:59")).toBe("23:59");
    for (const bad of ["", "9:00", "24:00", "12:60", "ab:cd", "09:00:00"]) {
      expect(() => parseTimeOfDay(bad), `expected time "${bad}" to fail`).toThrow(TypeError);
    }
    expect(() => nextCronDue("* * * * *", Number.NaN, "UTC")).toThrow(TypeError);
    expect(() => nextCronDue("* * * * *", Number.POSITIVE_INFINITY, "UTC")).toThrow(TypeError);
    expect(() => nextTimeOfDayInZone("09:00", Number.NaN, "UTC")).toThrow(TypeError);
  });
});
