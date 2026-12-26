import {uiMessages} from "./messages";
import {useSyncExternalStore} from "react";

export type UiLocale = keyof typeof UI_INTL_LOCALES;

export const UI_INTL_LOCALES = {
  es: "es-ES",
  en: "en-US",
  fr: "fr-FR",
  de: "de-DE",
} as const;

let currentUiLocale: UiLocale = "es";
const listeners = new Set<() => void>();

export function getUiLocale(): UiLocale {
  return currentUiLocale;
}

export function getUiIntlLocale(locale: UiLocale = currentUiLocale) {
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

export type MessageParams = Record<string, string | number>;

export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
  ));
}

export function uiText(key: keyof typeof uiMessages, locale: UiLocale = currentUiLocale, params?: MessageParams): string {
  return formatMessage(uiMessages[key][locale], params);
}

export function transactionNoun(count: number, locale: UiLocale): string {
  return uiText(count === 1 ? "transaction" : "transactions", locale);
}
