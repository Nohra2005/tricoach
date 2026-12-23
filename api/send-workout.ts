// POST /api/send-workout {date} : puts the day's session on the intervals.icu calendar
// as a structured workout. intervals.icu sends it to Garmin Connect (when "upload planned
// workouts" is on in its Garmin settings), and the watch gets it on its next sync.
// Sending again replaces the same calendar entry (uid tricoach-YYYY-MM-DD).
import type { RouteConfig as Config } from "./lib/http";
import { z } from "zod";
import { DateStr } from "../shared/schemas";
import { requireUser } from "./lib/auth";
import { HttpError, handle, json, readJson } from "./lib/http";
import { getAthlete, getEvent, upsertWorkout } from "./lib/intervals";
import { parseHeartZones } from "./lib/thresholds";
import { isDemo } from "./lib/auth";
import { getDay, now, putDay } from "./lib/store";
import { parsedSummary, toWorkoutText, watchType, whyNotSendable, type TextVariant } from "./lib/workout-text";

// session is 1 for the first session of the day, 2 for the second, and so on
const Body = z.object({ date: DateStr, session: z.number().int().min(1).max(4).optional() });

export default handle(async (req) => {
  requireUser(req);
  const { date, session } = Body.parse(await readJson(req));
  const which = session ?? 1;
  const day = await getDay(date);
  const plan = which === 1 ? day?.plan : day?.plans_extra?.[which - 2];
  if (!day || !plan) throw new HttpError(409, "There is no session for this date");
  if (plan.over_limit) throw new HttpError(409, "Decide first whether to keep this session");
  const locations = day.checkin?.locations ?? [];
  const setWatch = (w: NonNullable<typeof day.watch>) => {
    if (which === 1) day.watch = w;
    else {
      const list = [...(day.watches_extra ?? [])];
      while (list.length < (day.plans_extra?.length ?? 0)) list.push(null);
      list[which - 2] = w;
      day.watches_extra = list;
    }
  };

  const reason = whyNotSendable(plan);
  const type = watchType(plan, { locations });
  if (reason || !type) throw new HttpError(422, reason ?? "This session can't be sent to the watch.");

  // The athlete's measured heart rate zones, as stored with the day's metrics.
  const zones = parseHeartZones(day.metrics?.thresholds?.heart?.zones ?? []);
  const measuredMax = day.metrics?.thresholds?.heart?.max_hr ?? null;
  const at = now();
  if (isDemo()) {
    // The demo shows exactly what would be sent, without contacting intervals.icu.
    const text = toWorkoutText(plan, "full", { zones, intervalsMaxHr: measuredMax });
    const steps = text.split("\n").filter((l) => l.startsWith("- ")).length;
    setWatch({
      event_id: "demo",
      sent_at: at,
      plan_title: plan.title,
      type,
      text,
      parsed_steps: steps,
      parsed_minutes: plan.total_minutes,
      format: "full",
      parsed_ok: true,
      simulated: true,
    });
    day.events.push({ at, type: "send_to_watch", detail: "demo: simulated, nothing sent" });
    await putDay(day);
    return json({ day });
  }
  const athlete = await getAthlete().catch(() => null);
  const kind = type === "Run" ? "Run" : type === "Swim" ? "Swim" : "Ride";
  const intervalsMaxHr = athlete?.sportSettings.find((s) => s.types.includes(kind))?.max_hr ?? null;
  const hr = { zones, intervalsMaxHr };
  const send = (variant: TextVariant) => {
    const text = toWorkoutText(plan, variant, hr);
    return upsertWorkout({
      uid: `tricoach-${date}${which > 1 ? `-${which}` : ""}`, // same uid: sending again replaces the calendar entry
      date,
      type,
      name: plan.title,
      description: text,
      moving_time: plan.total_minutes * 60,
      indoor: type === "VirtualRide" || (type === "Swim" && locations.includes("pool")),
    }).then(async (event) => {
      // Read back the parsed steps if the create response did not include them.
      const doc = event.workout_doc ?? (await getEvent(event.id).catch(() => null))?.workout_doc;
      return { event, text, variant, parsed: parsedSummary(doc) };
    });
  };
  try {
    // If intervals.icu could not read the labelled version (no steps came back), resend
    // without labels; the same uid overwrites the first attempt.
    let r = await send("full");
    if (!r.parsed.steps) r = await send("simple");
    const ok = !!r.parsed.steps;
    setWatch({
      event_id: r.event.id,
      sent_at: at,
      plan_title: plan.title,
      type,
      text: r.text,
      parsed_steps: r.parsed.steps,
      parsed_minutes: r.parsed.minutes,
      format: r.variant,
      parsed_ok: ok,
    });
    day.events.push({
      at,
      type: ok ? "send_to_watch" : "send_to_watch_failed",
      detail: `${type}, ${r.variant} text, ${r.parsed.steps ?? 0} steps parsed, event ${r.event.id}`,
    });
    await putDay(day);
    return json({ day });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    day.events.push({ at, type: "send_to_watch_failed", detail: msg });
    await putDay(day);
    throw new HttpError(502, `Could not add the workout to intervals.icu: ${msg}`);
  }
});

export const config: Config = { path: "/api/send-workout", method: ["POST"] };
