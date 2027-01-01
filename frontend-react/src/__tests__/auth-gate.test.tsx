import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {AuthGate} from "../app/auth/AuthGate";
import {SetupWizard} from "../app/auth/SetupWizard";
import {loadCatalog, t} from "../shared/i18n/catalog";
import {AUTH_INVALIDATED_EVENT} from "../shared/api/client";
import {setLocale} from "../shared/i18n/locale";
import {APP_PREFERENCES_STORAGE_KEY} from "../shared/lib/appPreferences";
import {deferred} from "../test-fixtures/async";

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

function stubPasskey(get: () => Promise<unknown>) {
  vi.stubGlobal("PublicKeyCredential", class {});
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", {credentials: {create: vi.fn(), get}});
  const transport = vi.fn().mockResolvedValueOnce(jsonResponse(sessionPayload({passkeys_enabled: true})));
  vi.stubGlobal("fetch", transport);
  return transport;
}

function passkeyAssertion() {
  const rawId = new Uint8Array([1, 2, 3, 4]);
  const authData = new Uint8Array([5, 6, 7]);
  const signature = new Uint8Array([8, 9, 10]);
  const clientData = new TextEncoder().encode('{"type":"webauthn.get"}');
  return {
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
  };
}

function expectUsernameKeyboard(input: HTMLElement) {
  expect(input).toHaveAttribute("autocapitalize", "none");
  expect(input).toHaveAttribute("autocorrect", "off");
  expect(input).toHaveAttribute("spellcheck", "false");
}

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

  it("shows a second cross-tab logout after the first alert was dismissed by typing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse(sessionPayload())));
    renderGate();
    const username = await screen.findByLabelText("Usuario");
    const logoutAt = (newValue: string) => {
      act(() => { window.dispatchEvent(new StorageEvent("storage", {key: "miscuentas.auth.logout_at", newValue})); });
    };
    logoutAt("123");
    expect(screen.getByRole("alert")).toHaveTextContent("La sesión se cerró en otra pestaña");
    fireEvent.input(username, {target: {value: "operator"}});
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    logoutAt("124");
    expect(screen.getByRole("alert")).toHaveTextContent("La sesión se cerró en otra pestaña");
    expect(username).toHaveValue("operator");
  });

  it("submits only one demo login before the button is disabled", async () => {
    const login = deferred<Response>();
    const transport = vi.fn().mockResolvedValueOnce(jsonResponse(sessionPayload({demo_mode: true}))).mockReturnValue(login.promise);
    vi.stubGlobal("fetch", transport);
    renderGate();
    const demo = await screen.findByRole("button", {name: "Entrar en la demo"});
    expect(demo).toHaveClass("ui-button--primary");
    expect(screen.getByRole("button", {name: "Entrar con contraseña"})).toHaveClass("ui-button--secondary");
    expect(screen.queryByRole("button", {name: "Entrar"})).not.toBeInTheDocument();
    act(() => { demo.click(); demo.click(); });
    expect(transport).toHaveBeenCalledTimes(2);
    await act(async () => login.resolve(jsonResponse(sessionPayload({authenticated: true, demo_mode: true}))));
    expect(screen.getByText("Datos financieros privados")).toBeVisible();
  });

  it("uses the credentials form for the separate password action in demo mode", async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce(jsonResponse(sessionPayload({demo_mode: true})))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated: true, demo_mode: true})));
    vi.stubGlobal("fetch", transport);
    renderGate();
    const manual = await screen.findByRole("button", {name: "Entrar con contraseña"});
    fireEvent.submit(manual.closest("form")!);
    expect(screen.getByLabelText("Usuario")).toHaveFocus();
    expect(transport).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText("Usuario"), {target: {value: "  operator  "}});
    fireEvent.change(screen.getByLabelText("Contraseña"), {target: {value: crypto.randomUUID()}});
    fireEvent.click(manual);
    expect(await screen.findByText("Datos financieros privados")).toBeVisible();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(JSON.parse(transport.mock.calls[1][1].body).username).toBe("operator");
  });

  it("retains the passkey and password fallback labels when the demo offers both", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(sessionPayload({demo_mode: true, passkeys_enabled: true}))));
    renderGate();
    expect(await screen.findByRole("button", {name: "Entrar en la demo"})).toBeEnabled();
    expect(screen.getByRole("button", {name: "Entrar con passkey"})).toBeEnabled();
    expect(screen.getByRole("button", {name: "Usar contraseña"})).toBeEnabled();
    expect(screen.queryByRole("button", {name: "Entrar con contraseña"})).not.toBeInTheDocument();
  });

  it("never finishes an old passkey assertion that succeeds after session invalidation", async () => {
    const assertion = deferred<ReturnType<typeof passkeyAssertion>>();
    const get = vi.fn().mockReturnValue(assertion.promise);
    const transport = stubPasskey(get).mockResolvedValueOnce(jsonResponse({challenge_id: "stale", publicKey: {challenge: "AQID"}}));
    renderGate();
    fireEvent.click(await screen.findByRole("button", {name: "Entrar con passkey"}));
    await waitFor(() => expect(get).toHaveBeenCalledOnce());
    act(() => { window.dispatchEvent(new CustomEvent(AUTH_INVALIDATED_EVENT)); });
    await act(async () => assertion.resolve(passkeyAssertion()));
    expect(transport).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert")).toHaveTextContent("Tu sesión ha caducado");
    expect(screen.queryByText("Datos financieros privados")).not.toBeInTheDocument();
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
    expectUsernameKeyboard(screen.getByLabelText("Usuario"));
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

  it.each([
    ["1\u202f234,56", "1234.56"], ["-12\u00a0345,60", "-12345.6"], ["1 234 567", "1234567"],
  ])("validates French opening balance groups before posting %s", async (raw, expected) => {
    await loadCatalog("fr");
    setLocale("fr", {persist: false});
    const setup = vi.fn();
    render(<SetupWizard busy={false} error="" codeRequired={false} onSetup={setup} />);
    const next = () => fireEvent.click(screen.getByRole("button", {name: t("setup.next")}));
    next();
    fireEvent.change(screen.getByLabelText(t("auth.accountName")), {target: {value: "Épargne"}});
    const input = screen.getByLabelText(t("auth.opening"));
    for (const value of ["12\u202f34,56", "1 234,567", "1 23 456", "1\t234", "1 234.5,6"]) {
      fireEvent.change(input, {target: {value}});
      next();
      expect(screen.getByRole("alert")).toHaveTextContent(t("api.setup_balance"));
      expect(setup).not.toHaveBeenCalled();
    }
    fireEvent.change(input, {target: {value: raw}});
    next();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByLabelText(t("auth.username")), {target: {value: "admin"}});
    for (const label of [t("auth.password"), t("auth.confirmPassword")]) {
      fireEvent.change(screen.getByLabelText(label), {target: {value: "Ag6!yxZu"}});
    }
    fireEvent.click(screen.getByRole("button", {name: t("auth.submitSetup")}));
    expect(setup).toHaveBeenCalledWith("admin", "Ag6!yxZu", expect.objectContaining({
      language: "fr", account_name: "Épargne", opening_balance: expected,
    }));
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

  it("offers a one-tap passkey only when enabled and sends the CSRF token and remember choice", async () => {
    // Hidden when passkeys_enabled is false
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse(sessionPayload({passkeys_enabled: false}))));
    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    expect(screen.queryByRole("button", {name: /passkey/i})).not.toBeInTheDocument();

    // Shown when passkeys_enabled is true: one-tap passkey flow + CSRF
    resetScenario();
    const get = vi.fn().mockResolvedValueOnce(passkeyAssertion());
    const passkeyFetch = stubPasskey(get)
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
  });

  it("keeps mobile username entry literal and preserves password manager hints", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse(sessionPayload({passkeys_enabled: true}))));
    renderGate();
    const username = await screen.findByLabelText("Usuario");
    expectUsernameKeyboard(username);
    expect(username).toHaveAttribute("autocomplete", "username webauthn");
    expect(username).toHaveAttribute("enterkeyhint", "next");
    expect(screen.getByLabelText("Contraseña")).toHaveAttribute("autocomplete", "current-password");
    expect(screen.getByLabelText("Contraseña")).toHaveAttribute("enterkeyhint", "go");
  });

  it("focuses the password on cancellation and submits once with the same username and remember choice", async () => {
    const fallbackFetch = stubPasskey(vi.fn().mockRejectedValueOnce(new DOMException("User cancelled", "NotAllowedError")))
      .mockResolvedValueOnce(jsonResponse({challenge_id: "chal-2", publicKey: {challenge: "AQID"}}))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated: true, username: "Operator", passkeys_enabled: true})));

    renderGate();
    await screen.findByRole("heading", {name: "Inicia sesión"});
    fireEvent.change(screen.getByLabelText("Usuario"), {target: {value: "Operator"}});
    fireEvent.click(screen.getByRole("checkbox"));
    const passkey = screen.getByRole("button", {name: "Entrar con passkey"});
    fireEvent.click(passkey);
    expect(await screen.findByRole("status")).toHaveTextContent("Inicio con passkey cancelado");
    expect(JSON.parse(fallbackFetch.mock.calls[1][1].body)).toEqual({action: "start", username: "Operator"});
    expect(screen.getByLabelText("Usuario")).toHaveValue("Operator");
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(screen.getByRole("button", {name: "Usar contraseña"})).toBeEnabled();
    const password = screen.getByLabelText<HTMLInputElement>("Contraseña");
    expect(password).toHaveFocus();
    fireEvent.input(password, {target: {value: "fallback-pass"}});
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    act(() => {
      fireEvent.submit(password.form!);
      fireEvent.submit(password.form!);
      passkey.click();
    });
    expect(fallbackFetch).toHaveBeenCalledTimes(3);
    expect(fallbackFetch.mock.calls[2][0]).toBe("/api/auth/login/");
    expect(JSON.parse(fallbackFetch.mock.calls[2][1].body)).toEqual({username: "Operator", password: "fallback-pass", remember_me: true});
    expect(await screen.findByText("Datos financieros privados")).toBeInTheDocument();
  });

  it("focuses an empty username after cancellation and retries once without stale feedback", async () => {
    const retry = deferred<never>();
    const get = vi.fn().mockRejectedValueOnce(new DOMException("Cancelled", "AbortError")).mockReturnValueOnce(retry.promise);
    const transport = stubPasskey(get)
      .mockResolvedValueOnce(jsonResponse({challenge_id: "first", publicKey: {challenge: "AQID"}}))
      .mockResolvedValueOnce(jsonResponse({challenge_id: "retry", publicKey: {challenge: "BAUG"}}));
    renderGate();
    const passkey = await screen.findByRole("button", {name: "Entrar con passkey"});
    passkey.focus();
    fireEvent.click(passkey);
    expect(await screen.findByRole("status")).toHaveTextContent("Inicio con passkey cancelado");
    const username = screen.getByLabelText<HTMLInputElement>("Usuario");
    expect(username).toHaveFocus();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.input(username, {target: {value: "operator"}});
    expect(username).toHaveFocus();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.submit(username.form!);
    expect(screen.getByLabelText("Contraseña")).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("Introduce una contraseña");
    act(() => {
      passkey.click();
      passkey.click();
    });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(passkey).toBeDisabled();
    expect(passkey).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", {name: "Usar contraseña"})).toBeDisabled();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await act(async () => retry.reject(new DOMException("Cancelled", "NotAllowedError")));
    expect(screen.getByRole("status")).toHaveTextContent("Inicio con passkey cancelado");
    expect(passkey).toBeEnabled();
    expect(passkey).not.toHaveAttribute("aria-busy");
    expect(screen.getByLabelText("Contraseña")).toHaveFocus();
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("ignores a late WebAuthn failure after invalidation while a new password login is pending", async () => {
    const credential = deferred<never>();
    const get = vi.fn().mockReturnValueOnce(credential.promise);
    const login = deferred<Response>();
    const transport = stubPasskey(get)
      .mockResolvedValueOnce(jsonResponse({challenge_id: "stale", publicKey: {challenge: "AQID"}}))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({csrf_token: "renewed"})))
      .mockReturnValueOnce(login.promise);
    renderGate();
    fireEvent.click(await screen.findByRole("button", {name: "Entrar con passkey"}));
    await waitFor(() => expect(get).toHaveBeenCalledOnce());
    const language = screen.getByRole("button", {name: "English"});
    language.focus();
    act(() => { window.dispatchEvent(new CustomEvent(AUTH_INVALIDATED_EVENT)); });
    expect(get.mock.calls[0][0].signal.aborted).toBe(true);
    expect(screen.getByRole("alert")).toHaveTextContent("Tu sesión ha caducado");
    expect(language).toHaveFocus();
    fireEvent.input(screen.getByLabelText("Usuario"), {target: {value: "operator"}});
    fireEvent.input(screen.getByLabelText("Contraseña"), {target: {value: "fixture"}});
    const submit = screen.getByRole("button", {name: "Usar contraseña"});
    fireEvent.click(submit);
    await waitFor(() => expect(transport).toHaveBeenCalledTimes(4));
    await act(async () => credential.reject(new DOMException("Too late", "SecurityError")));
    expect(submit).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await act(async () => login.resolve(jsonResponse(sessionPayload({authenticated: true}))));
    expect(screen.getByText("Datos financieros privados")).toBeInTheDocument();
  });

  it("offers a focused password fallback after an English passkey API error", async () => {
    setLocale("en", {persist: false});
    stubPasskey(vi.fn()).mockResolvedValueOnce(jsonResponse({code: "passkey_failed"}, 401));
    renderGate();
    await screen.findByRole("heading", {name: "Sign in"});
    fireEvent.change(screen.getByLabelText("Username"), {target: {value: "operator"}});
    fireEvent.click(screen.getByRole("button", {name: "Sign in with passkey"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not verify the passkey.");
    expect(screen.getByRole("button", {name: "Use password instead"})).toBeEnabled();
    expect(screen.getByLabelText("Password")).toHaveFocus();
    fireEvent.input(screen.getByLabelText("Password"), {target: {value: "fixture"}});
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("allows another attempt after an unsupported passkey and a failed password login", async () => {
    vi.stubGlobal("isSecureContext", false);
    const transport = vi.fn()
      .mockResolvedValueOnce(jsonResponse(sessionPayload({passkeys_enabled: true})))
      .mockResolvedValueOnce(jsonResponse({code: "invalid_credentials"}, 401))
      .mockResolvedValueOnce(jsonResponse(sessionPayload({authenticated: true})));
    vi.stubGlobal("fetch", transport);
    renderGate();
    const passkey = await screen.findByRole("button", {name: "Entrar con passkey"});
    fireEvent.click(passkey);
    expect(screen.getByLabelText("Usuario")).toHaveFocus();
    fireEvent.input(screen.getByLabelText("Usuario"), {target: {value: "operator"}});
    fireEvent.click(passkey);
    expect(screen.getByRole("alert")).toHaveTextContent("no admite passkeys");
    expect(transport).toHaveBeenCalledTimes(1);
    const password = screen.getByLabelText("Contraseña");
    expect(password).toHaveFocus();
    fireEvent.input(password, {target: {value: "wrong"}});
    const submit = screen.getByRole("button", {name: "Usar contraseña"});
    fireEvent.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("Usuario o contraseña incorrectos");
    fireEvent.input(password, {target: {value: "corrected"}});
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(submit);
    expect(await screen.findByText("Datos financieros privados")).toBeInTheDocument();
    expect(transport).toHaveBeenCalledTimes(3);
  });
});
