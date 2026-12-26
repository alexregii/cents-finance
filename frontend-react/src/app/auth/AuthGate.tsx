import {useCallback, useEffect, useRef, useState, type ReactNode} from "react";
import {ApiError, AUTH_INVALIDATED_EVENT, clearSession, setCsrfToken} from "../../shared/api/client";
import {clearStoredPayloads} from "../../shared/api/offline";
import {useRequestScope} from "../../shared/hooks/useLatestRead";
import {errorMessage} from "../../shared/lib/errors";
import {classifyWebAuthnError, getPasskeyCredential, isWebAuthnSupported} from "../../shared/lib/webauthn";
import {t, useI18n} from "../../shared/i18n/catalog";
import {setLedgerTimeZone} from "../../format";
import {authApi, type AuthSession, type SetupOptions, type Credentials} from "./api";
import {LoginScreen} from "./LoginScreen";

const logoutKey = "miscuentas.auth.logout_at";
const authenticatedKey = "miscuentas.auth.was_authenticated";

function storeMarker(key: string, value?: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* The server session remains authoritative. */ }
}

function hadAuthenticatedSession() {
  try {return localStorage.getItem(authenticatedKey) === "true";} catch {return false;}
}

export type AuthGateMeta = {demoMode: boolean};

type GateState =
  | {status: "checking"}
  | {status: "unavailable"; error: string; demoMode: boolean; passkeysEnabled: boolean}
  | {status: "anonymous" | "logging-in"; error: string; notice?: string; setupRequired: boolean; demoMode: boolean; passkeysEnabled: boolean}
  | {status: "authenticated"; expiresAt: string | null; demoMode: boolean; passkeysEnabled: boolean};

