import {getIntlLocale} from "../../shared/i18n/locale";

// Planning dates represent whole days. Format and offset them independently of DST.
export function addDays(day: string, offset: number) {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export function annualDueDate(rule: {start_date: string; day_of_month: number}) {
  const month = Number(rule.start_date.slice(5, 7));
  const lastDay = new Date(Date.UTC(2000, month, 0)).getUTCDate();
  return planningDate.long(new Date(Date.UTC(2000, month - 1, Math.min(lastDay, rule.day_of_month))).toISOString());
}

const formatCache = new Map<string, Intl.DateTimeFormat>();

function dayLabel(month: "long" | "short", options: Intl.DateTimeFormatOptions = {}) {
  return (day: string) => {
    const locale = getIntlLocale();
    const key = `${locale}|${month}|${options.year ?? ""}|${options.weekday ?? ""}`;
    let format = formatCache.get(key);
    if (!format) {
      format = new Intl.DateTimeFormat(locale, {day: "numeric", month, timeZone: "UTC", ...options});
      formatCache.set(key, format);
    }
    return format.format(new Date(day));
  };
}

export const planningDate = {
  short: dayLabel("short"),
  long: dayLabel("long"),
  full: dayLabel("long", {year: "numeric"}),
  row: dayLabel("short", {weekday: "short"}),
  calendar: dayLabel("long", {weekday: "long"}),
};
