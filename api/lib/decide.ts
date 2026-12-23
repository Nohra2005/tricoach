// The athlete's answer to "this goes over your limit" for session n of the day (1 = first).
import type { DayRecord } from "../../shared/schemas";

// Changes the day in place. False when that session is not waiting for an answer.
export function applyDecision(day: DayRecord, session: number, keep: boolean, at: string): boolean {
  const list = day.plan ? [day.plan, ...(day.plans_extra ?? [])] : [];
  const target = list[session - 1];
  if (!target?.over_limit) return false;
  const why = target.over_limit;
  if (keep) {
    delete target.over_limit;
  } else {
    const watches = [day.watch ?? null, ...(day.watches_extra ?? [])];
    list.splice(session - 1, 1);
    watches.splice(session - 1, 1);
    day.previous_plans.push({ plan: target, replaced_at: at });
    day.plan = list[0] ?? null;
    day.watch = watches[0] ?? null;
    day.plans_extra = list.slice(1);
    day.watches_extra = list.slice(1).map((_, k) => watches[k + 1] ?? null);
  }
  day.events.push({ at, type: "generate", detail: `Athlete ${keep ? "kept" : "removed"} session ${session}: ${why}` });
  return true;
}
