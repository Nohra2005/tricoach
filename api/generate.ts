// POST /api/generate {date} : starts a generation job and returns its id. The job runs
// on a queue (lib/jobs.ts, up to 15 minutes), so no request timeout can cut a model
// answer off. Poll GET /api/job?id=.
import type { RouteConfig as Config } from "./lib/http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DateStr } from "../shared/schemas";
import { requireUser } from "./lib/auth";
import { applyDecision } from "./lib/decide";
import { HttpError, handle, json, readJson } from "./lib/http";
import { startJob } from "./lib/jobs";
import { getDay, putDay, putJob } from "./lib/store";

const Body = z.object({ date: DateStr, fill: z.boolean().optional(), skip: z.boolean().optional(),
  // The answer to "this goes over your limit": keep or remove session number n.
  decide: z.object({ session: z.number().int().min(1).max(4), keep: z.boolean() }).optional(),
});

export default handle(async (req) => {
  const user = requireUser(req);
  const { date, fill, skip, decide } = Body.parse(await readJson(req));
  const day = await getDay(date);
  if (!day?.checkin) throw new HttpError(409, "Submit today's check-in first");
  if (decide) {
    if (!applyDecision(day, decide.session, decide.keep, new Date().toISOString())) throw new HttpError(409, "There is nothing to decide for that session");
    await putDay(day);
    return json({ jobId: null }, 200);
  }
  if (skip) {
    // The athlete chose not to write the pending sessions.
    day.pending_sessions = [];
    day.events.push({ at: new Date().toISOString(), type: "generate", detail: "Skipped the sessions that did not fit" });
    await putDay(day);
    return json({ jobId: null }, 200);
  }
  if (fill && !day.pending_sessions?.length) throw new HttpError(409, "There is nothing to write");

  const id = randomUUID();
  await putJob({ id, date, status: "queued", error: null });
  try {
    await startJob({ jobId: id, date, userId: user.id, fill });
  } catch (e) {
    const message = `Could not start generation (${e instanceof Error ? e.message : String(e)})`;
    await putJob({ id, date, status: "error", error: message });
    throw new HttpError(502, message);
  }
  return json({ jobId: id }, 202);
});

export const config: Config = { path: "/api/generate", method: ["POST"] };
