import {useEffect, useState} from "react";
import type {DashboardOverview} from "../../shared/model/dashboard";
import type {Metrics} from "../../shared/model/metrics";
import {dashboardApi} from "./api";

type Result = {metrics: Metrics; overview?: DashboardOverview; error?: "load" | "stale"};

export function useDashboardOverview(metrics: Metrics, enabled: boolean) {
  const [result, setResult] = useState<Result>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const {signal} = controller;
    // Skip an effect that React has already discarded before the first network turn.
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const overview = await dashboardApi.dashboardOverview(signal);
        if (signal.aborted) return;
        if (overview.total_balance !== metrics.total_balance || overview.daily_balances[0]?.date !== metrics.start) {
          setResult({metrics, error: "stale"});
        } else {
          setResult({metrics, overview});
        }
      } catch {
        if (!signal.aborted) setResult({metrics, error: "load"});
      }
    });
    return () => controller.abort();
  }, [enabled, metrics, attempt]);

  const current = enabled && result?.metrics === metrics ? result : undefined;
  return {
    overview: current?.overview,
    error: current?.error,
    retry: () => {setResult(undefined); setAttempt((value) => value + 1);},
  };
}
