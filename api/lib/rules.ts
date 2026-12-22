// Hard checks on the model's plan. A violation triggers one retry with the reasons; if the
// second plan also fails, the user sees the error instead of a plan.
import type { CheckIn, Location, Plan } from "../../shared/schemas";
import { addDays } from "./dates";
import { RESERVE_LOAD, RESERVE_MINUTES, estimateLoad, type Intensity, type LoadBudget } from "./load";

const NEEDS: Record<Plan["sport"], Location[][]> = {
  // each inner array is "one of"; all inner arrays must be satisfied
  swim: [["pool"]],
  bike: [["indoor_trainer", "outdoor_bike"]],
  run: [["run"]],
  brick: [["indoor_trainer", "outdoor_bike"], ["run"]],
  strength: [["gym"]],
  mobility: [],
  rest: [],
};

export interface RuleContext {
  date: string;
  checkin: CheckIn;
  hardDates: string[]; // days before today that counted as hard
  maxHardPerWeek: number;
  // From Settings > Preferences (optional so older callers and tests still work)
  // The athlete's measured CSS in seconds per 100 m, when there is one
  swimCssSecs?: number | null;
  // Set when the athlete ticked several sports: this is one session of the day. See load.ts.
  day?: {
    earlier: { sport: string; intensity: Intensity; minutes: number }[]; // sessions already written today
    remainingAfter: number; // sessions still to write after this one
    mustBeSport: Plan["sport"] | null; // the sport this session is for
    allowTwoHard: boolean;
    budget: LoadBudget;
  };
  prefs?: {
    strength: boolean;
    maxSessions: { swim: number | null; bike: number | null; run: number | null };
    oneSidedBreathing: boolean;
    noSports: ("swim" | "bike" | "run")[]; // "change this week only"
    sessionsLast6Days: { swim: number; bike: number; run: number };
    runTargets?: "hr" | "pace";
  };
}

export function stepMinutes(plan: Plan): number | null {
  let total = 0;
  for (const s of plan.steps) {
    if (s.minutes === null) return null; // distance-based steps cannot be summed
    total += s.minutes * (s.reps ?? 1);
  }
  return total;
}

