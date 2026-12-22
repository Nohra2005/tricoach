import { useEffect, useState } from "react";
import type { DayRecord } from "../../shared/schemas";
import { api } from "../api";
import { WorkoutChart } from "../components/charts";
import { ErrorBox, SPORT_NAME, dayLabel, fmt, hm, sportKey } from "../components/ui";

const FOLLOWED: Record<string, string> = { as_planned: "Done", modified: "Modified", skipped: "Skipped" };

function Outcome({ d }: { d: DayRecord }) {
  if (d.feedback) {
    const cls = d.feedback.followed === "as_planned" ? "ok" : d.feedback.followed === "skipped" ? "hard" : "warn";
    return <span className={`chip ${cls}`}>{FOLLOWED[d.feedback.followed]}</span>;
  }
  if (d.matched_activity) return <span className="chip ok">Recorded</span>;
  return d.plan ? <span className="chip">No feedback</span> : null;
}

function DayRow({ d }: { d: DayRecord }) {
  const m = d.metrics?.today;
  const p = d.plan;
  const extra = d.plans_extra ?? [];
  return (
    <details className="panel hrow">
      <summary className="hsum">
        <span className="hdate">
          <span className={`sport-dot ${p ? sportKey(p.sport) : ""}`} />
          {dayLabel(d.date)}
        </span>
        <span className="htitle">
          <strong>{p ? p.title : d.checkin ? "Check-in only, no session" : "No check-in"}</strong>
          <small>
            {p ? `${SPORT_NAME[p.sport]} · ${p.total_minutes} min · ${p.intensity}` : ""}
            {extra.map((x) => ` · + ${SPORT_NAME[x.sport]} ${x.total_minutes} min`).join("")}
            {d.feedback?.rpe ? ` · RPE ${d.feedback.rpe}` : ""}
          </small>
        </span>
        <span className="hdur num">{p ? `${p.total_minutes + extra.reduce((a, x) => a + x.total_minutes, 0)} min` : ""}</span>
        <span className="hint">{p ? <span className={`chip ${p.intensity === "hard" ? "hard" : p.intensity === "moderate" ? "warn" : ""}`}>{p.intensity}</span> : null}</span>
        <span className="hout">
          <Outcome d={d} />
        </span>
        <span className="hrpe num muted">{d.feedback?.rpe ? `RPE ${d.feedback.rpe}` : ""}</span>
      </summary>
      <div className="hdetail">
        <div className="stack">
          {p && p.steps.length > 0 && <WorkoutChart plan={p} thresholds={d.metrics?.thresholds ?? null} />}
          {p && (
            <div className="why" style={{ ["--sport" as string]: "var(--accent)" }}>
              <strong>{extra.length > 0 ? "Session 1: why" : "Why this session"}</strong>
              {p.why}
              {d.previous_plans.length > 0 && <div className="small muted">Rewritten {d.previous_plans.length} time(s) that day.</div>}
            </div>
          )}
          {extra.map((x, i) => (
            <div key={i} className="stack">
              <div className="label" style={{ marginTop: 8 }}>
                Session {i + 2} · {SPORT_NAME[x.sport]} · {x.total_minutes} min · {x.intensity}
              </div>
              <div style={{ fontWeight: 700 }}>{x.title}</div>
              {x.steps.length > 0 && <WorkoutChart plan={x} thresholds={d.metrics?.thresholds ?? null} />}
              <div className="why" style={{ ["--sport" as string]: "var(--accent)" }}>
                <strong>Session {i + 2}: why</strong>
                {x.why}
              </div>
            </div>
          ))}
        </div>
        <div className="stack">
          <table className="t">
            <tbody>
              <tr>
                <td className="muted">Watch</td>
                <td className="mono">
                  {m ? `HRV ${fmt(m.hrv)} · RHR ${fmt(m.resting_hr)} · sleep ${hm(m.sleep_hours)} · form ${fmt(m.tsb, "", 1)}` : "no data"}
                  {d.metrics && d.metrics.flags.length > 0 && (
                    <div className="small" style={{ color: "var(--warn)" }}>
                      {d.metrics.flags.map((f) => `${f.label} ${f.direction}`).join(", ")}
                    </div>
                  )}
                </td>
              </tr>
              <tr>
                <td className="muted">Check-in</td>
                <td>
                  {d.checkin ? (
                    <>
                      Energy {d.checkin.energy} · soreness {d.checkin.soreness} · {d.checkin.minutes} min · {d.checkin.locations.join(", ")}
                      {d.checkin.pool_length ? ` · ${d.checkin.pool_length} m pool` : ""}
                      {d.checkin.pain ? <div className="small" style={{ color: "var(--warn)" }}>Pain/illness: {d.checkin.pain}</div> : null}
                    </>
                  ) : (
                    <span className="muted">none</span>
                  )}
                </td>
              </tr>
              <tr>
                <td className="muted">Feedback</td>
                <td>
                  {d.feedback ? (
                    <>
                      {FOLLOWED[d.feedback.followed]}
                      {d.feedback.reason ? `: ${d.feedback.reason}` : ""} · RPE {fmt(d.feedback.rpe)} · felt {fmt(d.feedback.feel)}/5
                      {d.feedback.notes ? <div className="small muted">{d.feedback.notes}</div> : null}
                    </>
                  ) : (
                    <span className="muted">none</span>
                  )}
                </td>
              </tr>
              <tr>
                <td className="muted">Recorded</td>
                <td>
                  {d.matched_activity ? (
                    <>
                      {d.matched_activity.type}, {fmt(d.matched_activity.minutes, " min")}
                      {d.matched_activity.distance_km !== null ? `, ${d.matched_activity.distance_km} km` : ""} · load {fmt(d.matched_activity.load)} · HR{" "}
                      {fmt(d.matched_activity.avg_hr)}
                      <div className="small muted">Matched by {d.matched_activity.match_rule}.</div>
                    </>
                  ) : (
                    <span className="muted">no matched activity</span>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
          {d.generation && (
            <p className="small muted num">
              {d.generation.answered_by ?? d.generation.model} · prompt {d.generation.prompt_version} · {d.generation.attempts.length} attempt(s) ·{" "}
              {Math.round(d.generation.latency_ms / 1000)} s · {d.generation.input_tokens + d.generation.output_tokens} tokens
            </p>
          )}
        </div>
      </div>
    </details>
  );
}

export function History() {
  const [days, setDays] = useState<DayRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      setDays((await api.history()).days);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const withPlan = days?.filter((d) => d.plan) ?? [];
  const answered = withPlan.filter((d) => d.feedback);
  const done = answered.filter((d) => d.feedback!.followed === "as_planned").length;
  const modified = answered.filter((d) => d.feedback!.followed === "modified").length;
  const skipped = answered.filter((d) => d.feedback!.followed === "skipped").length;

  return (
    <main>
      <header className="band">
        <div className="head-row">
          <div>
            <div className="label">Every session TriCoach wrote, and what you did</div>
            <h1>History</h1>
          </div>
          <div className="btn-row" style={{ flex: "none" }}>
            <button disabled={busy} onClick={() => run(() => api.download("csv"))}>
              Export CSV
            </button>
            <button disabled={busy} onClick={() => run(() => api.download("json"))}>
              Export JSON
            </button>
          </div>
        </div>
      </header>
      <div className="page">
        {days && days.length > 0 && (
          <div className="metrics">
            <div className="metric">
              <div className="m-label">Sessions</div>
              <div className="m-value">{withPlan.length}</div>
            </div>
            <div className="metric">
              <div className="m-label">Done as planned</div>
              <div className="m-value">{done}</div>
            </div>
            <div className="metric">
              <div className="m-label">Modified</div>
              <div className="m-value">{modified}</div>
            </div>
            <div className={`metric${skipped ? " warn" : ""}`}>
              <div className="m-label">Skipped</div>
              <div className="m-value">{skipped}</div>
            </div>
          </div>
        )}
        <button
          className="link"
          style={{ alignSelf: "flex-start" }}
          disabled={busy}
          onClick={() =>
            run(async () => {
              const r = await api.match();
              setNote(`Checked ${r.checked} day(s) without a recorded activity; matched ${r.matched}.`);
              await refresh();
            })
          }
        >
          Look for recorded activities again
        </button>
        {note && <p className="small muted">{note}</p>}
        <ErrorBox message={error} />
        {days === null && !error && <div className="spinner" />}
        {days?.length === 0 && <p className="muted">Nothing yet. Your first check-in will show here.</p>}
        {days && days.length > 0 && (
          <div className="hhead" aria-hidden>
            <span>Date</span>
            <span>Session</span>
            <span>Time</span>
            <span>Intensity</span>
            <span>Outcome</span>
            <span>RPE</span>
          </div>
        )}
        {days?.map((d) => (
          <DayRow key={d.date} d={d} />
        ))}
      </div>
    </main>
  );
}
