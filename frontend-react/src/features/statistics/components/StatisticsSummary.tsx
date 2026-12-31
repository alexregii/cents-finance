import {memo} from "react";
import {ArrowDownLeft, ArrowUpRight, RotateCcw} from "lucide-react";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {useI18n} from "../../../shared/i18n/catalog";
import {useAmountsPrivate} from "../charts/chartPresentation";
import {formatPercent} from "../statisticsFormatting";
import type {StatisticsPayload} from "../types";

export const StatisticsSummaryPanel = memo(function StatisticsSummaryPanel({data, showTitle}: {data: StatisticsPayload; showTitle?: boolean}) {
  const {t} = useI18n();
  const {summary} = data;
  const known = data.activity_status === "recorded";
  const privateAmounts = useAmountsPrivate();
  const wideResult = showTitle && known && !privateAmounts && Math.abs(summary.analytical_result) >= 1_000_000_000;
  return (
    <section className="stats-summary-panel" aria-labelledby="statistics-summary-title">
      <h2 className={showTitle ? undefined : "sr-only"} id="statistics-summary-title">{t("stats.periodResult")}</h2>
      <dl className="stats-summary-pair">
        <div>
          <dt><ArrowDownLeft aria-hidden="true" />{t("dashboard.income")}</dt>
          <dd>{known ? <MoneyAmount value={summary.income} privateAmounts={privateAmounts} label={t("stats.incomePeriod")} /> : t("stats.unknownPlural")}</dd>
        </div>
        <div>
          <dt><ArrowUpRight aria-hidden="true" />{t("dashboard.expenses")}</dt>
          <dd>{known ? <MoneyAmount value={-summary.net_expense || 0} privateAmounts={privateAmounts} label={t("stats.expensePeriod")} /> : t("stats.unknownPlural")}</dd>
        </div>
      </dl>
      <div className="stats-primary-result">
        <span>{t("dashboard.incomeMinusExpenses")}</span>
        <strong data-wide={wideResult || undefined}>
          {known ? <MoneyAmount value={summary.analytical_result} privateAmounts={privateAmounts} label={t("stats.periodResult")} /> : t("stats.unknown")}
        </strong>
      </div>
    </section>
  );
});

export const StatisticsComparisonPanel = memo(function StatisticsComparisonPanel({data}: {data: StatisticsPayload}) {
  const {t} = useI18n();
  const {summary, comparison} = data;
  if (data.activity_status !== "recorded") return null;
  const showPrevious = comparison.previous_activity_status === "recorded" && comparison.is_comparable;
  const privateAmounts = useAmountsPrivate();
  const savings = (value: number | null) => privateAmounts ? "••••" : formatPercent(value);
  return (
    <section className="stats-comparison" aria-label={t("stats.complementarySummary")}>
      <dl>
        <div>
          <dt>{t("stats.savingsRate")}</dt>
          <dd>{savings(summary.savings_rate)}</dd>
          {showPrevious ? <dd className="stats-previous-label">{t("stats.prevShort")} {savings(comparison.previous.savings_rate)}</dd> : null}
        </div>
        {summary.refunds_applied > 0 ? <div className="stats-refund-note">
          <dt><RotateCcw aria-hidden="true" />{t("stats.refunds")}</dt>
          <dd><MoneyAmount animated={false} value={summary.refunds_applied} tone="inherit" label={t("stats.refunds")} /></dd>
        </div> : null}
      </dl>
    </section>
  );
});