export function checkPlan(plan: Plan, ctx: RuleContext): string[] {
  const v: string[] = [];
  const { checkin } = ctx;

  for (const anyOf of NEEDS[plan.sport]) {
    if (!anyOf.some((loc) => checkin.locations.includes(loc))) {
      v.push(`Sport "${plan.sport}" needs one of [${anyOf.join(", ")}], but today's locations are [${checkin.locations.join(", ")}].`);
    }
  }

  const day = ctx.day;
  const earlierMinutes = day ? day.earlier.reduce((a, e) => a + e.minutes, 0) : 0;
  const reserve = day ? RESERVE_MINUTES * day.remainingAfter : 0;
  const minutesLeft = checkin.minutes - earlierMinutes - reserve;
  if (plan.total_minutes > minutesLeft) {
    v.push(
      day && (day.earlier.length > 0 || day.remainingAfter > 0)
        ? `This session may use at most ${Math.max(0, minutesLeft)} minutes: ${checkin.minutes} are available today, ${earlierMinutes} are used by earlier sessions and ${reserve} are kept for the sessions still to write.`
        : `total_minutes is ${plan.total_minutes} but only ${checkin.minutes} minutes are available.`,
    );
  }
  if (plan.total_minutes < 0) v.push("total_minutes cannot be negative.");

  const summed = stepMinutes(plan);
  if (summed !== null && summed > plan.total_minutes * 1.15 + 5) {
    v.push(`The steps add up to ${summed} minutes, more than total_minutes (${plan.total_minutes}).`);
  }

  for (const [i, s] of plan.steps.entries()) {
    const t = s.target_spec;
    if (t.kind !== "none") {
      const name = `Step ${i + 1} target_spec (${t.kind})`;
      if (t.low === null || t.high === null) v.push(`${name} needs both low and high.`);
      else if (t.low > t.high) v.push(`${name} has low greater than high.`);
      else {
        const [min, max] =
          t.kind === "hr_zone" ? [1, 7] : t.kind === "power_pct_ftp" ? [30, 200] : t.kind === "rpe" ? [1, 10] : plan.sport === "swim" ? [50, 240] : [150, 720];
        if (t.low < min || t.high > max) v.push(`${name} must be between ${min} and ${max}.`);
      }
      if (t.kind === "power_pct_ftp" && plan.sport !== "bike" && plan.sport !== "brick") v.push(`${name}: power targets are for bike steps only.`);
      if (t.kind === "pace" && plan.sport === "bike") v.push(`${name}: use power or HR for bike steps, not pace.`);
    }
    if (s.minutes !== null && s.distance_m !== null) v.push(`Step ${i + 1} has both minutes and distance_m; use one.`);
    if (s.minutes === null && s.distance_m === null && plan.sport !== "rest") {
      v.push(`Step ${i + 1} ("${s.label}") has neither minutes nor distance_m.`);
    }
  }

  if (plan.sport === "rest" && plan.intensity !== "rest") v.push('A rest day must have intensity "rest".');
  if (plan.intensity === "rest" && plan.sport !== "rest" && plan.sport !== "mobility") {
    v.push('Intensity "rest" is only for sport "rest" or "mobility".');
  }

  if (checkin.pain && !["rest", "recovery"].includes(plan.intensity)) {
    v.push(`The athlete reported pain or illness ("${checkin.pain}"); intensity must be rest or recovery, not ${plan.intensity}.`);
  }

  if (plan.intensity === "hard") {
    const yesterday = addDays(ctx.date, -1);
    if (ctx.hardDates.includes(yesterday)) v.push("Yesterday was a hard day; no hard session on consecutive days.");
    const weekStart = addDays(ctx.date, -6);
    const hardInWindow = new Set(ctx.hardDates.filter((d) => d >= weekStart && d < ctx.date)).size;
    if (hardInWindow + 1 > ctx.maxHardPerWeek) {
      v.push(`There are already ${hardInWindow} hard days in the last 7 days; the limit is ${ctx.maxHardPerWeek}.`);
    }
  }

  const p = ctx.prefs;
  if (p) {
    if (plan.sport === "strength" && !p.strength) v.push("The athlete has strength sessions turned off.");
    const counted = (plan.sport === "brick" ? ["bike", "run"] : [plan.sport]).filter(
      (x): x is "swim" | "bike" | "run" => x === "swim" || x === "bike" || x === "run",
    );
    for (const sp of counted) {
      if (p.noSports.includes(sp)) v.push(`The athlete can't do ${sp} this week (change this week only).`);
      const max = p.maxSessions[sp];
      if (max !== null && p.sessionsLast6Days[sp] + 1 > max) {
        v.push(`That would be ${p.sessionsLast6Days[sp] + 1} ${sp} sessions in 7 days; the athlete's limit is ${max}.`);
      }
    }
    // Run targets follow the athlete's choice: heart rate zones, or pace. Open steps
    // (RPE, none) are always allowed, for strides or a free warm-up.
    if (p.runTargets && (plan.sport === "run" || plan.sport === "brick")) {
      const wrong = p.runTargets === "hr" ? "pace" : "hr_zone";
      const runSteps = plan.sport === "run" ? plan.steps : plan.steps.filter((s) => /run/i.test(s.label));
      if (runSteps.some((s) => s.target_spec?.kind === wrong)) {
        v.push(
          p.runTargets === "hr"
            ? 'The athlete wants heart rate targets on runs: use target_spec kind "hr_zone" (or "rpe"/"none"), not "pace".'
            : 'The athlete wants pace targets on runs: use target_spec kind "pace" (or "rpe"/"none"), not "hr_zone".',
        );
      }
    }
    if (p.oneSidedBreathing && plan.sport === "swim") {
      const text = [plan.title, plan.why, plan.easier_option, ...plan.warnings, ...plan.steps.flatMap((s) => [s.label, s.target, s.notes ?? ""])].join(" ");
      if (/bilateral|both sides|every (3|three|5|five) strokes|alternate (breathing|sides)/i.test(text)) {
        v.push("The athlete keeps one-sided breathing: never ask for bilateral or alternate-side breathing, in any set.");
      }
    }
  }

  // A day with several sports: one session per ticked sport, balanced, inside the load caps.
  if (day) {
    if (day.mustBeSport) {
      const ok = plan.sport === day.mustBeSport || (day.mustBeSport === "strength" && plan.sport === "mobility");
      if (!ok) v.push(`This session must be ${day.mustBeSport} (the athlete ticked it), not ${plan.sport}.`);
    }
    const above = (i: Intensity) => i === "moderate" || i === "hard";
    const aboveBefore = day.earlier.filter((e) => above(e.intensity)).length;
    const hardBefore = day.earlier.filter((e) => e.intensity === "hard").length;
    if (!day.allowTwoHard && above(plan.intensity) && aboveBefore > 0) {
      v.push("Only one session of the day may be moderate or hard, because the athlete did not ask for a double hard day. Make this one easy or recovery.");
    }
    if (day.allowTwoHard && plan.intensity === "hard" && hardBefore >= 2) v.push("No more than two hard sessions in one day.");

    const used = day.earlier.reduce((a, e) => a + estimateLoad(e.minutes, e.intensity), 0);
    const load = estimateLoad(plan.total_minutes, plan.intensity);
    const b = day.budget;
    if (b.dayCap !== null) {
      const room = b.dayCap - used - RESERVE_LOAD * day.remainingAfter;
      if (load > room) {
        v.push(
          `Estimated load ${load} (minutes / 60 x IF squared x 100) is more than the ${Math.max(0, room)} left of today's cap of ${b.dayCap}` +
            ` (${day.earlier.length > 0 ? `${used} used by earlier sessions, ` : ""}cap = ${b.tired ? "0.8 x " : ""}${(b.dayCap / (b.ctl ?? 1)).toFixed(1)} x the athlete's fitness of ${Math.round(b.ctl ?? 0)}). Make this session shorter or easier.`,
        );
      }
    }
    if (b.weekCap !== null && b.weekSoFar + used + load > b.weekCap) {
      v.push(`The week would reach a load of ${b.weekSoFar + used + load}, above the weekly cap of ${b.weekCap} (1.4 x a typical week for this athlete). Make this session shorter or easier.`);
    }
  }

  // Swim paces must come from the CSS-based zones: not faster than the sprint zone starts
  // (about 107% of CSS speed). The recovery zone is open ("slower than 2:18"), so slow warm-up
  // and cool-down paces are fine up to about 60% of CSS speed (a CSS of 2:00 allows 3:20).
  const css = ctx.swimCssSecs;
  if (css && (plan.sport === "swim" || plan.sport === "brick")) {
    const fastest = css / 1.12;
    const slowest = css / 0.6;
    for (const st of plan.steps) {
      const t = st.target_spec;
      if (t?.kind !== "pace" || t.low === null || t.high === null) continue;
      if (st.label && /run/i.test(st.label) && plan.sport === "brick") continue;
      if (t.low < fastest || t.high > slowest) {
        const f = (x: number) => `${Math.floor(x / 60)}:${String(Math.round(x % 60)).padStart(2, "0")}`;
        v.push(
          `Swim pace ${f(t.low)} to ${f(t.high)}/100m is outside what fits the athlete's CSS of ${f(css)}/100m. Use paces from the swim zones in athlete_thresholds_and_zones.swim.work_zones (between ${f(fastest)} and ${f(slowest)}/100m).`,
        );
        break;
      }
    }
  }

  if (!plan.why.trim()) v.push('"why" is empty.');
  return v;
}

// Style rule from the coaching brief: no em dashes. Fixed in place rather than
// spending a retry on punctuation.
export function tidyText(plan: Plan): Plan {
  const fix = (s: string) => s.replace(/\s*—\s*/g, ", ").replace(/\s*–\s*/g, " to ");
  return {
    ...plan,
    title: fix(plan.title),
    why: fix(plan.why),
    easier_option: fix(plan.easier_option),
    warnings: plan.warnings.map(fix),
    steps: plan.steps.map((s) => ({
      ...s,
      label: fix(s.label),
      target: fix(s.target),
      notes: s.notes === null ? null : fix(s.notes),
    })),
  };
}
