import {Suspense, useEffect, useState} from "react";
import {ChevronRight, EyeOff} from "lucide-react";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {useI18n} from "../../../shared/i18n/catalog";
import {formatPercent} from "../statisticsFormatting";
import {CategoryChartEngine} from "./chartEngineRuntime";
import {statisticsChartEngine} from "./chartEngineSelection";
import {useAmountsPrivate, useChartFormat} from "./chartPresentation";
import {categorySegmentKey, type CategoryChartProps} from "./chartTypes";

function amountSize(whole: string): "medium" | "long" | undefined {
  return whole.length > 9 ? "long" : whole.length > 6 ? "medium" : undefined;
}

export function CategoryDonut({segments, total, label}: CategoryChartProps) {
  const {t, locale} = useI18n();
  const hidden = useAmountsPrivate();
  const format = useChartFormat();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const interactive = !hidden && total > 0 && segments.length > 0;
  const selected = interactive && selectedKey
    ? segments.find((segment) => categorySegmentKey(segment) === selectedKey) ?? null
    : null;

  useEffect(() => {
    setSelectedKey(null);
  }, [label, segments, hidden]);

  const activeTotal = selected ? selected.amount : total;
  const formatted = format.amount(activeTotal);
  const sep = locale === "en" ? "." : ",";
  const sepIndex = formatted.lastIndexOf(sep);
  const whole = sepIndex >= 0 ? formatted.slice(0, sepIndex) : formatted;
  const fraction = sepIndex >= 0 ? formatted.slice(sepIndex + 1) : "";
  const ring = <div className="donut-empty-ring" aria-hidden="true" />;
  const totalFormatted = format.amount(total);
  const familiesLabel = t(segments.length === 1 ? "stats.mainFamilyOne" : "stats.mainFamilyMany");

  return (
    <figure className="category-donut" data-chart-engine={statisticsChartEngine} data-interactive={interactive}>
      {interactive ? (
        <Suspense fallback={ring}>
          <CategoryChartEngine
            segments={segments}
            total={total}
            label={label}
            format={format}
            selectedKey={selected ? categorySegmentKey(selected) : null}
            onSelectSegment={setSelectedKey}
            title={t("stats.labelByCategory", {label})}
          />
        </Suspense>
      ) : ring}
      {selected ? (
        <a
          className="donut-copy donut-copy--selected"
          href={selected.movements_url}
          aria-label={t("stats.donutSelectedAria", {name: selected.family_name, amount: formatted, pct: formatPercent(selected.percentage)})}
        >
          <span className="donut-copy-name">{selected.family_name}</span>
          <strong data-digits={amountSize(whole)}>
            {whole}{fraction ? <small>{sep}{fraction}</small> : null}
          </strong>
          <span className="donut-copy-share">
            <i aria-hidden="true" style={{background: selected.color}} />
            {formatPercent(selected.percentage)}
          </span>
          <span className="donut-copy-cta" aria-hidden="true">
            {t("common.view")} <ChevronRight />
          </span>
        </a>
      ) : (
        <div className="donut-copy" aria-hidden="true">
          {hidden ? <EyeOff aria-hidden="true" /> : null}
          <span>{label}</span>
          {hidden ? <strong><MoneyAmount animated={false} value={total} /></strong> : (
            <strong data-digits={amountSize(whole)}>
              {whole}{fraction ? <small>{sep}{fraction}</small> : null}
            </strong>
          )}
        </div>
      )}
      <figcaption className="sr-only">
        {t("stats.donutCaption", {label, total: totalFormatted, count: segments.length, families: familiesLabel})}
      </figcaption>
    </figure>
  );
}
