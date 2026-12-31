import {EyeOff} from "lucide-react";
import {useId, useMemo, useState} from "react";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {useI18n} from "../../../shared/i18n/catalog";
import {shortDayLabel, shortMonthLabel} from "../statisticsFormatting";
import SvgFinanceChart from "./engines/svg/SvgFinanceChart";
import {financeSeries, useAmountsPrivate, useChartFormat} from "./chartPresentation";
import type {FinanceChartProps, FinanceDatum} from "./chartTypes";

export function FinanceLineChart({
  points,
  title,
  height = 216,
  granularity = "month",
  selectedDate,
  onSelectPoint,
}: FinanceChartProps) {
  const {t} = useI18n();
  const titleId = useId();
  const captionId = useId();
  const readoutId = useId();
  const format = useChartFormat();
  const privateAmounts = useAmountsPrivate();
  const [preview, setPreview] = useState<FinanceDatum>();
  const data = useMemo<FinanceDatum[]>(() => {
    const labelFor = granularity === "month" ? shortMonthLabel : shortDayLabel;
    return points.map((point) => {
      const displayLabel = labelFor(point.date);
      if (point.activityStatus === "unknown") {
        return {...point, displayLabel, income: null, netExpense: null, netResult: null};
      }
      const {income, netExpense} = point;
      const netResult = point.netResult ?? (income !== null && netExpense !== null ? income - netExpense : null);
      return {...point, displayLabel, netResult};
    });
  }, [points, granularity]);
  // Keep the dates interactive without giving the plot any relative amounts.
  const plot = useMemo(() => privateAmounts
    ? data.map(point => ({...point, income: null, netExpense: null, netResult: null}))
    : data, [data, privateAmounts]);

  if (!data.length) return null;
  const previewIndex = preview ? data.indexOf(preview) : -1;
  const activeIndex = previewIndex >= 0 ? previewIndex : data.findIndex((point) => point.date === selectedDate);
  const activePoint = data[activeIndex];
  const activeUnknown = activePoint?.activityStatus === "unknown";
  const netToneClass = !activePoint || activePoint.netResult == null || privateAmounts
    ? ""
    : activePoint.netResult >= 0 ? "positive" : "negative";

  return (
    <figure className="chart-block stats-flow-card" aria-labelledby={titleId} aria-describedby={captionId} data-chart-engine="svg" data-interactive={Boolean(onSelectPoint)}>
      <span className="sr-only" id={titleId}>{title}. {privateAmounts && `${t("stats.flowHidden")}. `}{onSelectPoint ? t("stats.chartHint") : null}</span>
      {activePoint ? (
        <div id={readoutId} className={previewIndex < 0 ? "chart-inspector stats-flow-head selected" : "chart-inspector stats-flow-head"}>
          <div className="stats-flow-active">
            <div className="stats-flow-period">
              <strong>{activePoint.displayLabel}</strong>
              {activePoint.isPartial ? <span className="status-chip">{t("stats.partialPeriod")}</span> : null}
              {activeUnknown ? <span className="status-chip">{t("stats.noCoverage")}</span> : null}
            </div>
            {!activeUnknown ? (
              <span className={`stats-flow-net ${netToneClass}`}>
                {activePoint.netResult == null ? "—" : <MoneyAmount animated={false} showPlus tone="inherit" value={activePoint.netResult} label={t("stats.col.result")} />}
              </span>
            ) : null}
          </div>
          {activeUnknown ? (
            <div className="stats-flow-unknown">{t("stats.unknownActivityNote")}</div>
          ) : privateAmounts ? null : (
            <div className="stats-flow-breakdown">
              <span className="income">
                <i aria-hidden="true" />
                <b>{activePoint.income == null ? "—" : <MoneyAmount animated={false} showPlus tone="inherit" value={activePoint.income} label={t("stats.col.income")} />}</b>
              </span>
              <span className="expense">
                <i aria-hidden="true" />
                <b>{activePoint.netExpense == null ? "—" : <MoneyAmount animated={false} tone="inherit" value={-Math.abs(activePoint.netExpense)} label={t("dashboard.expenses")} />}</b>
              </span>
            </div>
          )}
        </div>
      ) : null}
      <SvgFinanceChart
        points={plot}
        datesOnly={privateAmounts}
        titleId={titleId}
        height={height}
        captionId={activePoint ? `${captionId} ${readoutId}` : captionId}
        selectedIndex={activeIndex}
        onSelectPoint={onSelectPoint}
        onHover={(index) => setPreview(index === null ? undefined : data[index])}
        format={format}
      />
      <figcaption className={activePoint ? "sr-only" : "chart-caption stats-flow-head"} id={captionId}>
        <span>{data[0].displayLabel}–{data[data.length - 1].displayLabel}</span>
        {!privateAmounts && data.some((point) => point.isPartial) ? <span className="chart-partial-description">{t("stats.partialDashNote")}</span> : null}
      </figcaption>
    </figure>
  );
}

export function ChartLegendInline({hasPartialPeriod = false, hasUnknownPeriod = false}: {hasPartialPeriod?: boolean; hasUnknownPeriod?: boolean}) {
  const {t} = useI18n();
  const privateAmounts = useAmountsPrivate();
  return (
    <div className="chart-legend-inline" aria-label={t("stats.chartLegend")}>
      {privateAmounts
        ? <span className="legend-chip"><EyeOff size={16} aria-hidden="true" />{t("stats.flowHidden")}</span>
        : financeSeries.map(({key, label, tone}) => <span key={key} className={`legend-chip ${tone}`}><i aria-hidden="true" />{label}</span>)}
      {hasPartialPeriod ? <span className="legend-chip partial"><i aria-hidden="true" />{t("stats.partialMonth")}</span> : null}
      {hasUnknownPeriod ? <span className="status-chip">{t("stats.unknownCoverageMonth")}</span> : null}
    </div>
  );
}
