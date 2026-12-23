import {useCallback} from "react";
import {en} from "./en";
import {es, type MessageKey} from "./es";
import {getIntlLocale, getLocale, setLocale, useLocale, type AppLocale} from "./locale";

export type {MessageKey} from "./es";
export type MessageParams = Record<string, string | number>;

const catalogs: Record<AppLocale, Record<MessageKey, string>> = {es, en};

export function getCatalog(locale: AppLocale): Record<MessageKey, string> {
  return catalogs[locale];
}

export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
  ));
}

export function translate(locale: AppLocale, key: MessageKey, params?: MessageParams): string {
  return formatMessage(catalogs[locale][key], params);
}

export function t(key: MessageKey, params?: MessageParams): string {
  return translate(getLocale(), key, params);
}

export function useI18n() {
  const locale = useLocale();
  const translateCurrent = useCallback(
    (key: MessageKey, params?: MessageParams) => translate(locale, key, params),
    [locale],
  );
  return {
    locale,
    intlLocale: getIntlLocale(locale),
    t: translateCurrent,
    setLocale,
  };
}
