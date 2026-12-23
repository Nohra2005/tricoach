import { describe, expect, it } from "vitest";
import { CheckIn, DayRecord, type Plan } from "../shared/schemas";
import { checkPlan, overLimit } from "../api/lib/rules";
import { clampTargets } from "../api/lib/generator";
import { emptyDay } from "../api/lib/store";
import { toCsv } from "../api/lib/export";
import { estimateLoad, explainViolation, loadBudget, sportsToday } from "../api/lib/load";

const base: CheckIn = { energy: 4, soreness: 2, minutes: 120, locations: ["pool", "run"], pain: null, pool_length: 25 };

const plan = (sport: Plan["sport"], intensity: Plan["intensity"], minutes: number): Plan => ({
  sport,
  title: `${intensity} ${sport}`,
  total_minutes: minutes,
  intensity,
  steps: [{ label: "Main", minutes, distance_m: null, target: "Z2", target_spec: { kind: "hr_zone", low: 2, high: 2 }, reps: null, rest_seconds: null, notes: null }],
  why: "x",
  easier_option: "y",
  warnings: [],
});

describe("sports ticked in the check-in", () => {
  it("makes one session per sport, in order, with the bike counted once", () => {
    expect(sportsToday(["pool", "run"], true)).toEqual(["swim", "run"]);
    expect(sportsToday(["run", "indoor_trainer", "outdoor_bike", "pool"], true)).toEqual(["swim", "bike", "run"]);
    expect(sportsToday(["gym", "run"], true)).toEqual(["run", "strength"]);
    expect(sportsToday(["gym"], false)).toEqual(["mobility"]);
    expect(sportsToday(["none"], true)).toEqual([]);
  });
  it("accepts the double-hard choice and older check-ins without it", () => {
    expect(CheckIn.safeParse({ ...base, allow_two_hard: true }).success).toBe(true);
    expect(CheckIn.safeParse(base).success).toBe(true);
  });
});

describe("load numbers", () => {
  it("estimates load like TSS: an hour at threshold is about 100", () => {
    expect(estimateLoad(60, "hard")).toBe(90);
    expect(estimateLoad(60, "easy")).toBe(46);
    expect(estimateLoad(0, "hard")).toBe(0);
    expect(estimateLoad(60, "rest")).toBe(0);
  });
  it("scales the caps with the athlete's fitness, and lowers them when tired or on a multi-sport day", () => {
    const one = loadBudget({ ctl: 50, tsb: 0, weekSoFar: 0, sessions: 1, allowTwoHard: false });
    const two = loadBudget({ ctl: 50, tsb: 0, weekSoFar: 0, sessions: 2, allowTwoHard: false });
    const tired = loadBudget({ ctl: 50, tsb: -25, weekSoFar: 0, sessions: 2, allowTwoHard: false });
    const both = loadBudget({ ctl: 50, tsb: 0, weekSoFar: 0, sessions: 2, allowTwoHard: true });
    expect(one.dayCap).toBeGreaterThan(two.dayCap!);
    expect(tired.dayCap).toBeLessThan(two.dayCap!);
    expect(both.dayCap).toBeGreaterThan(two.dayCap!);
    expect(loadBudget({ ctl: 100, tsb: 0, weekSoFar: 0, sessions: 2, allowTwoHard: false }).dayCap).toBeGreaterThan(two.dayCap!);
  });
  it("has no cap when there is no fitness number", () => {
    expect(loadBudget({ ctl: null, tsb: null, weekSoFar: 0, sessions: 2, allowTwoHard: false }).dayCap).toBeNull();
  });
});

