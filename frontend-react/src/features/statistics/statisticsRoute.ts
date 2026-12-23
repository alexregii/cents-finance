import {ledgerDate} from "../../format";
import {validateStatisticsRange, type StatisticsDateRange} from "../../shared/api/statisticsRange";
import type {StatisticsBasis, StatisticsPeriod} from "./types";

const presetPeriods = new Set<StatisticsPeriod>(["3", "6", "12", "custom"]);
const bases = new Set<StatisticsBasis>(["analytics", "all"]);
const monthPattern = /^\d{4}-\d{2}$/;

export function defaultStatisticsRange(): StatisticsDateRange {
  const to = ledgerDate();
  const start = new Date(to);
  start.setUTCMonth(start.getUTCMonth() - 2, 1);
  return {from: start.toISOString().slice(0, 10), to};
}

export const readStatisticsRoute = (params = new URLSearchParams(window.location.search)) => {
  const rawPeriod = params.get("period") as StatisticsPeriod | null;
  const rawBasis = params.get("basis") as StatisticsBasis | null;
  const fallbackRange = defaultStatisticsRange();
  const range = {
    from: params.get("date_from") || fallbackRange.from,
    to: params.get("date_to") || fallbackRange.to,
  };
  const period = rawPeriod && presetPeriods.has(rawPeriod) ? rawPeriod : "12";
  const basis = rawBasis && bases.has(rawBasis) ? rawBasis : "analytics";
  const rawMonth = params.get("month") || "";
  return {
    period,
    basis,
    range,
    selectedMonth: monthPattern.test(rawMonth) ? rawMonth : "",
  };
};

export function statisticsParams(period: StatisticsPeriod, basis: StatisticsBasis, range?: StatisticsDateRange | null) {
  const params = new URLSearchParams({period, basis});
  if (range) {
    params.set("date_from", range.from);
    params.set("date_to", range.to);
  }
  return params;
}

export function reportParams({period, basis, range}: ReturnType<typeof readStatisticsRoute>) {
  if (period === "custom" && validateStatisticsRange(range)) return null;
  return statisticsParams(period, basis, period === "custom" ? range : null);
}
