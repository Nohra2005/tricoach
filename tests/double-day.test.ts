import { describe, expect, it } from "vitest";
import { CheckIn, DayRecord, type Plan } from "../shared/schemas";
import { checkPlan } from "../api/lib/rules";
import { emptyDay } from "../api/lib/store";
import { toCsv } from "../api/lib/export";

const base: CheckIn = { energy: 4, soreness: 2, minutes: 60, locations: ["pool", "run"], pain: null, pool_length: 25 };

describe("check-in with a second session", () => {
  it("accepts a second session and still accepts older check-ins without one", () => {
    expect(CheckIn.safeParse({ ...base, second: { minutes: 45, locations: ["run"] } }).success).toBe(true);
    expect(CheckIn.safeParse(base).success).toBe(true);
    expect(CheckIn.safeParse({ ...base, second: null }).success).toBe(true);
  });
  it("rejects a second session with no time or no place", () => {
    expect(CheckIn.safeParse({ ...base, second: { minutes: 0, locations: ["run"] } }).success).toBe(false);
    expect(CheckIn.safeParse({ ...base, second: { minutes: 45, locations: [] } }).success).toBe(false);
  });
});

describe("second session rules", () => {
  const second = { ...base, minutes: 45, locations: ["run"] as ("run")[], second: null };
  const run = (intensity: Plan["intensity"]): Plan => ({
    sport: "run",
    title: "Easy run",
    total_minutes: 40,
    intensity,
    steps: [{ label: "Run", minutes: 40, distance_m: null, target: "Z2", target_spec: { kind: "hr_zone", low: 2, high: 2 }, reps: null, rest_seconds: null, notes: null }],
    why: "x",
    easier_option: "y",
    warnings: [],
  });
  const ctx = (first: string) => ({ date: "2026-12-22", checkin: second, hardDates: [], maxHardPerWeek: 2, firstToday: { sport: "swim", intensity: first } });
  it("never allows a hard second session", () => {
    expect(checkPlan(run("hard"), ctx("easy")).join(" ")).toContain("must not be hard");
  });
  it("needs an easy second session after a moderate or hard first one", () => {
    expect(checkPlan(run("moderate"), ctx("hard")).join(" ")).toContain("second session must be easy or recovery");
    expect(checkPlan(run("moderate"), ctx("moderate")).join(" ")).toContain("second session must be easy or recovery");
    expect(checkPlan(run("easy"), ctx("hard"))).toEqual([]);
    expect(checkPlan(run("moderate"), ctx("easy"))).toEqual([]);
  });
  it("applies none of this to a normal single-session day", () => {
    expect(checkPlan(run("moderate"), { date: "2026-12-22", checkin: second, hardDates: [], maxHardPerWeek: 2 })).toEqual([]);
  });
});

describe("day record and export", () => {
  it("keeps the second session and writes it to the CSV", () => {
    const d = emptyDay("2026-12-22");
    const plan = { sport: "run" as const, title: "Easy run", total_minutes: 40, intensity: "easy" as const, steps: [], why: "x", easier_option: "y", warnings: [] };
    const full = { ...d, plan, plan2: { ...plan, sport: "swim" as const, title: "Evening swim" } };
    expect(DayRecord.safeParse(full).success).toBe(true);
    const csv = toCsv([DayRecord.parse(full)]);
    expect(csv.split("\r\n")[0]).toContain("session2_title");
    expect(csv).toContain("Evening swim");
  });
});