describe("rules for a day with several sports", () => {
  const budget = loadBudget({ ctl: 50, tsb: 0, weekSoFar: 100, sessions: 2, allowTwoHard: false });
  const ctx = (earlier: { sport: string; intensity: Plan["intensity"]; minutes: number }[], over: Record<string, unknown> = {}) => ({
    date: "2026-12-22",
    checkin: { ...base, locations: ["run"] as "run"[] },
    hardDates: [],
    maxHardPerWeek: 3,
    day: { earlier, remainingAfter: 0, mustBeSport: "run" as Plan["sport"], allowTwoHard: false, budget, ...over },
  });
  const swimHard = [{ sport: "swim", intensity: "hard" as const, minutes: 45 }];

  it("allows only one moderate or hard session unless the athlete asks for two", () => {
    expect(checkPlan(plan("run", "hard", 40), ctx(swimHard)).join(" ")).toContain("Only one session of the day may be moderate or hard");
    expect(checkPlan(plan("run", "moderate", 40), ctx(swimHard)).join(" ")).toContain("Only one session of the day");
    expect(checkPlan(plan("run", "easy", 40), ctx(swimHard))).toEqual([]);
    expect(checkPlan(plan("run", "hard", 30), ctx(swimHard, { allowTwoHard: true, budget: loadBudget({ ctl: 50, tsb: 0, weekSoFar: 0, sessions: 2, allowTwoHard: true }) })).join(" ")).not.toContain("Only one session");
  });
  it("makes the session the sport that was ticked", () => {
    expect(checkPlan(plan("swim", "easy", 30), ctx([], { mustBeSport: "run" })).join(" ")).toContain("must be run");
  });
  it("keeps today's total time inside the minutes the athlete has", () => {
    const v = checkPlan(plan("run", "easy", 80), ctx([{ sport: "swim", intensity: "easy", minutes: 60 }])).join(" ");
    expect(v).toContain("at most 60 minutes");
  });
  it("keeps a reserve of time for sessions still to write", () => {
    const v = checkPlan(plan("swim", "easy", 115), ctx([], { mustBeSport: "swim", remainingAfter: 1 })).join(" ");
    expect(v).toContain("at most 105 minutes");
  });
  it("asks, rather than refuses, when a day or week goes over the load limit", () => {
    const heavy = ctx([{ sport: "swim", intensity: "easy", minutes: 45 }], { allowTwoHard: true });
    expect(checkPlan(plan("run", "hard", 70), heavy)).toEqual([]);
    expect(overLimit(plan("run", "hard", 70), heavy)).toContain("daily limit");
    const full = ctx([], { budget: loadBudget({ ctl: 50, tsb: 0, weekSoFar: 460, sessions: 2, allowTwoHard: false }) });
    expect(checkPlan(plan("run", "easy", 60), full)).toEqual([]);
    expect(overLimit(plan("run", "easy", 60), full)).toBe("This session takes this week's load to 506 (your usual weekly limit is 490). Do you want it?");
    expect(overLimit(plan("run", "easy", 30), ctx([]))).toBeNull();
  });
  it("changes nothing on an ordinary one-sport day", () => {
    expect(checkPlan(plan("run", "hard", 60), { date: "2026-12-22", checkin: { ...base, locations: ["run"] }, hardDates: [], maxHardPerWeek: 3 })).toEqual([]);
  });
});

describe("day record and export", () => {
  it("keeps the extra sessions and writes them to the CSV", () => {
    const d = emptyDay("2026-12-22");
    const run = { ...plan("run", "easy", 40), steps: [] };
    const full = { ...d, plan: run, plans_extra: [{ ...run, sport: "swim" as const, title: "Evening swim" }] };
    expect(DayRecord.safeParse(full).success).toBe(true);
    const csv = toCsv([DayRecord.parse(full)]);
    expect(csv.split("\r\n")[0]).toContain("extra_sessions");
    expect(csv).toContain("Evening swim");
  });
});

describe("reasons shown to the athlete", () => {
  it("turns rule messages into plain sentences", () => {
    expect(explainViolation("This session may use at most 35 minutes: 120 are available today")).toContain("only 35 minutes remain");
    expect(explainViolation("Yesterday was a hard day; no hard session on consecutive days.")).toBe("Yesterday was a hard day, so today can't be hard.");
    expect(explainViolation("Step 1 has neither minutes nor distance_m.")).toBe("The AI could not write a usable session this time.");
  });
});

describe("targets just outside their range", () => {
  it("are corrected instead of failing the session", () => {
    const p = plan("bike", "recovery", 20);
    p.steps[0].target_spec = { kind: "power_pct_ftp", low: 0, high: 25 };
    expect(clampTargets(p).steps[0].target_spec).toEqual({ kind: "power_pct_ftp", low: 30, high: 30 });
  });
});
