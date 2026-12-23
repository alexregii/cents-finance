import {useMemo} from "react";
import type {AgChartOptions} from "ag-charts-community";
import {formatPercent} from "../../../statisticsFormatting";
import {categorySegmentKey, type CategoryPlotProps, type CategorySegment} from "../../chartTypes";
import {AgCharts, agChartDefaults, agChartLocaleText, agChartStyle} from "./agChartSetup";
import {useI18n} from "../../../../../shared/i18n/catalog";

export default function AgCategoryDonut({segments, title, label, format, selectedKey, onSelectSegment}: CategoryPlotProps) {
  const {locale, t} = useI18n();
  const options = useMemo<AgChartOptions<CategorySegment>>(() => ({
    ...agChartDefaults,
    data: segments,
    padding: 0,
    locale: {
      localeText: {
        ...agChartLocaleText(locale),
        ariaAnnounceChart: locale === "en" ? "chart, ${seriesCount}[number] series" : "gráfico, número de series: ${seriesCount}[number]",
      },
    },
    tooltip: {enabled: true, range: "exact", delay: 0},
    listeners: {
      seriesNodeClick: ({datum}) => {
        const key = categorySegmentKey(datum);
        onSelectSegment(selectedKey === key ? null : key);
      },
    },
    series: [{
      type: "donut",
      angleKey: "amount",
      angleName: label,
      calloutLabelKey: "family_name",
      calloutLabel: {enabled: false},
      sectorLabel: {enabled: false},
      fills: segments.map((segment) => segment.color),
      strokeWidth: 0,
      sectorSpacing: segments.length === 1 ? 0 : 2,
      innerRadiusRatio: 0.77,
      tooltip: {
        enabled: true,
        renderer: ({datum}) => ({
          title: datum.family_name,
          data: [
            {label, value: format.amount(datum.amount)},
            {label: t("stats.percentage"), value: formatPercent(datum.percentage)},
          ],
        }),
      },
    }],
  }), [format, label, locale, t, onSelectSegment, segments, selectedKey]);

  return (
    <div className="ag-donut-shell" aria-label={title}>
      <AgCharts options={options} style={agChartStyle} />
    </div>
  );
}
