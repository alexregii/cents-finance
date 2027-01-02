import {useDesktop} from "../../../shared/hooks/useDesktop";
import {useCallback, useEffect, useEffectEvent, useLayoutEffect, useState} from "react";
import {navigateRoute, parseRoute, searchForTab, useRouteKey} from "../../../shared/lib/navigation";
import {useLatestRead} from "../../../shared/hooks/useLatestRead";
import {statisticsApi as api} from "../api";
import {validateStatisticsRange, type StatisticsDateRange} from "../../../shared/api/statisticsRange";
import {readStatisticsRoute, reportParams, statisticsParams} from "../statisticsRoute";
import type {MonthStatisticsPayload, StatisticsBasis, StatisticsPayload, StatisticsPeriod} from "../types";
import {t} from "../../../shared/i18n/catalog";

type Filters = ReturnType<typeof readStatisticsRoute>;

function rangeEditor(filters: Filters) {
  const {period, range, basis} = filters;
  const custom = period === "custom";
  return {
    key: custom ? [period, basis, range.from, range.to].join("/") : [period, basis].join("/"),
    open: custom,
    draft: range,
    error: custom ? validateStatisticsRange(range) : "",
  };
}

function replaceReport(filters: Filters, dates?: StatisticsDateRange) {
  if (parseRoute().tab !== "statistics") return;
  const search = statisticsParams(filters.period, filters.basis, filters.period === "custom" ? filters.range : dates);
  if (filters.selectedMonth) search.set("month", filters.selectedMonth);
  navigateRoute({tab: "statistics", search, history: "replace"});
}

export function useStatisticsData(isActive: boolean, routeKey?: string) {
  const desktop = useDesktop();
  const url = new URL(useRouteKey(routeKey));
  const filters = readStatisticsRoute(searchForTab("statistics", parseRoute(url)));
  const {period, basis, range, selectedMonth} = filters;
  const params = reportParams(filters);
  const query = params?.toString();

  // A draft belongs to this report. Resolving its dates or selecting a
  // month keeps the editor intact. A different scope starts a new draft.
  const initial = rangeEditor(filters);
  const [editor, setEditor] = useState(initial);
  if (editor.key !== initial.key) setEditor(initial);

  const [data, setData] = useState<StatisticsPayload | null>(null);
  const report = useLatestRead(t("stats.loadError"), true);
  const retryReport = () => params && report.read((signal) => api.statistics(params, {signal}), setData);
  const loadReport = useEffectEvent(() => {
    if (!params) {
      report.cancel();
      report.setError("");
    } else {
      void retryReport();
    }
  });
  const requested = isActive || (!data && !report.error) ? query : null;
  useEffect(() => {
    if (requested !== null) loadReport();
  }, [requested]);

  const scope = data?.scope;
  const matches = scope?.period === period && scope.basis === basis &&
    (period !== "custom" || scope.date_from === range.from && scope.date_to === range.to);
  const point = matches ? data?.monthly_series.find((item) => item.month === selectedMonth) : undefined;
  const [detail, setDetail] = useState<{point: NonNullable<typeof point>; data: MonthStatisticsPayload}>();
  // Back refreshes the report and replaces its points. Keep the same desktop
  // detail mounted during revalidation so its dialog and focused row survive.
  const current = detail && detail.point === point;
  const monthData = detail && (current || (desktop && point && detail.point.detail_url === point.detail_url))
    ? detail.data : null;
  const month = useLatestRead(t("stats.monthLoadError"));
  const retryMonth = () => point && month.read((signal) => api.monthStatistics(point.detail_url, signal),
    (data) => setDetail({point, data}));
  const loadMonth = useEffectEvent(() => {
    if (!isActive || !point || current) {
      month.cancel();
      month.setError("");
      if (isActive && !point) setDetail(undefined);
      return;
    }
    void retryMonth();
  });
  useLayoutEffect(() => loadMonth(), [point, isActive]);

  // Only the server knows the actual dates and available months of a preset.
  // Never publish dates from the previous report during a route change.
  const publishScope = useEffectEvent(() => {
    if (!scope || !matches || !isActive) return;
    replaceReport({...filters, selectedMonth: point?.month ?? ""}, {from: scope.date_from, to: scope.date_to});
  });
  useEffect(() => {publishScope();}, [isActive, matches, scope, selectedMonth]);

  function applyCustomRange() {
    const error = validateStatisticsRange(editor.draft);
    setEditor({...editor, error});
    if (error) return;
    const next = {...filters, period: "custom" as const, range: editor.draft};
    if (reportParams(next)?.toString() === query) void retryReport();
    else replaceReport(next);
  }

  // Read the visible report at the time of the click.
  const selectMonth = useCallback((month: string) => {
    const {tab, search} = parseRoute();
    if (tab !== "statistics" || (search.get("month") ?? "") === month) return;
    if (month) search.set("month", month);
    else search.delete("month");
    navigateRoute({tab, search, history: "replace"});
  }, []);

  return {
    data, selectMonth,
    detail: {
      selectedMonth: point?.month ?? "", monthData, retryMonth, monthError: month.error,
      monthPending: month.loading && !monthData, monthRefreshing: month.loading && Boolean(monthData),
      recorded: (monthData ? monthData.activity_status : point?.activity_status) === "recorded",
    },
    reportError: report.error, reportPending: report.loading, retryReport,
    controls: {
      period, basis, draftRange: editor.draft, applyCustomRange,
      customApplyPending: period === "custom" && report.loading,
      customEditorOpen: editor.open,
      rangeError: editor.error,
      openCustomEditor: () => {
        if (editor.open) return;
        const draft = matches && scope ? {from: scope.date_from, to: scope.date_to} : editor.draft;
        setEditor({...editor, open: true, draft, error: ""});
      },
      setDraftRange: (draft: StatisticsDateRange) =>
        setEditor({...editor, draft, error: editor.error ? validateStatisticsRange(draft) : ""}),
      setBasis: (basis: StatisticsBasis) => {
        const next = {...filters, basis};
        // Change the applied report while keeping unsubmitted dates out of the URL.
        if (editor.open) setEditor({...editor, key: rangeEditor(next).key});
        replaceReport(next);
      },
      selectPreset: (period: Exclude<StatisticsPeriod, "custom">) => {
        setEditor({...editor, open: false, error: ""});
        replaceReport({...filters, period});
      },
      resetFilters: () => {
        const defaults = readStatisticsRoute(new URLSearchParams());
        setEditor(rangeEditor(defaults));
        replaceReport(defaults);
      },
    },
  };
}
