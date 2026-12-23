import {Button} from "../../ui/controls/Button";
import {useI18n} from "../../shared/i18n/catalog";
import {LoadingChart, LoadingDonut} from "./charts/ChartLoading";
import {statisticsChartEngine} from "./charts/chartEngineSelection";

export function StatisticsLoadError({message, onRetry}: {message: string; onRetry: () => void}) {
  const {t} = useI18n();
  return (
    <div className="stats-inline-error">
      <span role="alert">{message}</span>
      <Button variant="primary" onClick={onRetry}>{t("common.retry")}</Button>
    </div>
  );
}

export function StatisticsLoadingFallback({label}: {label?: string}) {
  const {t} = useI18n();
  const text = label ?? t("stats.loading");
  return (
    <div className="view-stack stats-view" aria-busy="true" aria-label={text} data-chart-engine={statisticsChartEngine}>
      <div className="stats-overview" aria-hidden="true">
        <div className="stats-overview-primary">
          <LoadingDonut />
          <div className="stats-summary-panel skeleton-panel" />
        </div>
        <div className="stats-category-panel">
          <span className="skeleton-line short" />
          <div className="stats-category-rank skeleton-panel" />
        </div>
      </div>
      <section className="stats-trend-panel" aria-hidden="true">
        <LoadingChart />
      </section>
      <span className="sr-only" role="status">{text}</span>
    </div>
  );
}
