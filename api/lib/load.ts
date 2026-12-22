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

// Rule messages are written for the model. This turns one into a sentence for the athlete.
// `lift` is true when lifting the load caps would let the session through.
export function explainViolation(raw: string): { text: string; lift: boolean } {
  let m: RegExpMatchArray | null;
  if ((m = raw.match(/reach a load of (\d+), above the weekly cap of (\d+)/))) {
    return { text: `This week is already heavy. This session would take your training load to ${m[1]}, above your usual weekly limit of ${m[2]}.`, lift: true };
  }
  if (/today's cap of (\d+)/.test(raw)) {
    const cap = raw.match(/today's cap of (\d+)/)![1];
    return { text: `Today is already full. With the other sessions, this one would go over your daily limit (load ${cap}).`, lift: true };
  }
  if ((m = raw.match(/at most (\d+) minutes/))) {
    return { text: `There isn't enough time left today: only ${m[1]} minutes remain for this session after the others.`, lift: false };
  }
  if (/Only one session of the day may be moderate or hard/.test(raw)) {
    return { text: "Another session today is already moderate or hard, and you didn't ask for a double hard day.", lift: false };
  }
  if (/Yesterday was a hard day/.test(raw)) return { text: "Yesterday was a hard day, so today can't be hard.", lift: false };
  if ((m = raw.match(/already (\d+) hard days in the last 7 days; the limit is (\d+)/))) {
    return { text: `You already had ${m[1]} hard days this week, and your limit is ${m[2]}.`, lift: false };
  }
  if ((m = raw.match(/That would be (\d+) (\w+) sessions in 7 days; the athlete's limit is (\d+)/))) {
    return { text: `That would be ${m[1]} ${m[2]} sessions in 7 days, and your limit is ${m[3]}.`, lift: false };
  }
  if ((m = raw.match(/can't do (\w+) this week/))) return { text: `You marked ${m[1]} as off this week.`, lift: false };
  if (/pain or illness/.test(raw)) return { text: "You reported pain or illness, so only rest or a recovery session is allowed.", lift: false };
  if (/Intensity "rest"/.test(raw)) return { text: "TriCoach could not find a short enough session that fits your limits.", lift: true };
  return { text: raw, lift: false };
}
