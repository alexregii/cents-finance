import {Component, lazy, Suspense, useMemo, useState, type ReactNode} from "react";
import {StatisticsLoadingFallback, StatisticsLoadError} from "./StatisticsLoadingFallback";
import {loadStatisticsView} from "./loadStatisticsView";
import type {StatisticsViewProps} from "./StatisticsView";
import {t} from "../../shared/i18n/catalog";

class StatisticsDownloadBoundary extends Component<{
  children: ReactNode;
  onRetry: () => void;
}, {error: unknown}> {
  state = {error: null as unknown};

  static getDerivedStateFromError(error: unknown) {
    return {error};
  }

  render() {
    if (this.state.error) {
      return (
        <StatisticsLoadError
          message={t("stats.downloadError")}
          onRetry={this.props.onRetry}
        />
      );
    }
    return this.props.children;
  }
}

export function StatisticsSection(props: StatisticsViewProps) {
  const [attempt, setAttempt] = useState(0);
  const LazyStatisticsView = useMemo(() => lazy(async () => {
    const module = await loadStatisticsView();
    return {default: module.StatisticsView};
  }), [attempt]);
  const retry = () => setAttempt((current) => current + 1);

  return (
    <StatisticsDownloadBoundary key={attempt} onRetry={retry}>
      <Suspense fallback={<StatisticsLoadingFallback label={t("stats.downloading")} />}>
        <LazyStatisticsView {...props} />
      </Suspense>
    </StatisticsDownloadBoundary>
  );
}
