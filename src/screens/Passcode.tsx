import { useState } from "react";
import { api, setPasscode, startDemo } from "../api";
import { ErrorBox, Logo } from "../components/ui";

export function Passcode({ onDone }: { onDone: () => void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (await api.checkPasscode(value)) {
        setPasscode(value);
        onDone();
      } else {
        setError("That passcode is not right.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="signin">
      <div className="signin-art">
        <div className="brandline">
          <Logo />
          <span className="wordmark" style={{ color: "#fff" }}>
            TriCoach
          </span>
        </div>
        <h1>Your daily session, from your data.</h1>
        <p>Each morning TriCoach reads your watch data, asks what the watch can't measure, and writes the day's swim, bike or run.</p>
        <ul>
          <li>Reads your Garmin data through intervals.icu</li>
          <li>Zones and paces measured from your own sessions</li>
          <li>Sends the workout to your watch</li>
        </ul>
      </div>
      <div className="signin-form">
        <section className="panel">
          <span className="label">Just looking?</span>
          <p style={{ marginTop: 4 }}>
            Try it with a made-up athlete and six weeks of generated data. No passcode, nothing to install, and nothing you do reaches a real account.
          </p>
          <button
            className="primary"
            style={{ width: "100%", marginTop: 16, minHeight: 52 }}
            onClick={() => {
              startDemo();
              onDone();
            }}
          >
            Try the demo
          </button>
        </section>

        <form className="panel" onSubmit={submit}>
          <span className="label">Athletes</span>
          <label className="field">
            <span className="label">Passcode</span>
            <input type="password" autoComplete="current-password" value={value} onChange={(e) => setValue(e.target.value)} />
          </label>
          <button disabled={busy || !value} style={{ width: "100%", marginTop: 16, minHeight: 50 }}>
            {busy ? "Checking..." : "Sign in"}
          </button>
          <ErrorBox message={error} />
        </form>
      </div>
    </main>
  );
}
