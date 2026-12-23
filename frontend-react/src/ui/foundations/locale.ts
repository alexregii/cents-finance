import {useSyncExternalStore} from "react";

export type UiLocale = "es" | "en";

export const UI_INTL_LOCALES: Record<UiLocale, "es-ES" | "en-US"> = {
  es: "es-ES",
  en: "en-US",
};

let currentUiLocale: UiLocale = "es";
const listeners = new Set<() => void>();

export function getUiLocale(): UiLocale {
  return currentUiLocale;
}

export function getUiIntlLocale(locale: UiLocale = currentUiLocale): "es-ES" | "en-US" {
  return UI_INTL_LOCALES[locale];
}

export function setUiLocale(next: UiLocale): void {
  if (currentUiLocale === next) return;
  currentUiLocale = next;
  for (const listener of listeners) listener();
}

export function subscribeUiLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUiLocale(): UiLocale {
  return useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale);
}

export function uiText(es: string, en: string, locale: UiLocale = currentUiLocale): string {
  return locale === "en" ? en : es;
}
