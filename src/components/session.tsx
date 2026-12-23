// Today's session in the Analytics style: header, workout profile, step table,
// rationale, easier option, and the Garmin send panel.
import { useState } from "react";
import type { DayRecord, Metrics, StoredPlan } from "../../shared/schemas";
import { WorkoutChart, stepZones, workoutBlocks } from "./charts";
import { SPORT_NAME, sportKey } from "./ui";

const WATCHABLE = new Set(["swim", "bike", "run"]);

function amount(s: StoredPlan["steps"][number]) {
  if (s.distance_m !== null) return `${s.distance_m} m`;
  if (s.minutes !== null) {
    const secs = Math.round(s.minutes * 60);
    return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  }
  return "";
}

function zoneText(s: StoredPlan["steps"][number]) {
  const t = s.target_spec;
  if (!t || t.low === null || t.high === null) return "";
  if (t.kind === "hr_zone") return t.low === t.high ? `Z${t.low}` : `Z${t.low}–${t.high}`;
  if (t.kind === "power_pct_ftp") return `${Math.round(t.low)}–${Math.round(t.high)}%`;
  if (t.kind === "rpe") return `RPE ${t.low === t.high ? t.low : `${t.low}–${t.high}`}`;
  return "";
}

export function SessionPanel(props: {
  day: DayRecord;
  metrics: Metrics;
  offline: boolean;
  sending: boolean;
  onSend: () => void;
  onDecide: (keep: boolean) => void; // answer to an over-limit question
  which?: number; // 1 is the first session of the day, 2 the second, and so on
}) {
  const { day, metrics, offline, sending, onSend } = props;
  const which = props.which ?? 1;
  const plan = (which === 1 ? day.plan : day.plans_extra?.[which - 2])!;
  const watch = which === 1 ? day.watch : (day.watches_extra?.[which - 2] ?? null);
  const locations = day.checkin?.locations ?? [];
  const sessionsToday = day.plan ? 1 + (day.plans_extra?.length ?? 0) : 0;
  const [easier, setEasier] = useState(false);
  const total = Math.round(workoutBlocks(plan, metrics.thresholds).reduce((a, b) => a + b.minutes, 0)) || plan.total_minutes;
  const indoor = locations.includes("indoor_trainer") && !locations.includes("outdoor_bike");
  const where = plan.sport === "bike" ? (indoor ? "Indoor" : "Outdoor") : plan.sport === "swim" && day.checkin?.pool_length ? `${day.checkin.pool_length} m pool` : null;
  const zones = stepZones(plan, metrics.thresholds);

  return (
    <section className="panel hero" data-sport={sportKey(plan.sport)} aria-label="Today's session">
      <header className="hero-head">
        <div>
          <div className="row">
            {sessionsToday > 1 && <span className="chip">Session {which} of {sessionsToday}</span>}
            <span className="sport-badge">
              <span className={`sport-dot ${sportKey(plan.sport)}`} />
              {SPORT_NAME[plan.sport]}
            </span>
            {where && <span className="chip">{where}</span>}
            <span className={`chip ${plan.intensity === "hard" ? "hard" : plan.intensity === "moderate" ? "warn" : ""}`}>{plan.intensity}</span>
          </div>
          <h2 className="hero-title">{plan.title}</h2>
        </div>
        <div className="hero-stat">
          <span className="big">{plan.total_minutes}</span>
          <span className="unit">minutes</span>
        </div>
      </header>

      {plan.over_limit && (
        <div className="callout decide" role="group" aria-label="This session needs your answer">
          <strong>Your decision</strong>
          <p>{plan.over_limit}</p>
          <div className="btn-row">
            <button type="button" className="primary" disabled={offline} onClick={() => props.onDecide(true)}>
              Yes, keep it
            </button>
            <button type="button" disabled={offline} onClick={() => props.onDecide(false)}>
              No, remove it
            </button>
          </div>
        </div>
      )}

      <div className="hero-body">
        <div className="session-main">
          {plan.steps.length > 0 && (
            <>
              <WorkoutChart plan={plan} thresholds={metrics.thresholds} />
              <table className="t">
                <thead>
                  <tr>
                    <th>STEP</th>
                    <th>{plan.steps.some((s) => s.distance_m !== null) ? "AMOUNT" : "TIME"}</th>
                    <th>TARGET</th>
                    <th className="num">ZONE</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.steps.map((s, i) => (
                    <tr key={i}>
                      <td style={{ fontWeight: 600 }}>
                        {s.reps && s.reps > 1 ? `${s.reps} × ` : ""}
                        {s.label}
                        {s.rest_seconds ? <div className="small muted" style={{ fontWeight: 400 }}>rest {s.rest_seconds} s</div> : null}
                        {s.notes && !s.rest_seconds ? <div className="small muted" style={{ fontWeight: 400 }}>{s.notes}</div> : null}
                      </td>
                      <td className="num" style={{ whiteSpace: "nowrap" }}>{amount(s)}</td>
                      <td>{s.target}</td>
                      <td className="num" style={{ whiteSpace: "nowrap" }}>
                        {zoneText(s) && <span className={`zone z${zones[i]}`}>{zoneText(s)}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {Math.abs(total - plan.total_minutes) > 5 && <p className="small muted">About {total} min with rests.</p>}
            </>
          )}
        </div>

        <aside className="session-side">
          <div className="why">
            <strong>Why this session</strong>
            {plan.why}
          </div>
          {plan.warnings.length > 0 && (
            <div className="callout">
              <strong>Watch for: </strong>
              {plan.warnings.join(" ")}
            </div>
          )}
          {easier && (
            <div className="why">
              <strong>Easier option</strong>
              {plan.easier_option}
            </div>
          )}
          <div className="actions">
            {WATCHABLE.has(plan.sport) && !plan.over_limit && (
              <button type="button" className="primary" disabled={sending || offline || plan.steps.some((s) => s.target_spec === null)} onClick={onSend}>
                {sending ? "Sending..." : watch && !watchStale(plan, watch, which === 1 ? day.generation?.finished_at : undefined) ? "Send again" : "Send to Garmin"}
              </button>
            )}
            <button type="button" aria-pressed={easier} onClick={() => setEasier(!easier)}>
              {easier ? "Hide easier option" : "Easier option"}
            </button>
          </div>
          {WATCHABLE.has(plan.sport) && !plan.over_limit && <WatchStatus plan={plan} watch={watch ?? null} generatedAt={which === 1 ? day.generation?.finished_at : undefined} />}
        </aside>
      </div>
    </section>
  );
}

function watchStale(plan: StoredPlan, w: NonNullable<DayRecord["watch"]>, generatedAt?: string): boolean {
  return w.plan_title !== plan.title || (generatedAt ? w.sent_at < generatedAt : false);
}

function WatchStatus({ plan, watch: w, generatedAt }: { plan: StoredPlan; watch: DayRecord["watch"]; generatedAt?: string }) {
  const legacy = plan.steps.some((s) => s.target_spec === null);
  if (legacy) return <p className="small muted" style={{ marginTop: 8 }}>Written before watch support. Rewrite the session to send it.</p>;
  if (!w) return <p className="small muted" style={{ marginTop: 8 }}>Goes to your intervals.icu calendar, then Garmin. Sync your watch after sending.</p>;
  if (watchStale(plan, w, generatedAt)) return <p className="small" style={{ marginTop: 8, color: "var(--warn)" }}>You rewrote the session after sending. Send again to update your watch.</p>;
  return (
    <details style={{ marginTop: 8 }}>
      <summary className="small">
        <span style={{ color: w.parsed_ok === false ? "var(--warn)" : "var(--ok)", fontWeight: 600 }}>
          {w.simulated ? "● Demo: shown, not sent" : w.parsed_ok === false ? "● Sent as text only" : "● On your calendar"}
        </span>
        <span className="muted num">
          {" "}
          {new Date(w.sent_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          {w.parsed_steps !== null ? ` · ${w.parsed_steps} steps` : ""}
        </span>{" "}
        <span className="muted" style={{ textDecoration: "underline" }}>
          what was sent
        </span>
      </summary>
      <pre>{w.text}</pre>
      {w.parsed_ok === false && <p className="small" style={{ color: "var(--warn)" }}>intervals.icu kept this as text, so the watch shows a note instead of steps.</p>}
      {plan.sport === "swim" && <p className="small muted">Swims go to the watch as distances, repeats and rests. Garmin doesn't accept pace targets on pool steps.</p>}
    </details>
  );
}
