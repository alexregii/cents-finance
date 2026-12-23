import {useSyncExternalStore} from "react";
import {setUiLocale, UI_INTL_LOCALES, type UiLocale} from "../../ui/foundations/locale";

export type AppLocale = UiLocale;
export type LocaleStorage = Pick<Storage, "getItem" | "setItem">;
export type NavigatorLanguageLike = {languages?: readonly string[]; language?: string};

export const LOCALE_STORAGE_KEY = "app.locale.v1";
export const SUPPORTED_LOCALES: readonly AppLocale[] = ["es", "en"];

function browserStorage(): LocaleStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function browserNavigator(): NavigatorLanguageLike | undefined {
  return typeof navigator !== "undefined" ? navigator : undefined;
}

function normalizeLocale(value: unknown): AppLocale | null {
  if (value === "es" || value === "en") return value;
  return null;
}

export function detectBrowserLocale(nav: NavigatorLanguageLike | undefined = browserNavigator()): AppLocale {
  if (!nav) return "en";
  const candidate = nav.languages?.find((entry) => typeof entry === "string" && entry.trim().length > 0) ?? nav.language;
  return typeof candidate === "string" && candidate.trim().toLowerCase().startsWith("es") ? "es" : "en";
}

export function readStoredLocale(storage: LocaleStorage | null = browserStorage()): AppLocale | null {
  if (!storage) return null;
  try {
    return normalizeLocale(storage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function resolveInitialLocale(
  storage: LocaleStorage | null = browserStorage(),
  nav: NavigatorLanguageLike | undefined = browserNavigator(),
): AppLocale {
  return readStoredLocale(storage) ?? detectBrowserLocale(nav);
}

function applyDocumentLocale(locale: AppLocale): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
    const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (manifest) manifest.href = locale === "es" ? "/manifest.es.webmanifest" : "/manifest.webmanifest";
  }
}

// Pure Node environments (e.g. Vitest node project) default to ES; browsers detect navigator language with EN fallback.
let currentLocale: AppLocale = typeof window === "undefined" ? "es" : resolveInitialLocale();
setUiLocale(currentLocale);
applyDocumentLocale(currentLocale);

const listeners = new Set<() => void>();

export function getLocale(): AppLocale {
  return currentLocale;
}

export function getIntlLocale(locale: AppLocale = currentLocale): "es-ES" | "en-US" {
  return UI_INTL_LOCALES[locale];
}

export function setLocale(
  next: AppLocale,
  options: {persist?: boolean; storage?: LocaleStorage | null} = {},
): boolean {
  let persisted = true;
  if (options.persist !== false) {
    const storage = options.storage === undefined ? browserStorage() : options.storage;
    if (!storage) {
      persisted = false;
    } else {
      try {
        storage.setItem(LOCALE_STORAGE_KEY, next);
      } catch {
        persisted = false;
      }
    }
  }
  const changed = currentLocale !== next;
  currentLocale = next;
  setUiLocale(next);
  applyDocumentLocale(next);
  if (changed) {
    for (const listener of listeners) listener();
  }
  return persisted;
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLocale(): AppLocale {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}
