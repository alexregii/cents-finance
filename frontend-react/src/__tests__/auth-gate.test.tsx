import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {AuthGate} from "../app/auth/AuthGate";
import {AUTH_INVALIDATED_EVENT} from "../shared/api/client";
import {setLocale} from "../shared/i18n/locale";
import {APP_PREFERENCES_STORAGE_KEY} from "../shared/lib/appPreferences";

const jsonResponse = (payload: unknown, status = 200) => Response.json(payload, {status});

const sessionPayload = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  required: true,
  authenticated: false,
  username: null,
  expires_at: null,
  csrf_token: "test-csrf-token",
  passkeys_enabled: false,
  ...overrides,
});

const renderGate = () => render(
  <AuthGate>
    {(logout) => <main><p>Datos financieros privados</p><button type="button" onClick={() => { void logout(); }}>Salir</button></main>}
  </AuthGate>,
);

function resetScenario() {
  cleanup();
  window.localStorage.clear();
  setLocale("es", {persist: false});
  vi.unstubAllGlobals();
  document.documentElement.dataset.theme = "mineral";
}

describe("application authentication gate", () => {
  beforeEach(resetScenario);
  afterEach(resetScenario);

  it("gates mounting until session resolves, handles CSRF login, expiry alert, Basalt theme, server invalidation, and logout", async () => {
    let finishSession: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(new Promise<Response>((resolve) => { finishSession = resolve; })));
    window.localStorage.setItem("miscuentas.api./api/bootstrap/", "cached finance");
    renderGate();
    expect(screen.queryByText("Datos financieros privados")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Comprobando la sesión");
    expect(window.localStorage.getItem("miscuentas.api./api/bootstrap/")).toBeNull();
    finishSession?.(jsonResponse(sessionPayload({authenticated: true, username: "operator", expires_at: new Date(Date.now() + 3600000).toISOString()})));
    expect(await screen.findByText("Datos financieros privados")).toBeInTheDocument();

    resetScenario();
    const loginFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(sessionPayload()))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated: true, username: "operator", expires_at: new Date(Date.now() + 3600000).toISOString()})));
    vi.stubGlobal("fetch", loginFetch);
    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    window.localStorage.setItem("miscuentas.api./api/bootstrap/", "previous session data");
    expect(window.localStorage.getItem("miscuentas.api./api/bootstrap/")).toBe("previous session data");
    fireEvent.change(screen.getByLabelText("Usuario"), {target: {value: "operator"}});
    fireEvent.change(screen.getByLabelText("Contraseña"), {target: {value: "fake-test-password"}});
    fireEvent.click(screen.getByRole("button", {name: "Entrar"}));
    expect(await screen.findByText("Datos financieros privados")).toBeInTheDocument();
    expect(window.localStorage.getItem("miscuentas.api./api/bootstrap/")).toBeNull();
    expect(loginFetch.mock.calls[1][0]).toBe("/api/auth/login/");
    expect(new Headers(loginFetch.mock.calls[1][1].headers).get("X-CSRFToken")).toBe("test-csrf-token");

    resetScenario();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(sessionPayload({authenticated: true, username: "operator", expires_at: new Date(Date.now() + 3600000).toISOString()}))));
    renderGate();
    await screen.findByText("Datos financieros privados");
    window.localStorage.setItem("miscuentas.api./api/bootstrap/", "session data");
    window.localStorage.setItem("miscuentas.session.transactions.saved-views.v1", "private filter criteria");
    expect(window.localStorage.getItem("miscuentas.api./api/bootstrap/")).toBe("session data");
    expect(window.localStorage.getItem("miscuentas.session.transactions.saved-views.v1")).toBe("private filter criteria");
    await act(async () => { window.dispatchEvent(new CustomEvent(AUTH_INVALIDATED_EVENT)); });
    await screen.findByRole("heading", {name: "Inicia sesión"});
    await waitFor(() => expect(window.localStorage.getItem("miscuentas.api./api/bootstrap/")).toBeNull());
    expect(window.localStorage.getItem("miscuentas.session.transactions.saved-views.v1")).toBeNull();

    resetScenario();
    window.localStorage.setItem("miscuentas.auth.was_authenticated", "true");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(sessionPayload())));
    renderGate();
    expect(await screen.findByRole("alert")).toHaveTextContent("Tu sesión ha caducado");

    resetScenario();
    window.localStorage.setItem(APP_PREFERENCES_STORAGE_KEY, JSON.stringify({version: 1, theme: "basalt", privacyMode: false}));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(sessionPayload())));
    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    expect(document.documentElement.dataset.theme).toBe("basalt");

    resetScenario();
    const logoutFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated: true, username: "operator", expires_at: new Date(Date.now() + 3600000).toISOString()})))
      .mockResolvedValueOnce(jsonResponse(sessionPayload()));
    vi.stubGlobal("fetch", logoutFetch);
    window.localStorage.setItem("miscuentas.session.transactions.saved-views.v1", "private filter criteria");
    renderGate();
    await screen.findByText("Datos financieros privados");
    fireEvent.click(screen.getByRole("button", {name: "Salir"}));
    await screen.findByRole("heading", {name: "Inicia sesión"});
    expect(logoutFetch.mock.calls[1][0]).toBe("/api/auth/logout/");
    expect(window.localStorage.getItem("miscuentas.session.transactions.saved-views.v1")).toBeNull();
  });

  it("locks open tabs on cross-tab logout and suppresses stale pending session resolution", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(sessionPayload({authenticated: true, username: "operator", expires_at: new Date(Date.now() + 3600000).toISOString()}))));
    renderGate();
    await screen.findByText("Datos financieros privados");
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", {key: "miscuentas.auth.logout_at", newValue: "123"})); });
    expect(await screen.findByRole("heading", {name: "Inicia sesión"})).toBeInTheDocument();

    resetScenario();
    let finishSession: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(new Promise<Response>((resolve) => { finishSession = resolve; })));
    renderGate();
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", {key: "miscuentas.auth.logout_at", newValue: "123"})); });
    expect(await screen.findByRole("heading", {name: "Inicia sesión"})).toBeInTheDocument();
    await act(async () => {
      finishSession?.(jsonResponse(sessionPayload({authenticated: true, username: "operator", expires_at: new Date(Date.now() + 3600000).toISOString()})));
      await new Promise((done) => window.setTimeout(done, 0));
    });
    expect(screen.queryByText("Datos financieros privados")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", {name: "Inicia sesión"})).toBeInTheDocument();
  });

  it("locks expired sessions and renews CSRF before the next password attempt", async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated: true, expires_at: new Date(Date.now() - 10_000).toISOString()})))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({csrf_token: "renewed"})))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated: true, expires_at: new Date(Date.now() + 3600000).toISOString()})));
    vi.stubGlobal("fetch", transport);
    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    expect(screen.queryByText("Datos financieros privados")).toBeNull();
    fireEvent.change(screen.getByLabelText("Usuario"), {target: {value: "operator"}});
    fireEvent.change(screen.getByLabelText("Contraseña"), {target: {value: "fixture"}});
    fireEvent.click(screen.getByRole("button", {name: "Entrar"}));
    expect(await screen.findByText("Datos financieros privados")).toBeVisible();
    expect(transport.mock.calls[1][0]).toBe("/api/auth/session/");
    expect(new Headers(transport.mock.calls[2][1].headers).get("X-CSRFToken")).toBe("renewed");
  });

  it("renders first-admin setup wizard, validates password confirmation, and posts to /api/auth/setup/ with CSRF", async () => {
    const setupFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(sessionPayload({setup_required: true, demo_mode: false})))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated: true, setup_required: false, username: "admin", expires_at: new Date(Date.now() + 3600000).toISOString()})));
    vi.stubGlobal("fetch", setupFetch);
    renderGate();

    expect(await screen.findByRole("heading", {name: "Te damos la bienvenida a Cents"})).toBeInTheDocument();
    expect(screen.queryByText("Cents-Demo-2026!")).not.toBeInTheDocument();
    expect(screen.queryByText(/Alejandro Regidor/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: /Cambiar/}));
    const search = screen.getByRole("searchbox", {name: "Buscar ciudad"});
    fireEvent.change(search, {target:{value:"bogota"}});
    fireEvent.click(screen.getByRole("button", {name:/Bogotá/}));
    expect(screen.getByRole("button", {name:/Bogotá/})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: /Cambiar/}));
    fireEvent.change(screen.getByRole("searchbox"), {target:{value:"UTC"}});
    fireEvent.keyDown(screen.getByRole("searchbox"), {key:"Enter"});
    fireEvent.click(screen.getByRole("button", {name: "Continuar"}));
    fireEvent.change(screen.getByLabelText("Primera cuenta corriente (opcional)"), {target: {value: "Banco"}});
    fireEvent.change(screen.getByLabelText("Saldo inicial (EUR)"), {target: {value: "1.729,23"}});
    fireEvent.click(screen.getByRole("button", {name: "Continuar"}));
    expect(setupFetch).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("Usuario"), {target: {value: "admin"}});
    fireEvent.change(screen.getByLabelText("Contraseña"), {target: {value: "Ag6!yxZu"}});
    fireEvent.change(screen.getByLabelText("Confirmar contraseña"), {target: {value: "mismatch-pass"}});
    fireEvent.click(screen.getByRole("button", {name: "Entrar en Cents"}));

    expect(await screen.findByRole("alert")).toHaveTextContent("Las contraseñas no coinciden");
    expect(setupFetch).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("Confirmar contraseña"), {target: {value: "Ag6!yxZu"}});
    fireEvent.click(screen.getByRole("button", {name: "Entrar en Cents"}));

    expect(await screen.findByText("Datos financieros privados")).toBeInTheDocument();
    expect(setupFetch.mock.calls[1][0]).toBe("/api/auth/setup/");
    expect(new Headers(setupFetch.mock.calls[1][1].headers).get("X-CSRFToken")).toBe("test-csrf-token");
    expect(JSON.parse(setupFetch.mock.calls[1][1].body)).toEqual({username: "admin", password: "Ag6!yxZu", time_zone: "UTC", language: "es", account_name: "Banco", opening_balance: "1729.23"});
  });

  it("skips the manual account, clears secrets on back and requires the remote setup code", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(jsonResponse(sessionPayload({setup_required: true, setup_code_required: true})))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated:true, username:"owner"})));
    vi.stubGlobal("fetch", fetch);
    renderGate();
    fireEvent.click(await screen.findByRole("button", {name: "Continuar"}));
    const skip = () => fireEvent.click(screen.getByRole("button", {name: "Ahora no"}));
    skip();
    const fill = (name:string, value:string) => fireEvent.input(screen.getByLabelText(name), {target:{value}});
    fill("Contraseña", "the secret from the first attempt");
    fireEvent.click(screen.getByRole("button", {name:"Atrás"}));
    skip();
    expect(screen.getByLabelText("Contraseña")).toHaveValue("");
    fill("Usuario","owner");
    fill("Código de instalación","synthetic-code");
    fill("Contraseña","short");
    fill("Confirmar contraseña","short");
    fireEvent.click(screen.getByRole("button", {name:"Entrar en Cents"}));
    expect(screen.getByRole("alert")).toHaveTextContent("8");
    expect(fetch).toHaveBeenCalledTimes(1);
    fill("Contraseña","Several memorable words together 9!");
    fill("Confirmar contraseña","Several memorable words together 9!");
    fireEvent.click(screen.getByRole("button", {name:"Entrar en Cents"}));
    await screen.findByText("Datos financieros privados");
    const payload = JSON.parse(fetch.mock.calls[1][1].body);
    expect(payload.setup_code).toBe("synthetic-code");
    expect(payload).not.toHaveProperty("account_name");
  });

  it("shows demo banner and credentials only when demo_mode is true and switches language live", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(sessionPayload({demo_mode: false}))));
    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    expect(screen.queryByText("Cents-Demo-2026!")).not.toBeInTheDocument();
    expect(screen.queryByText("demo")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", {name: "English"}));
    expect(await screen.findByRole("heading", {name: "Sign in"})).toBeInTheDocument();
    expect(window.localStorage.getItem("app.locale.v1")).toBe("en");
    expect(document.documentElement.lang).toBe("en");

    resetScenario();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(sessionPayload({demo_mode: true}))));
    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    expect(screen.getByText("demo")).toBeInTheDocument();
    expect(screen.getByText("Cents-Demo-2026!")).toBeInTheDocument();

    resetScenario();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(sessionPayload({authenticated: true, demo_mode: true, username: "demo"}))));
    render(
      <AuthGate>
        {(_logout, meta) => <main><p data-testid="demo-flag">{String(meta?.demoMode)}</p></main>}
      </AuthGate>,
    );
    expect(await screen.findByTestId("demo-flag")).toHaveTextContent("true");
  });

  it("supports passkey login when passkeys_enabled is true, handles cancellation, API errors, and password fallback in ES and EN", async () => {
    // Hidden when passkeys_enabled is false
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse(sessionPayload({passkeys_enabled: false}))));
    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    expect(screen.queryByRole("button", {name: /passkey/i})).not.toBeInTheDocument();

    // Shown when passkeys_enabled is true: one-tap passkey flow + CSRF
    resetScenario();
    const rawId = new Uint8Array([1, 2, 3, 4]);
    const authData = new Uint8Array([5, 6, 7]);
    const signature = new Uint8Array([8, 9, 10]);
    const clientData = new TextEncoder().encode('{"type":"webauthn.get"}');
    const get = vi.fn().mockResolvedValueOnce({
      id: "AQIDBA",
      rawId: rawId.buffer,
      type: "public-key",
      response: {
        clientDataJSON: clientData.buffer,
        authenticatorData: authData.buffer,
        signature: signature.buffer,
        userHandle: new Uint8Array(16).buffer,
      },
      getClientExtensionResults: () => ({}),
    });
    vi.stubGlobal("PublicKeyCredential", class {});
    Object.defineProperty(window, "isSecureContext", {value: true, configurable: true});
    vi.stubGlobal("navigator", {credentials: {create: vi.fn(), get}});

    const passkeyFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(sessionPayload({passkeys_enabled: true})))
      .mockResolvedValueOnce(jsonResponse({
        challenge_id: "chal-1",
        publicKey: {challenge: "AQID", rpId: "localhost", allowCredentials: []},
      }))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({
        authenticated: true,
        username: "operator",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
        passkeys_enabled: true,
      })));
    vi.stubGlobal("fetch", passkeyFetch);

    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    const remember = screen.getByRole("checkbox", {name: /30 días/});
    expect(remember).not.toBeChecked();
    fireEvent.click(remember);
    fireEvent.click(screen.getByRole("button", {name: "Entrar con passkey"}));
    expect(await screen.findByText("Datos financieros privados")).toBeInTheDocument();
    expect(passkeyFetch.mock.calls[1][0]).toBe("/api/auth/passkeys/login/");
    expect(JSON.parse(passkeyFetch.mock.calls[1][1].body)).toEqual({action: "start"});
    expect(new Headers(passkeyFetch.mock.calls[1][1].headers).get("X-CSRFToken")).toBe("test-csrf-token");
    expect(passkeyFetch.mock.calls[2][0]).toBe("/api/auth/passkeys/login/");
    expect(JSON.parse(passkeyFetch.mock.calls[2][1].body)).toMatchObject({
      action: "finish",
      challenge_id: "chal-1",
      remember_me: true,
      credential: {id: "AQIDBA", rawId: "AQIDBA", type: "public-key", response: {userHandle: "AAAAAAAAAAAAAAAAAAAAAA"}},
    });
    expect(new Headers(passkeyFetch.mock.calls[2][1].headers).get("X-CSRFToken")).toBe("test-csrf-token");

    // Cancellation + password fallback preserving username
    resetScenario();
    const cancelGet = vi.fn().mockRejectedValueOnce(new DOMException("User cancelled", "NotAllowedError"));
    vi.stubGlobal("PublicKeyCredential", class {});
    vi.stubGlobal("navigator", {credentials: {create: vi.fn(), get: cancelGet}});
    const fallbackFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(sessionPayload({passkeys_enabled: true})))
      .mockResolvedValueOnce(jsonResponse({challenge_id: "chal-2", publicKey: {challenge: "AQID"}}))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated: true, username: "operator", passkeys_enabled: true})));
    vi.stubGlobal("fetch", fallbackFetch);

    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    fireEvent.change(screen.getByLabelText("Usuario"), {target: {value: "operator"}});
    fireEvent.click(screen.getByRole("button", {name: "Entrar con passkey"}));
    expect(await screen.findByRole("status")).toHaveTextContent("Inicio con passkey cancelado");
    expect(JSON.parse(fallbackFetch.mock.calls[1][1].body)).toEqual({action: "start", username: "operator"});
    expect(screen.getByLabelText("Usuario")).toHaveValue("operator");
    fireEvent.change(screen.getByLabelText("Contraseña"), {target: {value: "fallback-pass"}});
    fireEvent.click(screen.getByRole("button", {name: "Usar contraseña"}));
    expect(await screen.findByText("Datos financieros privados")).toBeInTheDocument();

    // Server error in EN without losing login screen
    resetScenario();
    setLocale("en", {persist: false});
    vi.stubGlobal("PublicKeyCredential", class {});
    vi.stubGlobal("navigator", {credentials: {create: vi.fn(), get: vi.fn()}});
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse(sessionPayload({passkeys_enabled: true})))
      .mockResolvedValueOnce(jsonResponse({code: "passkey_failed"}, 401)));
    renderGate();
    await screen.findByRole("heading", {name: "Sign in"});
    fireEvent.change(screen.getByLabelText("Username"), {target: {value: "operator"}});
    fireEvent.click(screen.getByRole("button", {name: "Sign in with passkey"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not verify the passkey.");
    expect(screen.getByRole("button", {name: "Use password instead"})).toBeInTheDocument();
  });
});
