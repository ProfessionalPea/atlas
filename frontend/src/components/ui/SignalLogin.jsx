import { useCallback, useState } from "react";
import useMobileLayout from "../../lib/useMobileLayout.js";
import AtlasIcon from "./AtlasIcon.jsx";
import "./signal-login.css";

// The arrival begins when the actual artwork is loaded, not while it is still
// downloading. The same responsive image is reused for the authenticated handoff.
function SignalArtwork({ animated = false }) {
  const [ready, setReady] = useState(false);
  const checkCachedImage = useCallback(node => {
    if (node?.complete && node.naturalWidth > 0) setReady(true);
  }, []);
  return (
    <div className="signal-art" data-animated={animated ? "true" : "false"}
      data-art-ready={ready ? "true" : "false"} aria-hidden="true">
      <picture>
        <source media="(max-width: 700px)" srcSet="/studio/signal-controller-small.webp" />
        <img ref={checkCachedImage} src="/studio/signal-controller.webp" alt="" width="1586" height="992"
          fetchPriority={animated ? "high" : "auto"} decoding="async"
          onLoad={() => setReady(true)} onError={() => setReady(true)} />
      </picture>
      <span className="signal-shade" />
      <span className="signal-light" />
      <span className="signal-auth-light" />
    </div>
  );
}

export function SignalEntryVeil({ onComplete }) {
  return (
    <div className="signal-entry-veil" aria-hidden="true"
      onAnimationEnd={event => {
        if (event.target === event.currentTarget) onComplete();
      }}>
      <SignalArtwork />
    </div>
  );
}

export default function SignalLogin({ username, password, onUsername, onPassword, onSubmit, busy, error }) {
  const mobile = useMobileLayout();
  const [showPassword, setShowPassword] = useState(false);
  return (
    <main className="signal-login" data-authenticating={busy ? "true" : "false"}>
      <SignalArtwork animated />
      <section className="signal-content" aria-labelledby="signal-title">
        <div className="signal-brand">
          <img src="/favicon.svg" alt="" width="45" height="45" />
          <span>Atlas</span>
        </div>
        <h1 id="signal-title">Sign in to Atlas</h1>
        <p className="signal-intro">Enter your workspace credentials to continue.</p>
        <form onSubmit={onSubmit} className="signal-form" aria-busy={busy}>
          <div>
            <label htmlFor="atlas-login-username">Username</label>
            <input id="atlas-login-username" name="username" type="text" autoComplete="username" required autoFocus={!mobile}
              disabled={busy} value={username} onChange={e => onUsername(e.target.value)} />
          </div>
          <div>
            <label htmlFor="atlas-login-password">Password</label>
            <div className="signal-password">
              <input id="atlas-login-password" name="password" type={showPassword ? "text" : "password"}
                autoComplete="current-password" required disabled={busy} value={password} onChange={e => onPassword(e.target.value)}
                aria-describedby={error ? "atlas-login-error" : undefined} />
              <button className="signal-password-toggle" type="button" disabled={busy} aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword} onClick={() => setShowPassword(v => !v)}>
                <AtlasIcon name={showPassword ? "visibility_off" : "visibility"} size={19} />
              </button>
            </div>
          </div>
          {error && <div id="atlas-login-error" className="signal-error" role="alert">
            <AtlasIcon name="error" size={17} /><span>{error}</span>
          </div>}
          <button className="signal-submit" type="submit" disabled={busy}>
            {busy && <span className="signal-spinner" aria-hidden="true" />}
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
      </section>
    </main>
  );
}
