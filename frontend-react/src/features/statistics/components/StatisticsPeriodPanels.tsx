import {memo, useEffect, useMemo, useState} from "react";
import {ArrowRight, ChartBar, ChartPie} from "lucide-react";
import {SectionHeader} from "../../../shared/components/ui";
import {useI18n} from "../../../shared/i18n/catalog";
import {TextButton} from "../../../ui/controls/Button";
import {SegmentedControl, SegmentedItem} from "../../../ui/controls/SegmentedControl";
import type {StatisticsPayload} from "../types";
import {CategoryDonut} from "../charts/CategoryDonut";
import {ChartLegendInline, FinanceLineChart} from "../charts/FinanceLineChart";
import {monthlyChartPoint, useAmountsPrivate} from "../charts/chartPresentation";
import {StatisticsAdvancedAnalysis} from "./StatisticsAnalysis";
import {CategoryQuickLinks, CategoryTableAction, expenseSegments, MonthlySeriesControls} from "./StatisticsTables";
import {StatisticsSummaryPanel} from "./StatisticsSummary";
import {categoryChartColor, type StatisticsCategoryColorMap} from "../statisticsFormatting";

export const StatisticsTrendPanel = memo(function StatisticsTrendPanel({
  data,
  selectedMonth,
  selectMonth,
}: {
  data: StatisticsPayload;
  selectedMonth: string;
  selectMonth: (month: string) => void;
}) {
  const {t} = useI18n();
  const monthlyPoints = useMemo(() => data.monthly_series.map(monthlyChartPoint), [data.monthly_series]);
  const hasPartialMonth = monthlyPoints.some((point) => point.isPartial);
  const hasUnknownMonth = monthlyPoints.some((point) => point.activityStatus === "unknown");

  return (
    <section className="stats-trend-panel" aria-label={t("stats.trendLabel")}>
      <SectionHeader
        title={t("stats.netFlowTitle")}
        action={<ChartLegendInline hasPartialPeriod={hasPartialMonth} hasUnknownPeriod={hasUnknownMonth} />}
      />
      <FinanceLineChart
        points={monthlyPoints}
        title={t("stats.netFlowChartTitle")}
        selectedDate={selectedMonth}
        onSelectPoint={selectMonth}
      />
      <MonthlySeriesControls rows={data.monthly_series} selectedMonth={selectedMonth} onSelectMonth={selectMonth} />
    </section>
  );
});

export const StatisticsOverview = memo(function StatisticsOverview({data, categoryColors, wide}: {
  wide: boolean;
  data: StatisticsPayload;
  categoryColors: StatisticsCategoryColorMap;
}) {
  const {t} = useI18n();
  const [circular, setCircular] = useState(false);
  const [income, setIncome] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const hidden = useAmountsPrivate();
  const showRing = !wide || circular;
  const label = t(income ? "dashboard.income" : "dashboard.expenses");
  const total = income ? data.summary.income : data.summary.net_expense;
  const rows = useMemo(() => income
    ? (data.income_categories ?? []).map(item => ({...item, amount: item.income, color: categoryChartColor(item, categoryColors)}))
    : expenseSegments(data.categories, categoryColors), [income, data, categoryColors]);
  useEffect(() => {setSelectedKey(null);}, [label, rows, hidden]);
  useEffect(() => {setFocusedKey(null);}, [label, rows, hidden, showRing]);
  const empty = total > 0
    ? t("stats.noCategoryBreakdown")
    : t(income ? "stats.noIncomePeriod" : "stats.noExpensePeriod");
  if (data.activity_status !== "recorded") return <StatisticsSummaryPanel data={data} />;
  const heading = <h2 id="statistics-categories-title" aria-live="polite" aria-atomic="true">{t("stats.labelByCategory", {label})}</h2>;
  const summary = <StatisticsSummaryPanel data={data} showTitle={wide} />;
  const reports = Boolean(data.categories.length || data.analysis);
  return (
    <div className={wide ? "stats-overview stats-compare" : "stats-overview"}>
      <div className="stats-overview-primary" role={wide ? "region" : undefined} aria-labelledby={wide ? "statistics-categories-title" : undefined}>
        <div className="stats-chart-card">
          {wide && heading}
          <SegmentedControl className="stats-kind" aria-label={t("stats.analyzeByCategory")}>
            <SegmentedItem selected={!income} onClick={() => setIncome(false)}>{t("dashboard.expenses")}</SegmentedItem>
            <SegmentedItem selected={income} onClick={() => setIncome(true)}>{t("dashboard.income")}</SegmentedItem>
          </SegmentedControl>
          {wide && rows.length > 0 && <TextButton className="stats-chart-switch" onClick={() => setCircular(value => !value)}>
            {circular ? <ChartBar aria-hidden="true" /> : <ChartPie aria-hidden="true" />}
            {t(circular ? "stats.showBars" : "stats.showRing")}
          </TextButton>}
          {showRing && <CategoryDonut segments={rows} total={total} label={label}
            selectedKey={selectedKey} onSelectSegment={setSelectedKey} focusedKey={focusedKey} onFocusSegment={setFocusedKey} />}
        </div>
        {!wide && summary}
        <section className="stats-category-panel" aria-labelledby={wide ? undefined : "statistics-categories-title"}>
          {!wide && heading}
          {rows.length ? <CategoryQuickLinks key={label} rows={rows} label={label} selectedKey={selectedKey}
            focusedKey={showRing ? focusedKey : null} barTotal={showRing ? undefined : total} /> : <p className="stats-empty-breakdown">{empty}</p>}
          {data.movements_url ? <a className="stats-all-movements" href={data.movements_url}>
            {t(wide ? "stats.periodMovements" : "stats.viewAllMovements")} <ArrowRight aria-hidden="true" />
          </a> : null}
        </section>
      </div>
      {(wide || reports) && <div className="stats-overview-secondary">
        {wide && summary}
        {reports && <div className="stats-period-reports" role="group" aria-label={t(wide ? "stats.expenseReports" : "stats.periodReports")}>
          {wide && <h3>{t("stats.expenseReports")}</h3>}
          {data.categories.length ? <CategoryTableAction items={data.categories} categoryColors={categoryColors} showScope={wide} /> : null}
          {data.analysis ? <StatisticsAdvancedAnalysis analysis={data.analysis} comparison={data.comparison} categoryColors={categoryColors} showScope={wide} /> : null}
        </div>}
      </div>}
    </div>
  );
});
