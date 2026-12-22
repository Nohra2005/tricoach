// One generation job: gathers the data, calls the model, validates, and stores the day
// record and job status. /api/generate puts the job on a queue; worker.ts runs it.
import type { DayRecord, Metrics, Plan, StoredPlan } from "../../shared/schemas";
import { addDays, weekday } from "./dates";
import { hardDates, loadMetrics } from "./data";
import { generatePlan, provider, type GenerateResult } from "./generator";
import { isDemo } from "./auth";
import { demoSamplePlan } from "./demo";
import { addDemoUsage, demoUsageToday } from "./store";
import { PROMPT_VERSION } from "./coach-prompt";
import { parsePace } from "./thresholds";
import { allowTwoHard, estimateLoad, explainViolation, loadBudget, sportsToday } from "./load";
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

// Where a sport is done, for the demo's fixed sample sessions.
function placeFor(sport: string, locations: readonly string[]): "pool" | "indoor_trainer" | "outdoor_bike" | "run" | "gym" {
  if (sport === "swim") return "pool";
  if (sport === "bike") return locations.includes("indoor_trainer") && !locations.includes("outdoor_bike") ? "indoor_trainer" : "outdoor_bike";
  if (sport === "run") return "run";
  return "gym";
}

// Runs one generation job for the current user (set by the caller with runAs).
// The athlete ticks the sports they will do today; each gets its own session, written one
// after another so each knows the earlier ones, with rules on balance and training load.
export async function runGeneration(jobId: string, date: string, opts: { fill?: boolean } = {}): Promise<void> {
  await putJob({ id: jobId, date, status: "running", error: null });
  const started = Date.now();
  const startedAt = now();

  try {
    const [day, settings, metrics, history] = await Promise.all([getDay(date), getSettings(), loadMetrics(date), listDays()]);
    if (!day?.checkin) throw new Error("No check-in for this date");
    const { submitted_at: _, ...checkin } = day.checkin;
    const hard = hardDates(date, metrics, history);
    const thisWeek = settings.this_week && settings.this_week.until >= date ? settings.this_week : null;
    const from6 = addDays(date, -6);
    const sessionsLast6Days = { swim: 0, bike: 0, run: 0 };
    let last6Load = 0;
    for (const a of metrics.activities14) {
      if (a.date >= from6 && a.date < date) {
        if (a.sport !== "other") sessionsLast6Days[a.sport]++;
        last6Load += a.load ?? 0;
      }
    }
    const { this_week: _tw, version: _v, ...preferences } = settings;

    // One session per ticked sport (bike counts once even if both bike places are ticked).
    const sports = sportsToday(checkin.locations, settings.strength);
    const several = sports.length >= 2;
    const twoHard = allowTwoHard(checkin);
    // "Write it anyway": the athlete lifted the load caps for the sessions that did not fit.
    const fill = Boolean(opts.fill) && (day.pending_sessions?.length ?? 0) > 0;
    const budget0 = loadBudget({ ctl: metrics.today.ctl, tsb: metrics.today.tsb, weekSoFar: last6Load, sessions: Math.max(1, sports.length), allowTwoHard: twoHard });
    const budget = fill ? { ...budget0, dayCap: null, weekCap: null } : budget0;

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
      training_load_budget:
        budget.dayCap === null
          ? null
          : {
              typical_daily_load: Math.round(budget.ctl ?? 0),
              day_cap: budget.dayCap,
              week_cap: budget.weekCap,
              load_last_6_days: budget.weekSoFar,
              estimate: "load = minutes / 60 x IF^2 x 100, IF: recovery 0.55, easy 0.68, moderate 0.82, hard 0.95",
              ...(budget.tired ? { note: "form is low, so the day cap is reduced" } : {}),
            },
      checkin,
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

    const todayList: (Plan["sport"] | null)[] = fill ? (day.pending_sessions ?? []).map((x) => x.sport as Plan["sport"] | null) : several ? sports : [null];
    // In fill mode the sessions that already worked stay as they are.
    const kept: StoredPlan[] = fill && day.plan ? [day.plan, ...(day.plans_extra ?? [])] : [];
    const plans: StoredPlan[] = [...kept];
    const earlier: { sport: string; intensity: Plan["intensity"]; minutes: number; title: string }[] = kept.map((k) => ({ sport: k.sport, intensity: k.intensity, minutes: k.total_minutes, title: k.title }));
    const pending: { sport: string | null; reasons: string[]; can_lift?: boolean }[] = [];
    const attempts: GenerateResult["attempts"] = [];
    let tokensIn = 0;
    let tokensOut = 0;
    let answeredBy: string | null = null;
    let usedSample = false;
    let jobError: string | null = null;
    const sessionSports = { ...sessionsLast6Days };
    for (const k of kept) {
      for (const x of (k.sport === "brick" ? ["bike", "run"] : [k.sport]) as string[]) if (x === "swim" || x === "bike" || x === "run") sessionSports[x]++;
    }

    for (let i = 0; i < todayList.length; i++) {
      const mustBe = todayList[i];
      const remainingAfter = todayList.length - 1 - i;
      const minutesLeft = checkin.minutes - earlier.reduce((a, e) => a + e.minutes, 0) - 15 * remainingAfter;
      const inputI = several || fill
        ? {
            ...input,
            plan_for_today: {
              sessions_planned: kept.length + todayList.length,
              this_session: kept.length + i + 1,
              ...(fill ? { athlete_override: "The athlete lifted the load caps for this session. Write it as asked, but keep it sensible." } : {}),
              must_be_sport: mustBe,
              sports_today: sports,
              allow_two_hard: twoHard,
              minutes_left: Math.max(0, minutesLeft),
              earlier_sessions_today: earlier.map((e) => ({ sport: e.sport, title: e.title, intensity: e.intensity, minutes: e.minutes, load: estimateLoad(e.minutes, e.intensity) })),
            },
          }
        : input;
      const ctxI = {
        ...ctx,
        prefs: { ...ctx.prefs, sessionsLast6Days: { ...sessionSports } },
        day: { earlier: earlier.map(({ sport, intensity, minutes }) => ({ sport, intensity, minutes })), remainingAfter, mustBeSport: mustBe, allowTwoHard: twoHard, budget },
      };

      let result: GenerateResult;
      if (usedSample || (isDemo() && !(await demoMayUseAi(date, day.events)))) {
        // Public demo over its daily AI budget: a labelled fixed sample instead.
        usedSample = true;
        const where = mustBe ? [placeFor(mustBe, checkin.locations)] : checkin.locations;
        result = { plan: demoSamplePlan({ ...checkin, locations: where, minutes: Math.max(20, Math.floor(minutesLeft)) }), error: null, attempts: [{ ok: true, error: null, raw: null }], answeredBy: "demo-sample", inputTokens: 0, outputTokens: 0 };
      } else {
        if (isDemo()) await addDemoUsage(date);
        result = await generatePlan(inputI, ctxI);
      }
      attempts.push(...result.attempts);
      tokensIn += result.inputTokens;
      tokensOut += result.outputTokens;
      answeredBy = result.answeredBy ?? answeredBy;

      if (result.plan) {
        plans.push(result.plan);
        earlier.push({ sport: result.plan.sport, intensity: result.plan.intensity, minutes: result.plan.total_minutes, title: result.plan.title });
        for (const x of (result.plan.sport === "brick" ? ["bike", "run"] : [result.plan.sport]) as string[]) {
          if (x === "swim" || x === "bike" || x === "run") sessionSports[x]++;
        }
        day.events.push({ at: now(), type: "generate", detail: `${several ? `session ${i + 1} of ${todayList.length}, ` : ""}${result.attempts.length} attempt(s)` });
      } else {
        day.events.push({ at: now(), type: "generate_failed", detail: `${several ? `Session ${i + 1} (${mustBe}): ` : ""}${result.error}` });
        // Keep what worked. The sessions that did not fit wait for the athlete's decision.
        const raw = result.attempts.filter((a) => !a.ok && a.error).flatMap((a) => String(a.error).replace(/^The plan broke these rules: /, "").split(/(?<=\.) (?=[A-Z])/));
        const why = [...new Map((raw.length ? raw : [String(result.error)]).map((r) => [explainViolation(r).text, explainViolation(r)])).values()];
        pending.push({ sport: mustBe, reasons: why.map((w) => w.text), can_lift: why.some((w) => w.lift) });
        for (const later of todayList.slice(i + 1)) pending.push({ sport: later, reasons: ["Not written yet, because the one before it did not fit."] });
        if (plans.length === 0) jobError = result.error;
        break;
      }
    }

    const finishedAt = now();
    day.metrics = metrics;
    day.generation = {
      provider: usedSample ? "demo-sample" : provider().name,
      model: usedSample ? "demo-sample" : provider().model(),
      answered_by: answeredBy,
      prompt_version: PROMPT_VERSION,
      started_at: startedAt,
      finished_at: finishedAt,
      latency_ms: Date.now() - started,
      input_tokens: tokensIn,
      output_tokens: tokensOut,
      attempts,
      input,
    };
    if (fill) {
      // Keep the first sessions and their watch records; add the new ones.
      day.plans_extra = plans.slice(1);
      day.watches_extra = plans.slice(1).map((_, k) => day.watches_extra?.[k] ?? null);
      const lifted = plans.slice(kept.length);
      for (const x of lifted) x.warnings = [...x.warnings, "Written at your request with the load caps lifted. It is above your usual load limit, so keep it easy."];
    } else if (plans.length > 0) {
      if (day.plan) day.previous_plans.push({ plan: day.plan, replaced_at: finishedAt });
      day.plan = plans[0];
      day.plans_extra = plans.slice(1);
      day.watches_extra = plans.slice(1).map(() => null);
    }
    day.pending_sessions = pending;
    await putDay(day);
    await putJob({ id: jobId, date, status: jobError ? "error" : "done", error: jobError });
  } catch (e) {
    console.error(e);
    await putJob({ id: jobId, date, status: "error", error: e instanceof Error ? e.message : String(e) });
  }
}
