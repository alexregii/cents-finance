import {useContext} from "react";
import {areAmountsPrivate, euro, maskedEuro} from "../../../format";
import {MoneyAmountPrivacy} from "../../../ui/finance/MoneyAmount";
import {chartTickValue} from "../statisticsFormatting";
import type {StatisticsMonthlyPoint} from "../types";
import type {ChartFormat, FinanceChartPoint} from "./chartTypes";
import {t} from "../../../shared/i18n/catalog";

const visible: ChartFormat = {amount: euro, tick: chartTickValue};
const hidden: ChartFormat = {amount: () => maskedEuro, tick: () => "••••"};

export function useAmountsPrivate() {
  return useContext(MoneyAmountPrivacy) || areAmountsPrivate();
}

export function useChartFormat() {
  return useAmountsPrivate() ? hidden : visible;
}

export const financeSeries = [
  {key: "income", get label() { return t("stats.series.income"); }, tone: "income"},
  {key: "netExpense", get label() { return t("stats.series.expense"); }, tone: "expense"},
  {key: "netResult", get label() { return t("stats.series.result"); }, tone: "result"},
] as const;

export function monthlyChartPoint(item: StatisticsMonthlyPoint): FinanceChartPoint {
  return {
    date: item.month,
    income: item.income,
    netExpense: item.net_expense,
    netResult: item.analytical_result,
    activityStatus: item.activity_status,
    isPartial: item.is_partial || !item.is_complete,
  };
}
