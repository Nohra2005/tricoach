import { useCallback, useEffect, useState } from "react";
import { WEEKDAYS, type CheckIn, type DayRecord, type Feedback, type Metrics, type Settings, type TodayResponse } from "../../shared/schemas";
import { ApiError, api, localDate, waitForJob } from "../api";
import { TrendChart, WeekLoad } from "../components/charts";
import { SessionPanel } from "../components/session";
import { ErrorBox, SPORT_NAME, dayLabel, fmt, hm, sportKey } from "../components/ui";
import { load, save } from "../storage";
import { CheckInForm } from "./CheckIn";
import { FeedbackForm } from "./FeedbackForm";

interface Cached {
  savedAt: string;
  data: TodayResponse;
}

type Baseline = Metrics["baselines"]["hrv"];

// A signal against its normal range (28-day mean, one standard deviation either side).
function Meter({ value, b }: { value: number; b: Baseline }) {
  if (b.mean28 === null || b.sd28 === null || b.sd28 === 0) return null;
  const mean = b.mean28;
  const sd = b.sd28;
  const lo = mean - 3 * sd;
  const at = (v: number) => Math.min(0.97, Math.max(0.03, (v - lo) / (6 * sd))) * 100;
  return (
    <div className="meter" aria-hidden>
      <span className="norm" style={{ left: `${at(mean - sd)}%`, width: `${at(mean + sd) - at(mean - sd)}%` }} />
      <span className="pin" style={{ left: `${at(value)}%` }} />
    </div>
  );
}

function Tile(props: { label: string; value: string | null; unit?: string; note: string; warn?: boolean; meter?: React.ReactNode }) {
  return (
    <div className={`metric${props.warn ? " warn" : ""}`}>
      <div className="m-label">{props.label}</div>
      <div className={`m-value${props.value === null ? " none" : ""}`}>
        {props.value ?? "–"}
        {props.value !== null && props.unit && <span className="m-unit">{props.unit}</span>}
      </div>
      {props.meter ?? <div className="meter" aria-hidden />}
      <div className="m-note">{props.note}</div>
    </div>
  );
}

// The readiness tiles: each measured signal against its own normal range.
function Tiles({ m }: { m: Metrics }) {
  const flag = (k: string) => m.flags.find((f) => f.metric === k);
  const norm = (b: Baseline, f: (v: number) => string) =>
    b.mean28 !== null && b.sd28 !== null && b.n28 >= 10 ? `Normal ${f(b.mean28 - b.sd28)} to ${f(b.mean28 + b.sd28)}` : `Range after 10 days (${b.n28} so far)`;
  const signal = (label: string, k: "hrv" | "resting_hr" | "sleep_hours", v: number | null, unit: string, f: (v: number) => string) => {
    const fl = flag(k);
    const b = m.baselines[k];
    return (
      <Tile
        label={label}
        value={v === null ? null : f(v)}
        unit={unit}
        warn={!!fl}
        note={v === null ? "No data today" : fl ? `${fl.direction === "above" ? "Above" : "Below"} your normal range` : norm(b, f)}
        meter={v !== null && b.n28 >= 10 ? <Meter value={v} b={b} /> : undefined}
      />
    );
  };
  const t = m.today;
  const top = Math.max(t.ctl ?? 0, t.atl ?? 0, 1);
  return (
    <div className="metrics">
      {signal("HRV", "hrv", t.hrv, "ms", (v) => String(Math.round(v)))}
      {signal("Resting HR", "resting_hr", t.resting_hr, "bpm", (v) => String(Math.round(v)))}
      {signal("Sleep", "sleep_hours", t.sleep_hours, "h", hm)}
      <Tile
        label="Form"
        value={t.tsb === null ? null : String(Math.round(t.tsb))}
        note={t.ctl === null ? "Needs a few sessions" : `Fitness ${Math.round(t.ctl)} · Fatigue ${Math.round(t.atl ?? 0)}`}
        meter={
          t.ctl === null ? undefined : (
            <div className="meter" aria-hidden style={{ background: "none", display: "grid", gap: 3, height: 9, margin: "14px 0 10px" }}>
              <span style={{ height: 3, width: `${((t.ctl ?? 0) / top) * 100}%`, background: "#2563eb", borderRadius: 3 }} />
              <span style={{ height: 3, width: `${((t.atl ?? 0) / top) * 100}%`, background: "#db2777", borderRadius: 3 }} />
            </div>
          )
        }
      />
    </div>
  );
}