export function AuthGate({children}: {children: (logout: () => Promise<void>, meta?: AuthGateMeta) => ReactNode}) {
  const {t: tr} = useI18n();
  const [gate, setGate] = useState<GateState>({status: "checking"});
  const auth = useRequestScope();
  const needsCsrf = useRef(false);

  const refreshCsrf = useCallback(async () => {
    const {signal} = auth;
    const session = await authApi.session(signal);
    signal.throwIfAborted();
    setCsrfToken(session.csrf_token);
    needsCsrf.current = false;
  }, [auth]);
  const [codeRequired, setCodeRequired] = useState(false);

  const markAnonymous = useCallback((
    error: string,
    broadcast = true,
    token = "",
    setupRequired = false,
    demoMode?: boolean,
    passkeysEnabled?: boolean,
  ) => {
    auth.invalidate();
    needsCsrf.current = !token;
    setCsrfToken(token);
    if (broadcast) storeMarker(logoutKey, String(Date.now()));
    storeMarker(authenticatedKey);
    void clearSession();
    setGate((prev) => ({
      status: "anonymous",
      error,
      notice: "",
      setupRequired,
      demoMode: demoMode ?? ("demoMode" in prev ? prev.demoMode : false),
      passkeysEnabled: passkeysEnabled ?? ("passkeysEnabled" in prev ? prev.passkeysEnabled : false),
    }));
  }, [auth]);

  const applySession = useCallback((session: AuthSession) => {
    const setupRequired = Boolean(session.setup_required);
    setCodeRequired(Boolean(session.setup_code_required));
    const demoMode = Boolean(session.demo_mode);
    const passkeysEnabled = Boolean(session.passkeys_enabled);
    if (setupRequired || (session.required && !session.authenticated)) {
      const message = !setupRequired && hadAuthenticatedSession() ? t("auth.expired") : "";
      markAnonymous(message, false, session.csrf_token, setupRequired, demoMode, passkeysEnabled);
      return;
    }
    setLedgerTimeZone(session.time_zone);
    setCsrfToken(session.csrf_token);
    storeMarker(authenticatedKey, session.authenticated ? "true" : undefined);
    storeMarker(logoutKey);
    setGate({status: "authenticated", expiresAt: session.expires_at, demoMode, passkeysEnabled});
  }, [markAnonymous]);

  const authenticate = useCallback(async (credentials?: Credentials, setup?: SetupOptions) => {
    const current = auth.begin();
    const isSetup = Boolean(credentials && setup);
    setGate((prev) => {
      if (!credentials) return {status: "checking"};
      const demoMode = "demoMode" in prev ? prev.demoMode : false;
      const passkeysEnabled = "passkeysEnabled" in prev ? prev.passkeysEnabled : false;
      return {status: "logging-in", error: "", notice: "", setupRequired: isSetup, demoMode, passkeysEnabled};
    });
    try {
      if (credentials && needsCsrf.current) {
        await refreshCsrf();
        if (!current()) return;
      }
      const session = credentials
        ? (setup ? await authApi.setup({...credentials, ...setup}) : await authApi.login(credentials))
        : await authApi.session(auth.signal);
      if (!current()) return;
      applySession(session);
    } catch (reason) {
      if (!current()) return;
      setGate((prev) => {
        const demoMode = "demoMode" in prev ? prev.demoMode : false;
        const passkeysEnabled = "passkeysEnabled" in prev ? prev.passkeysEnabled : false;
        if (!credentials) return {status: "unavailable", error: t("auth.sessionCheckFailed"), demoMode, passkeysEnabled};
        return {
          status: "anonymous",
          setupRequired: isSetup && !(reason instanceof ApiError && reason.status === 409),
          demoMode,
          passkeysEnabled,
          notice: "",
          error: errorMessage(reason, t(isSetup ? "auth.setupFailed" : "auth.loginFailed")),
        };
      });
    }
  }, [applySession, auth, refreshCsrf]);

  const authenticatePasskey = useCallback(async (username: string, remember: boolean) => {
    if (!isWebAuthnSupported()) {
      setGate((prev) => ({
        status: "anonymous",
        setupRequired: false,
        demoMode: "demoMode" in prev ? prev.demoMode : false,
        passkeysEnabled: "passkeysEnabled" in prev ? prev.passkeysEnabled : true,
        notice: "",
        error: t("auth.passkeyUnsupported"),
      }));
      return;
    }
    const current = auth.begin();
    setGate((prev) => ({
      status: "logging-in",
      error: "",
      notice: "",
      setupRequired: false,
      demoMode: "demoMode" in prev ? prev.demoMode : false,
      passkeysEnabled: "passkeysEnabled" in prev ? prev.passkeysEnabled : true,
    }));
    try {
      if (needsCsrf.current) {
        await refreshCsrf();
        if (!current()) return;
      }
      const start = await authApi.passkeyLoginStart(username);
      if (!current()) return;
      const credential = await getPasskeyCredential(start.publicKey, auth.signal);
      if (!current()) return;
      const session = await authApi.passkeyLoginFinish(start.challenge_id, credential, remember);
      if (!current()) return;
      applySession(session);
    } catch (reason) {
      if (!current()) return;
      let error = "";
      let notice = "";
      if (reason instanceof ApiError) {
        error = errorMessage(reason, t("auth.passkeyLoginFailed"));
      } else {
        const kind = classifyWebAuthnError(reason);
        if (kind === "cancelled") notice = t("auth.passkeyCancelled");
        else if (kind === "unsupported") error = t("auth.passkeyUnsupported");
        else error = t("auth.passkeyLoginFailed");
      }
      setGate((prev) => ({
        status: "anonymous",
        setupRequired: false,
        demoMode: "demoMode" in prev ? prev.demoMode : false,
        passkeysEnabled: "passkeysEnabled" in prev ? prev.passkeysEnabled : true,
        error,
        notice,
      }));
    }
  }, [applySession, auth, refreshCsrf]);

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    window.addEventListener(AUTH_INVALIDATED_EVENT, () => markAnonymous(t("auth.expired")), {signal});
    window.addEventListener("storage", (event) => {
      if (event.key === logoutKey && event.newValue) {
        markAnonymous(t("auth.closedOtherTab"), false);
      }
    }, {signal});
    // Purge financial responses left on disk by older builds before mounting the ledger.
    clearStoredPayloads(false);
    void authenticate();
    return () => controller.abort();
  }, [authenticate, markAnonymous]);

  useEffect(() => {
    if (gate.status !== "authenticated" || !gate.expiresAt) return;
    const expires = Date.parse(gate.expiresAt);
    if (!Number.isFinite(expires)) return;
    let timer: number;
    const schedule = () => {
      const remaining = expires - Date.now();
      if (remaining <= 0) markAnonymous(t("auth.expired"));
      else timer = window.setTimeout(schedule, Math.min(remaining, 2_147_000_000));
    };
    schedule();
    const visible = () => {
      if (document.visibilityState === "visible" && Date.now() >= expires) schedule();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [gate, markAnonymous]);

  const logout = async () => {
    const current = auth.begin();
    try {
      const session = await authApi.logout();
      if (current()) {
        markAnonymous("", true, session.csrf_token, Boolean(session.setup_required), Boolean(session.demo_mode), Boolean(session.passkeys_enabled));
      }
    } catch (reason) {
      if (current() && !(reason instanceof ApiError && reason.status === 401)) throw reason;
    }
  };

  if (gate.status === "authenticated") return children(logout, {demoMode: gate.demoMode});
  if (gate.status === "checking") {
    return <main className="auth-screen" aria-busy="true"><p role="status">{tr("auth.checking")}</p></main>;
  }
  const setupRequired = gate.status !== "unavailable" && gate.setupRequired;
  const notice = gate.status !== "unavailable" ? gate.notice || "" : "";
  return (
    <LoginScreen
      codeRequired={codeRequired}
      mode={setupRequired ? "setup" : "login"}
      demoMode={gate.demoMode}
      passkeysEnabled={gate.passkeysEnabled}
      busy={gate.status === "logging-in"}
      error={gate.error}
      notice={notice}
      unavailable={gate.status === "unavailable"}
      onLogin={(username, password, remember) => authenticate({username, password, remember_me: remember || undefined})}
      onPasskeyLogin={authenticatePasskey}
      onSetup={(username, password, setup) => authenticate({username, password}, setup)}
      onRetry={() => authenticate()}
      onDismissFeedback={() => setGate((prev) => prev.status === "anonymous"
        ? {...prev, error: "", notice: ""}
        : prev)}
    />
  );
}
