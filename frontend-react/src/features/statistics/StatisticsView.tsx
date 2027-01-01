import {Activity, useCallback, useMemo, useState} from "react";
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
import type {Category} from "../../shared/model/categories";

const fallbackNavigate: AppNavigation["navigate"] = (tab, transition = {}) => navigateRoute({tab, ...transition});

export type StatisticsViewProps = {
  categories?: Category[];
  isActive?: boolean;
  routeKey?: string;
  privateAmounts?: boolean;
  navigate?: AppNavigation["navigate"];
};

export function StatisticsView({categories, isActive = true, routeKey, privateAmounts = false, navigate = fallbackNavigate}: StatisticsViewProps) {
  const {t} = useI18n();
  const {controls, data, detail, selectMonth, reportError, reportPending, retryReport} = useStatisticsData(isActive, routeKey);
  const {selectedMonth} = detail;
  const categoryColors = useMemo(() => categoryChartColorMap(categories), [categories]);
  const unknownMonthCount = useMemo(() => data?.monthly_series.filter((item) => item.activity_status === "unknown").length ?? 0, [data]);

  const [wide, setWide] = useState(false);
  const measure = useCallback((view: HTMLDivElement | null) => {
    if (!view || typeof ResizeObserver === "undefined") return;
    // The navigation rail changes the space available without resizing the window.
    const update = () => {
      // Reordering a dialog's ancestors removes it from the browser's top layer.
      // Let the open sheet resize on its own and reorder the page once it closes.
      const sheet = view.querySelector("dialog[open]:not([data-inline])");
      if (sheet) {
        sheet.addEventListener("close", update, {once: true});
        return;
      }
      if (view.clientWidth) setWide(view.clientWidth >= 42 * parseFloat(getComputedStyle(document.documentElement).fontSize));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(view);
    return () => observer.disconnect();
  }, []);

  if (!data && reportPending) return <StatisticsLoadingFallback />;

  const hasActivity = data?.activity_status === "recorded";
  const overview = data ? <Activity key="overview" mode={isActive ? "visible" : "hidden"}>
    <StatisticsOverview data={data} categoryColors={categoryColors} wide={wide} />
  </Activity> : null;
  const filters = (
    <StatisticsFilters key="filters" isActive={isActive} wide={wide} controls={controls} scope={data?.scope} reportPending={reportPending}>
      {reportError && !data ? <StatisticsLoadError message={reportError} onRetry={retryReport} /> : null}
      {reportError && data ? (
        <div className="stats-inline-error" role="alert">
          <div><strong>{t("stats.updateErrorTitle")}</strong><span>{t("stats.updateErrorKeep", {error: reportError})}</span></div>
          <Button variant="secondary" onClick={retryReport}>{t("common.retry")}</Button>
        </div>
      ) : null}
    </StatisticsFilters>
  );
  return <MoneyAmountPrivacy value={privateAmounts}>
    <div ref={measure} className="view-stack stats-view" aria-busy={reportPending} data-chart-engine={statisticsChartEngine}>
      {wide ? [filters, overview] : [overview, filters]}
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
