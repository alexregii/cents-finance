import {useCallback} from "react";
import {formatMessage, type MessageParams} from "../../ui/foundations/locale";
import {en} from "./en";
import {es, type MessageKey} from "./es";
import {getIntlLocale, getLocale, setLocale, useLocale, type AppLocale} from "./locale";

export type {MessageKey} from "./es";
export type {MessageParams} from "../../ui/foundations/locale";

type Catalog = Record<MessageKey, string>;
const catalogs: Partial<Record<AppLocale, Catalog>> = {es, en};

// Keep the additional languages out of the initial bundle. The service worker
// includes both chunks in its versioned shell for subsequent offline visits.
export async function loadCatalog(locale: AppLocale): Promise<void> {
  if (catalogs[locale]) return;
  if (locale === "fr") catalogs.fr = (await import("./fr")).fr;
  if (locale === "de") catalogs.de = (await import("./de")).de;
}

export function getCatalog(locale: AppLocale): Catalog {
  return catalogs[locale] ?? en;
}

function translate(locale: AppLocale, key: MessageKey, params?: MessageParams): string {
  return formatMessage(getCatalog(locale)[key], params);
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
