import {Activity, useMemo} from "react";
import {MoneyAmountPrivacy} from "../../ui/finance/MoneyAmount";
import {StatisticsDetailPanels} from "./components/StatisticsDetailPanels";
import {StatisticsFilters} from "./components/StatisticsFilters";
import {StatisticsOverview, StatisticsTrendPanel} from "./components/StatisticsPeriodPanels";
import {StatisticsComparisonPanel} from "./components/StatisticsSummary";
import {StatisticsLoadingFallback, StatisticsLoadError} from "./StatisticsLoadingFallback";
import {statisticsChartEngine} from "./charts/chartEngineSelection";
import {useStatisticsData} from "./hooks/useStatisticsData";
import {Button} from "../../ui/controls/Button";
import {categoryChartColorMap} from "./statisticsFormatting";
import {navigateRoute, type AppNavigation} from "../../shared/lib/navigation";
import {useI18n} from "../../shared/i18n/catalog";

const fallbackNavigate: AppNavigation["navigate"] = (tab, transition = {}) => navigateRoute({tab, ...transition});

export type StatisticsViewProps = {
  isActive?: boolean;
  routeKey?: string;
  privateAmounts?: boolean;
  navigate?: AppNavigation["navigate"];
};

export function StatisticsView({isActive = true, routeKey, privateAmounts = false, navigate = fallbackNavigate}: StatisticsViewProps) {
  const {t} = useI18n();
  const {controls, data, detail, selectMonth, reportError, reportPending, retryReport} = useStatisticsData(isActive, routeKey);
  const {selectedMonth} = detail;
  const categoryColors = useMemo(() => categoryChartColorMap([
    ...(data?.categories ?? []),
    ...(data?.comparison.category_variations ?? []),
    ...(data?.analysis?.category_matrix.rows ?? []),
  ]), [data]);
  const unknownMonthCount = useMemo(() => data?.monthly_series.filter((item) => item.activity_status === "unknown").length ?? 0, [data]);

  if (!data && reportPending) return <StatisticsLoadingFallback />;

  const hasActivity = data?.activity_status === "recorded";
  return <MoneyAmountPrivacy value={privateAmounts}>
    <div className="view-stack stats-view" aria-busy={reportPending} data-chart-engine={statisticsChartEngine}>
      {data ? <Activity mode={isActive ? "visible" : "hidden"}>
        <StatisticsOverview data={data} categoryColors={categoryColors} />
      </Activity> : null}
      <StatisticsFilters isActive={isActive} controls={controls} scope={data?.scope} reportPending={reportPending}>
        {reportError && !data ? <StatisticsLoadError message={reportError} onRetry={retryReport} /> : null}
        {reportError && data ? (
          <div className="stats-inline-error" role="alert">
            <div><strong>{t("stats.updateErrorTitle")}</strong><span>{t("stats.updateErrorKeep", {error: reportError})}</span></div>
            <Button variant="secondary" onClick={retryReport}>{t("common.retry")}</Button>
          </div>
        ) : null}
      </StatisticsFilters>

      {data && hasActivity && unknownMonthCount > 0 ? (
        <div className="stats-connectivity-status" role="status" aria-label={t("stats.coverageLabel")}>
          <strong>{t(unknownMonthCount === 1 ? "stats.noDataMonthsOne" : "stats.noDataMonthsMany", {count: unknownMonthCount})}</strong>
        </div>
      ) : null}
      {data ? <StatisticsComparisonPanel data={data} /> : null}

      {data && !hasActivity ? (
        <div className="empty-state empty-state--plain">{t("stats.noActivityPeriod")}</div>
      ) : null}

      {data && hasActivity ? (
        <Activity mode={isActive ? "visible" : "hidden"}>
          <StatisticsTrendPanel data={data} selectedMonth={selectedMonth} selectMonth={selectMonth} />
          <StatisticsDetailPanels
            detail={detail}
            categoryColors={categoryColors}
            onPrepareBudget={(categoryId, month) => navigate("planning", {search: new URLSearchParams([
              ["plan_month", month],
              ["budget_category", String(categoryId)],
            ])})}
          />
        </Activity>
      ) : null}
    </div>
  </MoneyAmountPrivacy>;
}
