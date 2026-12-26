import {getUiIntlLocale, uiText, type UiLocale} from "./foundations/locale";

const formatterCache = new Map<string, Intl.DateTimeFormat>();

export const formatMonthTitle = (date: Date, locale?: UiLocale) => {
  if (!Number.isFinite(date.getTime())) return uiText("Periodo no disponible", "Period unavailable", locale);
  const intl = getUiIntlLocale(locale);
  let formatter = formatterCache.get(intl);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(intl, {month: "long", year: "numeric"});
    formatterCache.set(intl, formatter);
  }
  return formatter.format(date).replace(/^./, (letter) => letter.toUpperCase());
};
