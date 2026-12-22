// One generation job: gathers the data, calls the model, validates, and stores the day
// record and job status. /api/generate puts the job on a queue; worker.ts runs it.
import type { DayRecord, Metrics } from "../../shared/schemas";
import { addDays, weekday } from "./dates";
import { hardDates, loadMetrics } from "./data";
import { generatePlan, provider, type GenerateResult } from "./generator";
import { isDemo } from "./auth";
import { demoSamplePlan } from "./demo";
import { addDemoUsage, demoUsageToday } from "./store";
import { PROMPT_VERSION } from "./coach-prompt";
import { parsePace } from "./thresholds";
import { HARD_RULE } from "./intervals";
import { getDay, getSettings, listDays, now, putDay, putJob } from "./store";

// What the model needs from the thresholds, once: each sport's threshold and its zone table,
// and one set of heart rate zones (the full object repeats them for every sport).
function slimThresholds(t: Metrics["thresholds"] | null | undefined) {
  if (!t) return null;
  const sport = (s: NonNullable<Metrics["thresholds"]>["bike"]) =>
    dropNulls({
      threshold: s.threshold,
      basis: s.threshold_basis,
      missing: s.missing,
      work_zones: s.work_zones.length ? s.work_zones : null,
    });
  return {
    bike: sport(t.bike),
    run: sport(t.run),
    swim: sport(t.swim),
    heart: t.heart ? dropNulls({ max_hr: t.heart.max_hr, zones: t.heart.zones.length ? t.heart.zones : null }) : null,
  };
}

// Null fields carry no information for the model and cost tokens.
function dropNulls<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as Partial<T>;
}

function pastPlans(history: DayRecord[], date: string) {
  const from = addDays(date, -14);
  return history
    .filter((d) => d.date >= from && d.date < date && d.plan)
    .map((d) => ({
      date: d.date,
      weekday: d.weekday,
      planned: { sport: d.plan!.sport, title: d.plan!.title, intensity: d.plan!.intensity, minutes: d.plan!.total_minutes },
      feedback: d.feedback
        ? { followed: d.feedback.followed, reason: d.feedback.reason, rpe: d.feedback.rpe, feel: d.feedback.feel }
        : null,
    }));
}

// The demo shares the free Groq quota, so it is capped: per visitor per day and in total.
const DEMO_PER_VISITOR = 5;
async function demoMayUseAi(date: string, events: { type: string; at: string }[]): Promise<boolean> {
  const limit = Number(process.env.DEMO_DAILY_LIMIT ?? 40);
  const mine = events.filter((e) => e.type === "generate").length;
  return mine < DEMO_PER_VISITOR && (await demoUsageToday(date)) < limit;
}

