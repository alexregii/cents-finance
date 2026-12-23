import {useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {KeyRound, LockKeyhole, RefreshCw} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import {readAppPreferences} from "../../shared/lib/appPreferences";
import {useI18n} from "../../shared/i18n/catalog";
import {LanguageSelector} from "../../shared/i18n/LanguageSelector";

import {SetupWizard} from "./SetupWizard";

const DEMO_USERNAME = "demo";
const DEMO_PASSWORD = "Cents-Demo-2026!";

export function LoginScreen({
  mode = "login",
  codeRequired = false,
  demoMode = false,
  passkeysEnabled = false,
  busy,
  error,
  notice = "",
  unavailable,
  onLogin,
  onPasskeyLogin,
  onSetup,
  onRetry,
}: {
  codeRequired?: boolean;
  mode?: "login" | "setup";
  demoMode?: boolean;
  passkeysEnabled?: boolean;
  busy: boolean;
  error: string;
  notice?: string;
  unavailable: boolean;
  onLogin: (username: string, password: string, remember?: boolean) => void;
  onPasskeyLogin?: (username: string, remember: boolean) => void;
  onSetup?: React.ComponentProps<typeof SetupWizard>["onSetup"];
  onRetry: () => void;
}) {
  const {t} = useI18n();
  const [username, setUsername] = useState("");
  const [remember, setRemember] = useState(false);
  const [passkeyPending, setPasskeyPending] = useState(false);
  const [localError, setLocalError] = useState("");
  const usernameRef = useRef<HTMLInputElement>(null);
  const isSetup = mode === "setup";
  const usingPasskey = busy && passkeyPending;

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = readAppPreferences().preferences.theme;
  }, []);

  useLayoutEffect(() => {
    setLocalError("");
  }, [mode, error, notice]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setLocalError("");
    setPasskeyPending(false);
    const trimmed = username.trim();
    if (!trimmed) {
      setLocalError(t("auth.usernameRequired"));
      usernameRef.current?.focus();
      return;
    }
    const values = new FormData(event.currentTarget);
    const password = String(values.get("password") ?? "");
    if (!password) {
      setLocalError(t("auth.passwordRequired"));
      return;
    }
    onLogin(trimmed, password, remember);
  };

  const displayError = localError || error;
  const displayNotice = displayError ? "" : notice;
  if (isSetup && onSetup && !unavailable) return <SetupWizard {...{busy, error, onSetup, codeRequired}} />;

  return (
    <main className="auth-screen" id="main-content">
      <div className="auth-content">
        <div className="auth-topbar">
          <div className="auth-brand">
            <span className="auth-brand-mark" aria-hidden="true"><img src="/brand/logo.svg?v=3" alt="" /></span>
            <strong>{t("brand.name")}</strong>
          </div>
          <LanguageSelector className="auth-language" />
        </div>
        <section className="auth-panel" aria-labelledby="auth-title">
          <div className="auth-heading">
            <span className="auth-heading-icon" aria-hidden="true">
              {usingPasskey ? <KeyRound /> : <LockKeyhole />}
            </span>
            <div>
              <h1 id="auth-title">{t("auth.loginTitle")}</h1>
              <p>{t(passkeysEnabled ? "auth.passkeyHint" : "auth.loginSubtitle")}</p>
            </div>
          </div>
          {demoMode && !unavailable && !isSetup ? (
            <div className="auth-demo" role="status">
              <p className="auth-demo__title">{t("demo.banner")}</p>
              <dl className="auth-demo__credentials">
                <div>
                  <dt>{t("demo.credentials.user")}</dt>
                  <dd><code>{DEMO_USERNAME}</code></dd>
                </div>
                <div>
                  <dt>{t("demo.credentials.password")}</dt>
                  <dd><code>{DEMO_PASSWORD}</code></dd>
                </div>
              </dl>
              <Button variant="primary" fullWidth disabled={busy} onClick={() => onLogin(DEMO_USERNAME, DEMO_PASSWORD)}>
                {t("api.demo_enter")}
              </Button>
            </div>
          ) : null}
          {unavailable ? (
            <div className="auth-unavailable">
              {error ? <p role="alert" className="message error">{error}</p> : null}
              <Button variant="secondary" fullWidth onClick={onRetry}>
                <RefreshCw aria-hidden="true" />
                {t("auth.retryConnection")}
              </Button>
            </div>
          ) : (
            <form className="auth-form" onSubmit={handleSubmit}>
              <label className="ui-field">
                <span className="ui-field__label">{t("auth.username")}</span>
                <input
                  ref={usernameRef}
                  className="ui-input"
                  name="username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  autoComplete={passkeysEnabled ? "username webauthn" : "username"}
                  required
                  disabled={busy}
                />
              </label>
              <label className="ui-field">
                <span className="ui-field__label">{t("auth.password")}</span>
                <input
                  className="ui-input"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  disabled={busy}
                />
              </label>
              {!demoMode && <label className="auth-remember">
                <input type="checkbox" checked={remember} disabled={busy} onChange={(event) => setRemember(event.target.checked)} />
                {t("auth.remember")}
              </label>}
              {displayError ? <p role="alert" className="message error auth-error">{displayError}</p> : null}
              {displayNotice ? <p role="status" className="auth-notice">{displayNotice}</p> : null}
              {passkeysEnabled && onPasskeyLogin && (
                <Button type="button" variant="primary" fullWidth disabled={busy} loading={usingPasskey}
                  loadingLabel={t("auth.passkeyWaiting")} onClick={() => {
                    setLocalError("");
                    setPasskeyPending(true);
                    onPasskeyLogin(username.trim(), remember);
                  }}>
                  <KeyRound aria-hidden="true" />
                  {t("auth.signInWithPasskey")}
                </Button>
              )}
              <Button type="submit" variant={passkeysEnabled ? "secondary" : "primary"} fullWidth
                disabled={busy} loading={busy && !usingPasskey} loadingLabel={t("auth.submitting")}>
                {t(passkeysEnabled ? "auth.usePasswordInstead" : "auth.submitLogin")}
              </Button>
              <p className="auth-note">{t("auth.noPublicSignup")}</p>
            </form>
          )}
        </section>
      </div>
    </main>
  );
}
