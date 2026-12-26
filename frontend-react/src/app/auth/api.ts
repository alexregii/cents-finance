import type {AppLocale} from "../../shared/i18n/locale";
import {request} from "../../shared/api/client";
import type {AuthenticationResponseJSON, PublicKeyCredentialRequestOptionsJSON} from "../../shared/lib/webauthn";

export type AuthSession = {
  ok: true;
  required: boolean;
  authenticated: boolean;
  username: string | null;
  expires_at: string | null;
  csrf_token: string;
  passkeys_enabled?: boolean;
  setup_required?: boolean;
  setup_code_required?: boolean;
  demo_mode?: boolean;
  time_zone?: string;
};

export type Credentials = {username: string; password: string; remember_me?: boolean};

export type SetupOptions = {language?: AppLocale; setup_code?: string; time_zone: string; account_name?: string; opening_balance?: string};

export const authApi = {
  session: (signal: AbortSignal) => request<AuthSession>("/api/auth/session/", {cache: "no-store", signal}),
  login: (credentials: Credentials) => request<AuthSession>("/api/auth/login/", {
    method: "POST",
    body: JSON.stringify(credentials),
  }),
  passkeyLoginStart: (username: string) => request<{challenge_id: string; publicKey: PublicKeyCredentialRequestOptionsJSON}>("/api/auth/passkeys/login/", {
    method: "POST",
    body: JSON.stringify({action: "start", username: username || undefined}),
  }),
  passkeyLoginFinish: (challenge_id: string, credential: AuthenticationResponseJSON, remember: boolean) => request<AuthSession>("/api/auth/passkeys/login/", {
    method: "POST",
    body: JSON.stringify({action: "finish", challenge_id, credential, remember_me: remember}),
  }),
  setup: (credentials: Credentials & SetupOptions) => request<AuthSession>("/api/auth/setup/", {
    method: "POST",
    body: JSON.stringify(credentials),
  }),
  logout: () => request<AuthSession>("/api/auth/logout/", {method: "POST", body: "{}"}),
};
