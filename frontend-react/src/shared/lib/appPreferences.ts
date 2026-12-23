export type AppTheme = "mineral" | "basalt";

export interface AppPreferences {
  theme: AppTheme;
  privacyMode: boolean;
}

interface AppPreferencesReadResult {
  preferences: AppPreferences;
  source: "stored" | "legacy" | "default";
  recovered: boolean;
}

export interface AppPreferencesWriteResult {
  preferences: AppPreferences;
  persisted: boolean;
}

export type AppPreferencesStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const APP_PREFERENCES_STORAGE_KEY = "app.preferences.v1";
export const LEGACY_PRIVACY_STORAGE_KEY = "app.privacy-mode";
export const DEFAULT_APP_PREFERENCES: Readonly<AppPreferences> = {
  theme: "mineral",
  privacyMode: false,
};

function browserStorage(): AppPreferencesStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readAppPreferences(storage: AppPreferencesStorage | null = browserStorage()): AppPreferencesReadResult {
  let recovered = !storage;
  try {
    const raw = storage?.getItem(APP_PREFERENCES_STORAGE_KEY);
    if (raw != null) {
      const {version, theme, privacyMode} = JSON.parse(raw);
      if (version === 1 && (theme === "mineral" || theme === "basalt") && typeof privacyMode === "boolean") {
        return {preferences: {theme, privacyMode}, source: "stored", recovered: false};
      }
      recovered = true;
    }
  } catch {
    recovered = true;
  }

  try {
    const legacy = storage?.getItem(LEGACY_PRIVACY_STORAGE_KEY);
    if (legacy === "true" || legacy === "false") {
      const preferences = {...DEFAULT_APP_PREFERENCES, privacyMode: legacy === "true"};
      return {preferences, source: "legacy", recovered};
    }
  } catch {
    recovered = true;
  }
  return {preferences: {...DEFAULT_APP_PREFERENCES}, source: "default", recovered};
}

export function writeAppPreferences(
  preferences: AppPreferences,
  storage: AppPreferencesStorage | null = browserStorage(),
): AppPreferencesWriteResult {
  const snapshot = {...preferences};
  if (!storage) return {preferences: snapshot, persisted: false};

  try {
    storage.setItem(APP_PREFERENCES_STORAGE_KEY, JSON.stringify({version: 1, ...snapshot}));
  } catch {
    return {preferences: snapshot, persisted: false};
  }

  try {
    storage.removeItem(LEGACY_PRIVACY_STORAGE_KEY);
  } catch {
    // The v1 document already owns the value. Legacy cleanup is best effort.
  }
  return {preferences: snapshot, persisted: true};
}
