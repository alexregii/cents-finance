import {setUiLocale, type UiLocale} from "../../ui/foundations/locale";

export {
  getUiLocale as getLocale,
  getUiIntlLocale as getIntlLocale,
  subscribeUiLocale as subscribeLocale,
  useUiLocale as useLocale,
} from "../../ui/foundations/locale";

export type AppLocale = UiLocale;
export type LocaleStorage = Pick<Storage, "getItem" | "setItem">;
export type NavigatorLanguageLike = {languages?: readonly string[]; language?: string};

export const LOCALE_STORAGE_KEY = "app.locale.v1";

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
  if (value === "es" || value === "en" || value === "fr" || value === "de") return value;
  return null;
}

export function detectBrowserLocale(nav: NavigatorLanguageLike | undefined = browserNavigator()): AppLocale {
  if (!nav) return "en";
  for (const tag of [...(nav.languages ?? []), nav.language]) {
    if (typeof tag !== "string") continue;
    const language = normalizeLocale(tag.trim().toLowerCase().split("-")[0]);
    if (language) return language;
  }
  return "en";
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
    if (manifest) manifest.href = locale === "en" ? "/manifest.webmanifest" : "/manifest." + locale + ".webmanifest";
  }
}

// Keep the initial or last saved language across settings screen unmounts.
let savedLocale: AppLocale;
export function isTemporaryLocale(locale: AppLocale): boolean {
  return locale !== savedLocale;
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
  if (persisted) savedLocale = next;
  applyDocumentLocale(next);
  setUiLocale(next);
  return persisted;
}

setLocale(typeof window === "undefined" ? "es" : resolveInitialLocale(), {persist: false});
