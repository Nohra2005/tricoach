// Training-load numbers for planning a whole day. Pure functions, no network.
//
// A session's load is estimated from its length and intensity, the same idea as TSS:
//   load = minutes / 60 x IF^2 x 100, with IF (intensity factor) by intensity.
// One hour at threshold would be 100. The caps come from the athlete's own fitness (CTL,
// the 42-day average daily load from intervals.icu), so they scale with what this athlete
// has been doing, not with a fixed number. These are planning conventions, not measurements.
import type { CheckIn, Location, Plan } from "../../shared/schemas";

export type Intensity = Plan["intensity"];

export const INTENSITY_FACTOR: Record<Intensity, number> = {
  rest: 0,
  recovery: 0.55,
  easy: 0.68,
  moderate: 0.82,
  hard: 0.95,
};

export function estimateLoad(minutes: number, intensity: Intensity): number {
  const f = INTENSITY_FACTOR[intensity];
  return Math.round((minutes / 60) * f * f * 100);
}

// How much load a day may carry. A single long session may be big (a 3 hour easy ride is
// about 140 load), so a one-session day gets a generous cap. With several sessions the
// cap is tighter, and it drops when the athlete is already tired (form below -15). When the
// athlete says they want two hard sessions, the cap is raised so they can.
export const DAY_CAP_PER_CTL = { single: 3.0, multi: 2.0 };
export const WEEK_CAP_PER_CTL = 7 * 1.4; // 1.4 x a typical week
export const TIRED_FORM = -15;
export const RESERVE_MINUTES = 15; // kept free for each session still to write
export const RESERVE_LOAD = 8; // about 15 easy minutes

export interface LoadBudget {
  ctl: number | null;
  dayCap: number | null;
  weekCap: number | null;
  weekSoFar: number; // load of the previous 6 days
  tired: boolean;
}

export function loadBudget(opts: {
  ctl: number | null;
  tsb: number | null;
  weekSoFar: number;
  sessions: number;
  allowTwoHard: boolean;
}): LoadBudget {
  const { ctl, tsb, weekSoFar, sessions, allowTwoHard } = opts;
  if (ctl === null || ctl <= 0) return { ctl: null, dayCap: null, weekCap: null, weekSoFar, tired: false };
  const multi = sessions > 1;
  const tired = tsb !== null && tsb < TIRED_FORM;
  let dayCap = ctl * (multi ? DAY_CAP_PER_CTL.multi : DAY_CAP_PER_CTL.single);
  dayCap = Math.max(multi ? 45 : 75, dayCap);
  if (tired) dayCap *= 0.8;
  if (multi && allowTwoHard) dayCap *= 1.35;
  return { ctl, dayCap: Math.round(dayCap), weekCap: Math.max(150, Math.round(ctl * WEEK_CAP_PER_CTL)), weekSoFar: Math.round(weekSoFar), tired };
}

// The sports the athlete ticked, one session each, in a natural order. Bike has two places
// (trainer, outdoor) but is one sport. Gym is a strength session (or mobility when
// strength sessions are turned off). "none" means no sport.
export function sportsToday(locations: readonly Location[], strengthOn: boolean): Plan["sport"][] {
  const out: Plan["sport"][] = [];
  if (locations.includes("pool")) out.push("swim");
  if (locations.includes("indoor_trainer") || locations.includes("outdoor_bike")) out.push("bike");
  if (locations.includes("run")) out.push("run");
  if (locations.includes("gym")) out.push(strengthOn ? "strength" : "mobility");
  return out;
}

export function allowTwoHard(c: Pick<CheckIn, "allow_two_hard">): boolean {
  return c.allow_two_hard === true;
}