function readinessCount(m: Metrics) {
  const signals = (["hrv", "resting_hr", "sleep_hours"] as const).filter((k) => m.today[k] !== null);
  const ok = signals.filter((k) => !m.flags.some((f) => f.metric === k)).length;
  return { ok, of: signals.length };
}

function lastGenerationError(day: DayRecord): string | null {
  const last = [...day.events].reverse().find((e) => e.type === "generate" || e.type === "generate_failed");
  return last?.type === "generate_failed" ? last.detail : null;
}

function Sessions14({ m }: { m: Metrics }) {
  return (
    <section className="panel lift" aria-label="Sessions in the last 14 days">
      <div className="spread">
        <span className="label">Last 14 days</span>
        <span className="small muted">{m.activities14.length} sessions</span>
      </div>
      {m.activities14.length === 0 ? (
        <p className="small muted">Nothing from intervals.icu yet.</p>
      ) : (
        <table className="t">
          <tbody>
            {m.activities14.slice(0, 10).map((a) => (
              <tr key={a.id}>
                <td style={{ width: 22 }}>
                  <span className={`sport-dot ${sportKey(a.sport)}`} style={{ display: "inline-block", marginTop: 5 }} />
                </td>
                <td>
                  <div style={{ fontWeight: 600 }}>
                    {dayLabel(a.date)} · {a.type}
                    {a.hard ? <span className="chip hard" style={{ marginLeft: 8, padding: "1px 8px" }}>hard</span> : null}
                  </div>
                  <div className="small muted num">
                    {a.distance_km !== null ? `${a.distance_km} km · ` : ""}load {fmt(a.load)} · HR {fmt(a.avg_hr)}
                    {a.avg_watts !== null ? ` · ${a.avg_watts} W` : ""}
                    {a.pace_per_100m ? ` · ${a.pace_per_100m}/100m` : ""}
                    {a.pace_per_km ? ` · ${a.pace_per_km}/km` : ""}
                  </div>
                </td>
                <td className="num" style={{ fontWeight: 700 }}>
                  {a.minutes === null ? "–" : `${a.minutes} min`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {m.hidden_activities > 0 && (
        <p className="small" style={{ color: "var(--warn)", marginTop: 8 }}>
          {m.hidden_activities} activities came from Strava and can't be read. Link Garmin to intervals.icu directly.
        </p>
      )}
    </section>
  );
}

export function Today() {
  const date = localDate();
  const [data, setData] = useState<TodayResponse | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [offlineSince, setOfflineSince] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [generating, setGenerating] = useState<number | null>(null);
  const [editCheckin, setEditCheckin] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [d, s] = await Promise.all([api.today(date), api.settings().catch(() => null)]);
      setData(d);
      if (s) setSettings(s);
      setOfflineSince(null);
      save("lastToday", { savedAt: new Date().toISOString(), data: d } satisfies Cached);
    } catch (e) {
      const cached = load<Cached>("lastToday");
      if (cached) {
        setData(cached.data);
        setOfflineSince(cached.savedAt);
      }
      if (!(e instanceof ApiError && e.status === 0 && cached)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [date]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function skipPending() {
    setError(null);
    try {
      await api.skipPending(date);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function generate(fill = false) {
    setError(null);
    setGenerating(0);
    try {
      const { jobId } = await api.generate(date, fill);
      const job = await waitForJob(jobId, setGenerating);
      if (job.status === "error") setError(job.error ?? "Generation failed");
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setGenerating(null);
    }
  }

  async function submitCheckin(c: CheckIn) {
    setBusy(true);
    setError(null);
    try {
      const { day } = await api.checkin(date, c);
      setData((d) => (d ? { ...d, day } : d));
      setEditCheckin(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      return;
    }
    setBusy(false);
    await generate();
  }

  async function submitFeedback(f: Feedback) {
    setBusy(true);
    setError(null);
    try {
      const { day, matchError } = await api.feedback(date, f);
      setData((d) => (d ? { ...d, day } : d));
      if (matchError) setError(`Feedback saved. Could not check intervals.icu for the activity: ${matchError}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function sendToWatch(session = 1) {
    setSending(true);
    setError(null);
    try {
      const { day } = await api.sendWorkout(date, session);
      setData((d) => (d ? { ...d, day } : d));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  }

  const day = data?.day;
  const m = data?.metrics;
  const weekdayName = WEEKDAYS[(new Date().getDay() + 6) % 7];
  const todayPlan = settings?.schedule[weekdayName];
  const rc = m ? readinessCount(m) : null;
  const heading = new Date().toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
  const nextRace = settings?.races.find((r) => r.priority === "A") ?? settings?.races[0];
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const first = settings?.name?.trim().split(/\s+/)[0];
  const sub = !day
    ? ""
    : day.plan
      ? "Your session is ready."
      : day.checkin
        ? "Check-in saved. Write today's session when you are ready."
        : "Answer a few quick questions and TriCoach writes today's session.";

  return (
    <main>
      <header className="band">
        <div className="head-row">
          <div>
            <div className="label">
              {heading}
              {settings ? ` · ${settings.phase.replace("_", " ")} phase` : ""}
              {nextRace?.name ? ` · ${nextRace.name}` : ""}
            </div>
            <h1>
              {greeting}
              {first ? `, ${first}` : ""}
            </h1>
            {sub && <p className="sub">{sub}</p>}
          </div>
          {rc && rc.of > 0 && (
            <span className={`ready${rc.ok === rc.of ? "" : " warn"}`}>
              {rc.ok} of {rc.of} signals in your normal range
            </span>
          )}
        </div>
      </header>

      <div className="page">
        {offlineSince && <div className="panel notice small">Offline. Showing data saved {new Date(offlineSince).toLocaleString()}.</div>}
        <ErrorBox message={error} />
        {loading && !data && (
          <>
            <div className="metrics">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="skeleton" style={{ height: 132 }} />
              ))}
            </div>
            <div className="today">
              <div className="skeleton" style={{ height: 460 }} />
              <div className="skeleton" style={{ height: 460 }} />
            </div>
          </>
        )}

        {data && day && m && (
          <>
            <Tiles m={m} />
            <div className="today">
              <div className="stack">
                {generating !== null ? (
                  <section className="panel writing" role="status">
                    <span className="dots" aria-hidden>
                      <i />
                      <i />
                      <i />
                    </span>
                    <div>
                      <strong style={{ fontSize: 17 }}>Writing today's session</strong>
                      <div className="small muted">
                        Reading your data and checking the rules{generating > 0 ? ` · ${generating} s` : ""}
                      </div>
                    </div>
                  </section>
                ) : day.plan && !editCheckin ? (
                  <>
                    <SessionPanel day={day} metrics={m} offline={!!offlineSince} sending={sending} onSend={() => sendToWatch(1)} />
                    {(day.plans_extra ?? []).map((_, i) => (
                      <SessionPanel key={i} which={i + 2} day={day} metrics={m} offline={!!offlineSince} sending={sending} onSend={() => sendToWatch(i + 2)} />
                    ))}
                    {(day.pending_sessions ?? []).length > 0 && (() => {
                      const names = (day.pending_sessions ?? []).map((x) => (x.sport ? (SPORT_NAME[x.sport] ?? x.sport).toLowerCase() : "the session")).join(" and ");
                      return (
                      <section className="panel lift" role="alert" style={{ borderColor: "var(--warn)" }}>
                        <span className="label" style={{ color: "var(--warn)" }}>Needs your decision</span>
                        <p style={{ fontWeight: 700, fontSize: 17, marginTop: 6 }}>
                          Your {names} session{(day.pending_sessions ?? []).length > 1 ? "s" : ""} did not fit
                        </p>
                        <ul className="small" style={{ margin: "8px 0 14px", paddingLeft: 18 }}>
                          {(day.pending_sessions ?? []).flatMap((x, i) => x.reasons.map((r, k) => <li key={`${i}-${k}`}>{r}</li>))}
                        </ul>
                        <div className="btn-row">
                          <button type="button" className="primary" disabled={!!offlineSince} onClick={() => generate(true)}>
                            {(day.pending_sessions ?? []).some((x) => x.can_lift) ? `Write ${names} anyway` : "Try again"}
                          </button>
                          <button type="button" onClick={skipPending}>
                            Skip {names}
                          </button>
                        </div>
                        <p className="small muted" style={{ marginTop: 10 }}>
                          {(day.pending_sessions ?? []).some((x) => x.can_lift)
                            ? "Writing it anyway lifts your daily and weekly load limits for that session only, and it will be marked as above your limit. "
                            : "Trying again rewrites only the missing session. "}
                          Skipping keeps the other sessions. You can change your mind later with "Change check-in".
                        </p>
                      </section>
                      );
                    })()}
                    {day.feedback ? (
                      <section className="panel lift">
                        <span className="label">Your feedback</span>
                        <p style={{ fontWeight: 700, fontSize: 17, textTransform: "capitalize" }}>
                          {day.feedback.followed.replace("_", " ")}
                          <span style={{ textTransform: "none", fontWeight: 400 }}>{day.feedback.reason ? `: ${day.feedback.reason}` : ""}</span>
                        </p>
                        <p className="small muted num" style={{ marginTop: 4 }}>
                          RPE {fmt(day.feedback.rpe)} · feel {fmt(day.feedback.feel)}/5
                        </p>
                        {day.matched_activity ? (
                          <p className="small" style={{ marginTop: 10 }}>
                            <span className={`sport-dot ${sportKey(day.matched_activity.sport)}`} style={{ display: "inline-block", marginRight: 8 }} />
                            Recorded {SPORT_NAME[day.matched_activity.sport] ?? day.matched_activity.type}:{" "}
                            <span className="num">
                              {fmt(day.matched_activity.minutes, "min")} · load {fmt(day.matched_activity.load)}
                            </span>
                          </p>
                        ) : (
                          <p className="small muted" style={{ marginTop: 10 }}>
                            No recorded activity matched yet. History can check again later.
                          </p>
                        )}
                      </section>
                    ) : (
                      !offlineSince && <FeedbackForm busy={busy} onSubmit={submitFeedback} />
                    )}
                    {!offlineSince && !day.feedback && (
                      <button className="link" style={{ alignSelf: "flex-start" }} onClick={() => setEditCheckin(true)}>
                        Change check-in and rewrite the session
                      </button>
                    )}
                  </>
                ) : day.checkin && !editCheckin ? (
                  <section className="panel">
                    <span className="label">Check-in saved</span>
                    {lastGenerationError(day) && lastGenerationError(day) !== error && <ErrorBox message={`Last attempt failed: ${lastGenerationError(day)}`} />}
                    <div className="actions" style={{ marginTop: 12 }}>
                      <button className="primary" onClick={() => generate()} disabled={!!offlineSince}>
                        Write today's session
                      </button>
                      <button onClick={() => setEditCheckin(true)}>Edit check-in</button>
                    </div>
                  </section>
                ) : (
                  !offlineSince && (
                    <CheckInForm
                      initial={day.checkin}
                      preset={{ minutes: todayPlan?.minutes ?? null, place: todayPlan?.usual ?? null, poolLength: m.last_pool_length ?? null }}
                      busy={busy}
                      onSubmit={submitCheckin}
                    />
                  )
                )}
                {editCheckin && (
                  <button className="link" style={{ alignSelf: "flex-start" }} onClick={() => setEditCheckin(false)}>
                    Cancel
                  </button>
                )}
              </div>

              <div className="stack">
                <section className="panel lift" aria-label="Fitness trend">
                  <div className="spread">
                    <span className="label">Fitness · fatigue · form</span>
                    <span className="small muted">6 weeks</span>
                  </div>
                  <TrendChart trend={m.trend ?? []} />
                </section>
                <section className="panel lift" aria-label="Week load">
                  <WeekLoad date={date} activities={m.activities14} />
                </section>
                <Sessions14 m={m} />
                <details className="small muted">
                  <summary>How readiness is judged</summary>
                  <p style={{ marginTop: 6 }}>{m.flag_rule}</p>
                </details>
              </div>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
