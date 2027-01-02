import {ArrowUp} from "lucide-react";
import {useDesktop} from "../../../shared/hooks/useDesktop";
import {formatMonth} from "../../../format";
import {SectionHeader} from "../../../shared/components/ui";
import {useI18n} from "../../../shared/i18n/catalog";
import type {useStatisticsData} from "../hooks/useStatisticsData";
import {CategoryBreakdown} from "./StatisticsTables";
import {StatisticsInsightsPanel} from "./StatisticsInsights";
import {Button, CardAction, TextButton} from "../../../ui/controls/Button";
import type {StatisticsCategoryColorMap} from "../statisticsFormatting";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {useAmountsPrivate} from "../charts/chartPresentation";

function MonthDetailLoading() {
  const {t} = useI18n();
  return (
    <div className="stats-detail-skeleton" aria-busy="true" aria-label={t("stats.loadingMonthDetail")}>
      <div className="skeleton-copy"><span className="skeleton-line short" /><span className="skeleton-line medium" /></div>
      <div className="chart-placeholder skeleton-panel" />
    </div>
  );
}

export function StatisticsDetailPanels({detail, categoryColors, onPrepareBudget}: {
  detail: ReturnType<typeof useStatisticsData>["detail"];
  categoryColors: StatisticsCategoryColorMap;
  onPrepareBudget: (categoryId: number, month: string) => void;
}) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const {selectedMonth, monthData, monthPending, monthError, retryMonth, recorded} = detail;
  const privateAmounts = useAmountsPrivate();
  if (!selectedMonth) return null;
  const monthLabel = formatMonth(selectedMonth);

  return (
    <section className="stats-month-detail-panel" id="statistics-month-detail" aria-busy={detail.monthRefreshing || undefined} tabIndex={-1} aria-label={t("stats.monthDetailLabel", {month: monthLabel})}>
      <div className="stats-month-detail-body">
        <SectionHeader
          title={monthLabel}
          detail={!recorded ? t("stats.noData") : monthData?.scope.is_partial ? t("stats.partialMonth") : undefined}
        />
        {!recorded && !monthPending && !monthError ? <div className="empty-state empty-state--plain">{t("stats.noActivityMonth")}</div> : null}
        {monthPending ? <MonthDetailLoading /> : null}
        {!monthPending && monthError ? (
          <div className="stats-inline-error" role="alert">
            <div><strong>{t("stats.monthLoadErrorTitle")}</strong><span>{monthError}</span></div>
            <Button variant="secondary" onClick={retryMonth}>{t("stats.retryDetail")}</Button>
          </div>
        ) : null}
        {recorded && !monthPending && !monthError && monthData ? (
          <div className="stats-month-detail-content">
            <dl className="stats-month-totals" aria-label={t("stats.summaryOfMonth", {month: monthLabel})}>
              <div>
                <dt>{t("dashboard.income")}</dt>
                <dd className="positive"><MoneyAmount animated={false} tone="inherit" value={monthData.summary.income} label={t("stats.monthIncome")} /></dd>
              </div>
              <div>
                <dt>{t("dashboard.expenses")}</dt>
                <dd><MoneyAmount animated={false} tone="inherit" value={-monthData.summary.net_expense || 0} label={t("stats.monthNetExpense")} /></dd>
              </div>
              <div>
                <dt>{t("stats.col.result")}</dt>
                <dd className={privateAmounts ? undefined : monthData.summary.analytical_result >= 0 ? "positive" : "negative"}>
                  <MoneyAmount animated={false} tone="inherit" value={monthData.summary.analytical_result} label={t("stats.monthResult")} />
                </dd>
              </div>
            </dl>

            {monthData.categories.length ? (
              <section className="stats-detail-section" aria-labelledby="statistics-month-categories-title">
                <div className="stats-detail-heading"><h3 id="statistics-month-categories-title">{t("stats.categoriesOfMonth")}</h3></div>
                <CategoryBreakdown month={desktop ? monthLabel : undefined} items={monthData.categories} categoryColors={categoryColors} />
              </section>
            ) : null}

            {monthData.insights ? <StatisticsInsightsPanel key={selectedMonth} insights={monthData.insights} selectedMonth={selectedMonth} onPrepareBudget={onPrepareBudget} /> : null}
          </div>
        ) : null}
      </div>
      {recorded && !monthPending && !monthError && monthData?.movements_url ? (
        <CardAction data-history-focus={desktop ? "stats-month-movements" : undefined} href={monthData.movements_url}>{t("stats.viewTxOfMonth", {month: monthLabel})}</CardAction>
      ) : null}
      {desktop && <TextButton className="stats-back-to-chart" onClick={() => {
        const chart = document.querySelector(".stats-trend-panel");
        chart?.querySelector("select")?.focus({preventScroll: true});
        chart?.scrollIntoView({block: "start"});
      }}><ArrowUp aria-hidden="true" />{t("stats.backToChart")}</TextButton>}
    </section>
  );
}