// Runs one generation job for the current user (set by the caller with runAs).
export async function runGeneration(jobId: string, date: string): Promise<void> {
  await putJob({ id: jobId, date, status: "running", error: null });
  const started = Date.now();
  const startedAt = now();

  try {
    const [day, settings, metrics, history] = await Promise.all([getDay(date), getSettings(), loadMetrics(date), listDays()]);
    if (!day?.checkin) throw new Error("No check-in for this date");
    const { submitted_at: _, ...fullCheckin } = day.checkin;
    // The check-in describes session 1; "second" (a double day) is handled after it.
    const { second, ...checkin } = fullCheckin;
    const hard = hardDates(date, metrics, history);
    const thisWeek = settings.this_week && settings.this_week.until >= date ? settings.this_week : null;
    const from6 = addDays(date, -6);
    const sessionsLast6Days = { swim: 0, bike: 0, run: 0 };
    for (const a of metrics.activities14) {
      if (a.date >= from6 && a.date < date && a.sport !== "other") sessionsLast6Days[a.sport]++;
    }
    const { this_week: _tw, version: _v, ...preferences } = settings;

    const input = {
      date,
      weekday: weekday(date),
      // What the athlete chose. Every number (thresholds, zones, paces) is in
      // athlete_thresholds_and_zones and comes from their data.
      preferences,
      change_this_week_only: thisWeek,
      sessions_last_6_days_by_sport: sessionsLast6Days,
      readiness: {
        today: metrics.today,
        baselines_prior_days: metrics.baselines,
        flags: metrics.flags.map((f) => f.rule),
        flag_rule: metrics.flag_rule,
        latest_values_if_today_missing: metrics.latest ?? null,
        form_note: "tsb = ctl - atl (fitness minus fatigue); negative means fatigued",
      },
      athlete_thresholds_and_zones: slimThresholds(metrics.thresholds),
      typical_last_6_weeks: metrics.typical ?? null,
      // Only the sentences: "Z2 Easy, 136 to 150 bpm: about 5:58 to 5:46/km"
      run_pace_at_heart_rate: metrics.run_pace_at_hr ? { runs: metrics.run_pace_at_hr.runs, zones: metrics.run_pace_at_hr.zones.map((z) => z.text) } : null,
      last_7_days_by_sport: metrics.last7,
      sessions_last_14_days: metrics.activities14.map(({ id: _id, start_local: _s, ...a }) => dropNulls(a)),
      hard_days_last_14: hard,
      hard_rule: HARD_RULE,
      previous_plans_last_14_days: pastPlans(history, date),
      checkin,
      ...(second ? { double_day: { session: 1, of: 2, second_session_later_today: { minutes: second.minutes, locations: second.locations } } } : {}),
    };

    const cssText = metrics.thresholds?.swim.threshold ?? null;
    const ctx = {
      date,
      checkin,
      hardDates: hard,
      maxHardPerWeek: settings.max_hard_per_week,
      swimCssSecs: cssText ? parsePace(cssText) : null,
      prefs: {
        strength: settings.strength,
        maxSessions: settings.max_sessions,
        oneSidedBreathing: settings.one_sided_breathing,
        noSports: thisWeek?.no_sports ?? [],
        sessionsLast6Days,
        runTargets: settings.run_targets,
      },
    };
    let result: GenerateResult;
    let usedSample = false;
    if (isDemo() && !(await demoMayUseAi(date, day.events))) {
      // Public demo over its daily AI budget: a labelled fixed sample instead.
      usedSample = true;
      result = { plan: demoSamplePlan(checkin), error: null, attempts: [{ ok: true, error: null, raw: null }], answeredBy: "demo-sample", inputTokens: 0, outputTokens: 0 };
    } else {
      if (isDemo()) await addDemoUsage(date);
      result = await generatePlan(input, ctx);
    }

    const finishedAt = now();
    day.metrics = metrics;
    day.generation = {
      provider: usedSample ? "demo-sample" : provider().name,
      model: usedSample ? "demo-sample" : provider().model(),
      answered_by: result.answeredBy,
      prompt_version: PROMPT_VERSION,
      started_at: startedAt,
      finished_at: finishedAt,
      latency_ms: Date.now() - started,
      input_tokens: result.inputTokens,
      output_tokens: result.outputTokens,
      attempts: result.attempts,
      input,
    };
    let jobError = result.error;
    if (result.plan) {
      if (day.plan) day.previous_plans.push({ plan: day.plan, replaced_at: finishedAt });
      day.plan = result.plan;
      day.events.push({ at: finishedAt, type: "generate", detail: `${result.attempts.length} attempt(s)` });
    } else {
      day.events.push({ at: finishedAt, type: "generate_failed", detail: result.error });
    }

    if (result.plan && second) {
      // Double day: the second session is written knowing the first one.
      const first = result.plan;
      const checkin2 = {
        ...checkin,
        minutes: second.minutes,
        locations: second.locations,
        pool_length: second.locations.includes("pool") ? (checkin.pool_length ?? null) : null,
      };
      const counted = (first.sport === "brick" ? ["bike", "run"] : [first.sport]).filter((x): x is "swim" | "bike" | "run" => x === "swim" || x === "bike" || x === "run");
      const sessions2 = { ...sessionsLast6Days };
      for (const x of counted) sessions2[x]++;
      const input2 = {
        ...input,
        checkin: checkin2,
        double_day: { session: 2, of: 2, first_session_today: { sport: first.sport, title: first.title, intensity: first.intensity, minutes: first.total_minutes } },
      };
      const ctx2 = { ...ctx, checkin: checkin2, firstToday: { sport: first.sport, intensity: first.intensity }, prefs: { ...ctx.prefs, sessionsLast6Days: sessions2 } };
      let result2: GenerateResult;
      if (usedSample || (isDemo() && !(await demoMayUseAi(date, day.events)))) {
        result2 = { plan: demoSamplePlan(checkin2), error: null, attempts: [{ ok: true, error: null, raw: null }], answeredBy: "demo-sample", inputTokens: 0, outputTokens: 0 };
      } else {
        if (isDemo()) await addDemoUsage(date);
        result2 = await generatePlan(input2, ctx2);
      }
      if (result2.plan) {
        day.plan2 = result2.plan;
        day.watch2 = null;
        day.events.push({ at: now(), type: "generate", detail: `session 2, ${result2.attempts.length} attempt(s)` });
      } else {
        day.events.push({ at: now(), type: "generate_failed", detail: `Session 2: ${result2.error}` });
        jobError = `Session 1 is ready, but session 2 could not be written: ${result2.error}`;
      }
    } else if (result.plan) {
      day.plan2 = null; // a single-session day: drop a second session from an earlier version
      day.watch2 = null;
    }
    await putDay(day);
    await putJob({ id: jobId, date, status: jobError ? "error" : "done", error: jobError });
  } catch (e) {
    console.error(e);
    await putJob({ id: jobId, date, status: "error", error: e instanceof Error ? e.message : String(e) });
  }
}
