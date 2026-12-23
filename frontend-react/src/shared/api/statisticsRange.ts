import {ledgerDate} from "../../format";
import {t} from "../i18n/catalog";

// Statistics and the attributed transaction list accept the same inclusive calendar range.
export interface StatisticsDateRange {
  from: string;
  to: string;
}

export function isIsoDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function validateStatisticsRange({from, to}: StatisticsDateRange, today = ledgerDate()) {
  if (!from || !to) return t("stats.range.missing");
  if (!isIsoDate(from) || !isIsoDate(to)) return t("stats.range.invalid");
  if (from > to) return t("stats.range.order");
  if (to > today) return t("stats.range.future");
  const monthIndex = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
  if (monthIndex(to) - monthIndex(from) >= 120) return t("stats.range.maxMonths");
  return "";
}
