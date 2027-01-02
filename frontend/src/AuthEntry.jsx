import { Component, lazy, Suspense, useRef, useState } from "react";
import SignalLogin, { SignalEntryVeil } from "./components/ui/SignalLogin.jsx";
import { signIn } from "./lib/signIn.js";

const loadWorkspace = () => import("./WorkspaceEntry.jsx");
const Workspace = lazy(loadWorkspace);

class WorkspaceErrorBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="min-h-screen bg-bg-base text-text-main grid place-items-center p-6">
      <section className="max-w-md space-y-4" role="alert">
        <h1 className="text-xl font-semibold">Could not load Atlas</h1>
        <p>Your saved session has not been cleared. Reload the workspace to retry.</p>
        <button className="rounded-lg bg-btn-primary text-btn-primary-fg px-4 py-2" onClick={() => window.location.reload()}>Reload Atlas</button>
      </section>
    </main>;
  }
}

function SessionLoading() {
  return <div className="min-h-screen bg-bg-base text-text-main flex items-center justify-center" role="status">
    <img src="/favicon.svg" alt="Atlas" className="w-10 h-10" />
    <span className="sr-only">Loading your workspace</span>
  </div>;
}

export default function AuthEntry() {
  const [hasSession, setHasSession] = useState(() => Boolean(localStorage.getItem("atlas_auth_token")));
  const [session, setSession] = useState(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  async function submit(event) {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      // Fetch code while the credential exchange is in flight, not on every
      // anonymous visit. No private data is fetched until authentication.
      void loadWorkspace().catch(() => {});
      const verified = await signIn(username, password);
      setSession(verified);
      setPassword("");
      setHasSession(true);
    } catch (err) {
      setError(err.message || "Invalid credentials.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  if (!hasSession) return <SignalLogin username={username} password={password} busy={busy} error={error}
    onUsername={value => { setUsername(value); setError(""); }}
    onPassword={value => { setPassword(value); setError(""); }} onSubmit={submit} />;
  return <WorkspaceErrorBoundary>
    <Suspense fallback={session ? <><SessionLoading /><SignalEntryVeil onComplete={() => {}} /></> : <SessionLoading />}>
      <Workspace initialSession={session} />
    </Suspense>
  </WorkspaceErrorBoundary>;
}
