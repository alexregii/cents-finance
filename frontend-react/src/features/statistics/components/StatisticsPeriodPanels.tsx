import {memo, useMemo, useState} from "react";
import {ArrowRight} from "lucide-react";
import {SectionHeader} from "../../../shared/components/ui";
import {useI18n} from "../../../shared/i18n/catalog";
import {SegmentedControl, SegmentedItem} from "../../../ui/controls/SegmentedControl";
import type {StatisticsPayload} from "../types";
import {CategoryDonut} from "../charts/CategoryDonut";
import {ChartLegendInline, FinanceLineChart} from "../charts/FinanceLineChart";
import {monthlyChartPoint} from "../charts/chartPresentation";
import {StatisticsAdvancedAnalysis} from "./StatisticsAnalysis";
import {CategoryQuickLinks, CategoryTableAction, expenseSegments, MonthlySeriesControls} from "./StatisticsTables";
import {StatisticsSummaryPanel} from "./StatisticsSummary";
import {categoryColorAt, type StatisticsCategoryColorMap} from "../statisticsFormatting";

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

export const StatisticsOverview = memo(function StatisticsOverview({data, categoryColors}: {
  data: StatisticsPayload;
  categoryColors: StatisticsCategoryColorMap;
}) {
  const {t} = useI18n();
  const [income, setIncome] = useState(false);
  const label = t(income ? "dashboard.income" : "dashboard.expenses");
  const total = income ? data.summary.income : data.summary.net_expense;
  const rows = useMemo(() => income
    ? (data.income_categories ?? []).map((item, index) => ({...item, amount: item.income, color: categoryColorAt(index)}))
    : expenseSegments(data.categories, categoryColors), [income, data, categoryColors]);
  const empty = total > 0
    ? t("stats.noCategoryBreakdown")
    : t(income ? "stats.noIncomePeriod" : "stats.noExpensePeriod");
  if (data.activity_status !== "recorded") return <StatisticsSummaryPanel data={data} />;
  return (
    <div className="stats-overview">
      <div className="stats-overview-primary">
        <div className="stats-chart-card">
          <SegmentedControl className="stats-kind" aria-label={t("stats.analyzeByCategory")}>
            <SegmentedItem selected={!income} onClick={() => setIncome(false)}>{t("dashboard.expenses")}</SegmentedItem>
            <SegmentedItem selected={income} onClick={() => setIncome(true)}>{t("dashboard.income")}</SegmentedItem>
          </SegmentedControl>
          <CategoryDonut segments={rows} total={total} label={label} />
        </div>
        <StatisticsSummaryPanel data={data} />
      </div>
      <div className="stats-overview-secondary">
        <section className="stats-category-panel" aria-labelledby="statistics-categories-title">
          <h2 id="statistics-categories-title" aria-live="polite" aria-atomic="true">{t("stats.labelByCategory", {label})}</h2>
          {rows.length ? <CategoryQuickLinks key={label} rows={rows} label={label} /> : <p className="stats-empty-breakdown">{empty}</p>}
          {data.movements_url ? <a className="stats-all-movements" href={data.movements_url}>{t("stats.viewAllMovements")} <ArrowRight aria-hidden="true" /></a> : null}
        </section>
        {data.categories.length || data.analysis ? <div className="stats-period-reports" role="group" aria-label={t("stats.periodReports")}>
          {data.categories.length ? <CategoryTableAction items={data.categories} categoryColors={categoryColors} /> : null}
          {data.analysis ? <StatisticsAdvancedAnalysis analysis={data.analysis} comparison={data.comparison} categoryColors={categoryColors} /> : null}
        </div> : null}
      </div>
    </div>
  );
});
