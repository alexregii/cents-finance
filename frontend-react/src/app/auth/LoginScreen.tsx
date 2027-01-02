import {useLayoutEffect, useRef, useState, type FocusEvent, type FormEvent} from "react";
import {KeyRound, LockKeyhole, RefreshCw} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import {readAppPreferences} from "../../shared/lib/appPreferences";
import {useI18n} from "../../shared/i18n/catalog";
import {LanguageSelector} from "../../shared/i18n/LanguageSelector";

import {SetupWizard} from "./SetupWizard";

const DEMO_USERNAME = "demo";
const DEMO_PASSWORD = "Cents-Demo-2026!";

function revealDemoControl({target}: FocusEvent<HTMLElement>) {
  // WebKit and Firefox can leave part of a tab stop below the fold on the long demo form.
  requestAnimationFrame(() => {
    if (document.activeElement !== target || !target.matches(":focus-visible")) return;
    const box = target.getBoundingClientRect();
    if (box.top < 0 || box.bottom > window.innerHeight) target.scrollIntoView({block: "nearest", inline: "nearest"});
  });
}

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
  onDismissFeedback,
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
  onDismissFeedback: () => void;
}) {
  const {t} = useI18n();
  const [username, setUsername] = useState("");
  const [remember, setRemember] = useState(false);
  const [passkeyPending, setPasskeyPending] = useState(false);
  const [localError, setLocalError] = useState<"auth.usernameRequired" | "auth.passwordRequired">();
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const isSetup = mode === "setup";
  const usingPasskey = busy && passkeyPending;
  const demoPassword = demoMode && !passkeysEnabled;

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = readAppPreferences().preferences.theme;
  }, []);

  useLayoutEffect(() => {
    setLocalError(undefined);
  }, [mode, error, notice]);

  useLayoutEffect(() => {
    // Two submissions can arrive before React disables the controls.
    submitting.current = busy;
    if (busy || !passkeyPending) return;
    setPasskeyPending(false);
    const active = document.activeElement;
    if (active !== document.body && !usernameRef.current?.form?.contains(active)) return;
    (username.trim() ? passwordRef : usernameRef).current?.focus();
  }, [busy, passkeyPending, username]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current) return;
    const trimmed = username.trim();
    if (!trimmed) {
      setLocalError("auth.usernameRequired");
      usernameRef.current?.focus();
      return;
    }
    const values = new FormData(event.currentTarget);
    const password = String(values.get("password") ?? "");
    if (!password) {
      setLocalError("auth.passwordRequired");
      passwordRef.current?.focus();
      return;
    }
    submitting.current = true;
    onLogin(trimmed, password, remember);
  };

  const displayError = localError ? t(localError) : error;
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
        <section className="auth-panel" aria-labelledby="auth-title" onFocus={demoMode ? revealDemoControl : undefined}>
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
                  <dt>{t("auth.username")}</dt>
                  <dd><code>{DEMO_USERNAME}</code></dd>
                </div>
                <div>
                  <dt>{t("auth.password")}</dt>
                  <dd><code>{DEMO_PASSWORD}</code></dd>
                </div>
              </dl>
              <Button variant="primary" fullWidth disabled={busy} onClick={() => {
                if (submitting.current) return;
                submitting.current = true;
                onLogin(DEMO_USERNAME, DEMO_PASSWORD);
              }}>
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
            <form className="auth-form" onSubmit={handleSubmit} onChange={() => {
              setLocalError(undefined);
              if (error || notice) onDismissFeedback();
            }}>
              <label className="ui-field">
                <span className="ui-field__label">{t("auth.username")}</span>
                <input
                  ref={usernameRef}
                  className="ui-input"
                  name="username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  autoComplete={passkeysEnabled ? "username webauthn" : "username"}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="next"
                  required
                  disabled={busy}
                />
              </label>
              <label className="ui-field">
                <span className="ui-field__label">{t("auth.password")}</span>
                <input
                  ref={passwordRef}
                  className="ui-input"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  enterKeyHint="go"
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
                    if (submitting.current) return;
                    submitting.current = true;
                    setLocalError(undefined);
                    setPasskeyPending(true);
                    onPasskeyLogin(username.trim(), remember);
                  }}>
                  <KeyRound aria-hidden="true" />
                  {t("auth.signInWithPasskey")}
                </Button>
              )}
              <Button type="submit" variant={passkeysEnabled || demoMode ? "secondary" : "primary"} fullWidth
                className={demoPassword ? "auth-demo-alternative" : undefined}
                disabled={busy} loading={busy && !usingPasskey} loadingLabel={t("auth.submitting")}>
                {t(passkeysEnabled ? "auth.usePasswordInstead" : demoPassword ? "auth.signInWithPassword" : "auth.submitLogin")}
              </Button>
              <p className="auth-note">{t("auth.noPublicSignup")}</p>
            </form>
          )}
        </section>
      </div>
    </main>
  );
}
