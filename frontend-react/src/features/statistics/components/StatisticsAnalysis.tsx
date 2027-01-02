import {useDesktop} from "../../../shared/hooks/useDesktop";
import {ArrowDownRight, ArrowUpRight, ChartNoAxesCombined, List, Repeat2, Store, Table2} from "lucide-react";
import {memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties} from "react";
import {formatMonth} from "../../../format";
import {useAmountsPrivate, useChartFormat} from "../charts/chartPresentation";
import {Panel, SectionHeader} from "../../../shared/components/ui";
import {categoryChartColor, categoryChartColors, formatPercent, type StatisticsCategoryColorMap} from "../statisticsFormatting";
import type {StatisticsAnalysis, StatisticsComparison} from "../types";
import {Select} from "../../../ui/controls/FormField";
import {ButtonLink, TextButton} from "../../../ui/controls/Button";
import {SegmentedControl, SegmentedItem} from "../../../ui/controls/SegmentedControl";
import {ActionSheet} from "../../../ui/layout/ActionSheet";
import {StatisticsList} from "./StatisticsList";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {useI18n} from "../../../shared/i18n/catalog";

const analysisSectionKeys = ["evolution", "changes", "patterns"] as const;
type AnalysisSectionKey = typeof analysisSectionKeys[number];

const matrixFamilyKey = (family: Pick<StatisticsAnalysis["category_matrix"]["rows"][number], "family_id" | "family_name">) => `${family.family_id ?? "uncategorized"}-${family.family_name}`;
const matrixIntensity = (amount: number, maximum: number) => maximum > 0 ? Math.sqrt(amount / maximum) : 0;
const matrixLink = (amount: string, url: string, label: string) => (
  <a href={url} aria-label={label}>{amount}</a>
);

function StatisticsCategoryVariationPanel({comparison, categoryColors}: {comparison: StatisticsComparison; categoryColors: StatisticsCategoryColorMap}) {
  const {t} = useI18n();
  const privateAmounts = useAmountsPrivate();
  if (!comparison.is_comparable) {
    return <Panel className="stats-analysis-panel"><SectionHeader title={t("stats.analysis.whatChanged")} detail={t("stats.analysis.comparedWith", {label: comparison.scope.label})} /><p className="empty-state empty-state--plain">{t("stats.analysis.notComparable")}</p></Panel>;
  }
  const rows = comparison.category_variations ?? [];
  return (
    <Panel className="stats-analysis-panel">
      <SectionHeader title={t("stats.analysis.whatChanged")} detail={comparison.scope.label} />
      {rows.length ? <StatisticsList className="stats-variation-list" items={rows} pageSize={6}>
        {(item) => {
          const increased = item.change > 0;
          const categoryColor = categoryChartColor(item, categoryColors);
          return (
            <li
              key={`${item.family_id ?? "uncategorized"}-${item.family_name}`}
              className={privateAmounts ? undefined : increased ? "is-increase" : "is-decrease"}
            >
              <div className="stats-variation-category">
                <i style={{background: categoryColor}} aria-hidden="true" />
                <div>
                  <strong>{item.family_name}</strong>
                  <small><MoneyAmount animated={false} tone="inherit" value={item.current_net_expense} label={item.family_name} /> {t("stats.analysis.now")} · <MoneyAmount animated={false} tone="inherit" value={item.previous_net_expense} label={item.family_name} /> {t("stats.analysis.before")}</small>
                </div>
              </div>
              <div className={`stats-variation-change${privateAmounts ? "" : increased ? " expense" : " income"}`}>
                <span className="stats-variation-amount">
                  {!privateAmounts && (increased ? <><ArrowUpRight aria-hidden="true" />+</> : <ArrowDownRight aria-hidden="true" />)}
                  <MoneyAmount animated={false} tone="inherit" value={item.change} label={item.family_name} />
                </span>
                {privateAmounts ? null : <small>{item.percentage === null ? t("stats.analysis.noPctBase") : formatPercent(item.percentage)}</small>}
              </div>
              <span className="stats-driver-actions stats-variation-actions"><a href={item.current_movements_url} aria-label={t("stats.analysis.viewCurrentTx", {name: item.family_name})}>{t("stats.analysis.currentPeriod")}</a><a href={item.previous_movements_url} aria-label={t("stats.analysis.viewPrevTx", {name: item.family_name})}>{t("stats.analysis.prevPeriod")}</a></span>
            </li>
          );
        }}
      </StatisticsList> : <p className="empty-state empty-state--plain">{t("stats.analysis.noVariations")}</p>}
    </Panel>
  );
}

function ObservedExpenseList({items, kind}: {items: StatisticsAnalysis["merchants"]; kind: "recurring" | "merchant"}) {
  const {t, intlLocale} = useI18n();
  const countFormatter = new Intl.NumberFormat(intlLocale);
  const privateAmounts = useAmountsPrivate();
  return (
    <StatisticsList className="stats-observed-list" items={items} pageSize={3}>
      {(item) => (
        <li key={item.description}>
          <div>
            <strong>{item.description}</strong>
            <small>{kind === "recurring"
              ? <>{t(item.active_months === 1 ? "stats.monthCountOne" : "stats.monthCountMany", {count: item.active_months})}{!privateAmounts && <> · {t("stats.analysis.typicalMonthly")} <MoneyAmount animated={false} tone="inherit" value={item.typical_monthly_expense} label={t("stats.analysis.typicalMonthly")} /></>}</>
              : <>{t(item.transaction_count === 1 ? "accounts.movementOne" : "accounts.movementMany", {count: countFormatter.format(item.transaction_count)})}{privateAmounts ? null : ` · ${t("stats.analysis.ofSpending", {pct: formatPercent(item.percentage)})}`}</>}</small>
          </div>
          <div>
            <b><MoneyAmount animated={false} tone="inherit" value={item.net_expense} label={item.description} /></b>
            <a href={item.movements_url} aria-label={t("stats.viewTxOf", {name: item.description})}>{t("stats.movements")}</a>
          </div>
        </li>
      )}
    </StatisticsList>
  );
}

function StatisticsObservedPatternsPanel({analysis}: {analysis: StatisticsAnalysis}) {
  const {t} = useI18n();
  return (
    <Panel className="stats-analysis-panel stats-patterns-panel">
      <SectionHeader title={t("stats.analysis.observedPatterns")} />
      {analysis.recurring.length || analysis.merchants.length ? <div className="stats-pattern-grid">
        {analysis.recurring.length > 0 && <section aria-labelledby="statistics-recurring-title">
          <h3 id="statistics-recurring-title"><Repeat2 aria-hidden="true" />{t("stats.analysis.repeatedExpenses")}</h3>
          <ObservedExpenseList items={analysis.recurring} kind="recurring" />
        </section>}
        {analysis.merchants.length > 0 && <section aria-labelledby="statistics-merchant-title">
          <h3 id="statistics-merchant-title"><Store aria-hidden="true" />{t("stats.analysis.topMerchants")}</h3>
          <ObservedExpenseList items={analysis.merchants} kind="merchant" />
        </section>}
      </div> : <p className="empty-state empty-state--plain">{t("stats.analysis.notEnoughHistory")}</p>}
      <ButtonLink variant="secondary" href="/?tab=planning#planning-candidates-heading">{t("dashboard.reviewSubsInPlan")}</ButtonLink>
    </Panel>
  );
}

function StatisticsCategoryMatrixPanel({analysis, categoryColors}: {analysis: StatisticsAnalysis; categoryColors: StatisticsCategoryColorMap}) {
  const {t} = useI18n();
  const privateAmounts = useAmountsPrivate();
  const {months, rows} = analysis.category_matrix;
  const [single, setSingle] = useState(false);
  const [family, setFamily] = useState("");
  const toggle = useRef<HTMLButtonElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const colors = useMemo(() => categoryChartColors(rows, categoryColors), [rows, categoryColors]);
  const populated = rows.length > 0 && months.length > 0;
  // The compact layout hides the switch. Regrouping months can also replace a
  // focused cell in the same resize. In both cases follow the movement URL.
  const restoreFocus = useCallback(() => {
    const button = toggle.current;
    const panel = button?.closest("section");
    const previous = lastFocus.current;
    if (!button || !panel || !previous || previous.getClientRects().length) return;
    if (document.activeElement !== previous && document.activeElement !== document.body) return;
    const link = previous instanceof HTMLAnchorElement && Array.from(panel.querySelectorAll("a"))
      .find(item => item.href === previous.href && item.getClientRects().length);
    const target = link || (button.offsetWidth ? button : panel.querySelector("select"));
    target?.focus({preventScroll: true});
    target?.scrollIntoView({block: "nearest"});
  }, []);
  useEffect(() => {
    const button = toggle.current;
    if (!button || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(restoreFocus);
    observer.observe(button);
    return () => observer.disconnect();
  }, [populated, restoreFocus]);
  const title = t("stats.analysis.catsAcrossMonths");
  if (!populated) return <Panel className="stats-analysis-panel">
    <SectionHeader title={title} />
    <p className="empty-state empty-state--plain stats-matrix-empty">{t("stats.analysis.noCategorized")}</p>
  </Panel>;
  const maximum = privateAmounts ? 0 : rows.reduce((max, row) => Math.max(max, ...row.values.map((value) => value.net_expense)), 0);
  const SwitchIcon = single ? Table2 : List;
  return <Panel className="stats-analysis-panel" data-single-family={single || undefined} onFocusCapture={event => {
    lastFocus.current = event.target;
    const row = event.target.closest("tr");
    if (row && rows[row.sectionRowIndex]) setFamily(matrixFamilyKey(rows[row.sectionRowIndex]));
  }}>
    <SectionHeader title={title} detail={t("stats.analysis.catsAcrossMonthsDetail")} action={<div className="stats-matrix-actions">
      {!privateAmounts && <div className="stats-matrix-legend"><span>{t("stats.analysis.lowIntensity")}</span><span aria-hidden="true"><i /><i /><i /></span><span>{t("stats.analysis.highExpense")}</span></div>}
      <TextButton ref={toggle} className="stats-matrix-switch" onClick={event => {
        event.currentTarget.focus({preventScroll: true});
        setSingle(value => !value);
      }}>
        <SwitchIcon aria-hidden="true" />
        {t(single ? "stats.analysis.showMatrix" : "stats.analysis.showFamily")}
      </TextButton>
    </div>} />
    <MatrixFamilyExplorer rows={rows} months={months} maximum={maximum} colors={colors} selectedFamily={family} setSelectedFamily={setFamily} />
    <div className="stats-matrix-desktop"><StatisticsCategoryMatrixTable rows={rows} months={months} maximum={maximum} colors={colors} restoreFocus={restoreFocus} /></div>
  </Panel>;
}

function MatrixFamilyExplorer({rows, months, maximum, colors, selectedFamily, setSelectedFamily}: StatisticsAnalysis["category_matrix"] & {
  maximum: number; colors: string[]; selectedFamily: string; setSelectedFamily: (family: string) => void;
}) {
  const {t} = useI18n();
  const {amount: euro} = useChartFormat();
  const row = rows.find((item) => matrixFamilyKey(item) === selectedFamily) ?? rows[0];
  if (!row) return null;
  return (
    <div className="stats-matrix-mobile-explorer">
      <div className="stats-matrix-selection">
        <label htmlFor="statistics-matrix-family">{t("stats.analysis.familyToExplore")}</label>
        <Select id="statistics-matrix-family" value={matrixFamilyKey(row)} onChange={(event) => setSelectedFamily(event.target.value)}>{rows.map((item) => <option key={matrixFamilyKey(item)} value={matrixFamilyKey(item)}>{item.family_name}</option>)}</Select>
        <p className="stats-matrix-family-total" style={{"--stats-category-color": colors[rows.indexOf(row)]} as CSSProperties}><span>{row.family_name}</span><small>{t("stats.analysis.periodTotal")}</small><b><MoneyAmount animated={false} tone="inherit" value={row.net_expense} label={row.family_name} /></b></p>
      </div>
      <ul>{row.values.map((value) => {
        const month = months.find((item) => item.month === value.month);
        const unknown = month?.activity_status === "unknown";
        const monthLabel = formatMonth(value.month);
        return <li key={value.month} data-empty={!unknown && value.net_expense === 0 ? "true" : undefined} data-unknown={unknown ? "true" : undefined} style={{"--matrix-intensity": matrixIntensity(value.net_expense, maximum)} as CSSProperties}><span>{monthLabel}{month?.is_partial ? t("stats.partialSuffix") : ""}{unknown ? ` · ${t("stats.noCoverage").toLowerCase()}` : ""}</span>{unknown ? <b title={t("stats.analysis.unknownMonthTitle")}><span className="sr-only">{t("stats.analysis.unknownMonthSr", {month: monthLabel})}</span><span aria-hidden="true">?</span></b> : value.net_expense > 0 ? matrixLink(euro(value.net_expense), value.movements_url, t("stats.analysis.matrixLink", {amount: euro(value.net_expense), name: row.family_name, month: monthLabel})) : <b><span className="sr-only">{t("stats.analysis.noReportableSr", {month: monthLabel})}</span><span aria-hidden="true">—</span></b>}</li>;
      })}</ul>
    </div>
  );
}

function matrixColumns(region: HTMLElement, months: number) {
  const width = region.clientWidth - 2; // The two outside borders.
  // Let the browser include actual glyphs, swatches, padding and dividers. Measure
  // the displayed strings only, including the mask when amounts are private.
  region.dataset.measuring = "";
  const widest = (selector: string) => Math.ceil(Math.max(...Array.from(
    region.querySelectorAll(selector), (cell) => cell.getBoundingClientRect().width
  )));
  const family = widest("thead th:first-child");
  const month = widest("thead th:not(:first-child)");
  region.removeAttribute("data-measuring");
  if (months > 6 && months <= 12 && family <= width * .15 && month * months <= width * .85) return months;
  // Use smaller groups for wide figures, keeping enough room for the family total.
  if (month * 6 <= width * .78) return 6;
  return month * 3 <= width * .7 ? 3 : 2;
}

const StatisticsCategoryMatrixTable = memo(function StatisticsCategoryMatrixTable({rows, months, maximum, colors, restoreFocus}: StatisticsAnalysis["category_matrix"] & {
  maximum: number; colors: string[]; restoreFocus: () => void;
}) {
  const {t, intlLocale} = useI18n();
  const {amount: euro} = useChartFormat();
  const monthFormat = useMemo(() => new Intl.DateTimeFormat(intlLocale, {month: "short", year: "numeric"}), [intlLocale]);
  const matrixId = useId();
  const region = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(6);
  useLayoutEffect(restoreFocus, [columns, restoreFocus]);
  useEffect(() => {
    const node = region.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const fit = () => {
      if (!node.clientWidth) return;
      const next = matrixColumns(node, months.length);
      const active = document.activeElement;
      if (next !== columns) setColumns(next);
      else if (active instanceof HTMLAnchorElement && node.contains(active)) active.scrollIntoView({block: "nearest"});
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    const sheet = node.closest("dialog");
    if (sheet) observer.observe(sheet);
    document.fonts?.addEventListener("loadingdone", fit);
    return () => {
      observer.disconnect();
      document.fonts?.removeEventListener("loadingdone", fit);
    };
  }, [columns, months, rows, intlLocale, euro]);
  const groups = Array.from({length: Math.ceil(months.length / columns)}, (_, index) => months.slice(index * columns, (index + 1) * columns));
  return (
      <div ref={region} className="stats-matrix-scroll" role="region" aria-label={t("stats.analysis.matrixLabel")}
        onFocus={event => {
          if (event.target.matches("a:focus-visible")) event.target.scrollIntoView?.({block: "nearest"});
        }}
        data-annual={months.length > 6 && months.length <= 12 || undefined}
        data-layout={columns > 6 ? "continuous" : columns < 6 ? "short" : undefined}>
        {groups.map((group, groupIndex) => <table className="stats-category-matrix" key={group[0].month}>
          <caption className="sr-only">{groupIndex === 0 ? t("stats.analysis.matrixCaption") : t("stats.analysis.matrixCaptionRange", {from: formatMonth(group[0].month), to: formatMonth(group[group.length - 1].month)})}</caption>
          <thead><tr><th scope="col"><span>{t("stats.analysis.family")}</span><small>{t("stats.analysis.periodTotal")}</small></th>{group.map((month) => <th scope="col" id={`${matrixId}-${month.month}`} key={month.month} title={formatMonth(month.month)}><span aria-hidden="true">{monthFormat.format(new Date(`${month.month}T00:00:00`))}{month.is_partial && <small>{t("stats.partial")}</small>}</span><span className="sr-only">{formatMonth(month.month)}{month.is_partial ? t("stats.partialSuffix") : ""}</span></th>)}</tr></thead>
          <tbody>
            {rows.map((row, index) => <tr key={matrixFamilyKey(row)} style={{"--stats-category-color": colors[index]} as CSSProperties}>
              <th scope="row" id={`${matrixId}-${groupIndex}-${index}`}><span className="stats-matrix-family-label">{row.family_name}</span><small><MoneyAmount animated={false} tone="inherit" value={row.net_expense} label={row.family_name} /></small></th>
              {row.values.filter(value => group.some(month => month.month === value.month)).map((value) => {
                const month = group.find((item) => item.month === value.month);
                const unknown = month?.activity_status === "unknown";
                const monthLabel = formatMonth(value.month);
                return <td key={value.month} headers={`${matrixId}-${groupIndex}-${index} ${matrixId}-${value.month}`} data-empty={!unknown && value.net_expense === 0 ? "true" : undefined} data-unknown={unknown ? "true" : undefined} style={{"--matrix-intensity": matrixIntensity(value.net_expense, maximum)} as CSSProperties}>
                  {unknown ? <span title={t("stats.analysis.unknownMonthTitle")}><span className="sr-only">{t("stats.analysis.unknownMonthSr", {month: monthLabel})}</span><span aria-hidden="true">?</span></span> : value.net_expense > 0 ? matrixLink(euro(value.net_expense), value.movements_url, t("stats.analysis.matrixLink", {amount: euro(value.net_expense), name: row.family_name, month: monthLabel})) : <span><span className="sr-only">{t("stats.analysis.noReportableSr", {month: monthLabel})}</span><span aria-hidden="true">—</span></span>}
                </td>;
              })}
            </tr>)}
          </tbody>
        </table>)}
      </div>
  );
});

export const StatisticsAdvancedAnalysis = memo(function StatisticsAdvancedAnalysis({analysis, comparison, categoryColors, showScope}: {
  analysis: StatisticsAnalysis; comparison: StatisticsComparison; categoryColors: StatisticsCategoryColorMap; showScope?: boolean;
}) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const [section, setSection] = useState<AnalysisSectionKey | null>(null);
  return (
    <>
      <TextButton className="stats-report-action" aria-haspopup="dialog" aria-expanded={desktop ? Boolean(section) : undefined} onClick={(event) => {
        event.currentTarget.focus({preventScroll: true});
        setSection(section ? null : "evolution");
      }}>
        <ChartNoAxesCombined aria-hidden="true" />
        <span>{t(showScope ? "stats.expenseAnalysis" : "stats.analysis.title")}</span>
        <small>{t("stats.analysis.subtitle")}</small>
      </TextButton>
      {section && <ActionSheet inline={desktop} title={t("stats.analysis.title")} className="stats-report-sheet stats-advanced-analysis" onClose={() => setSection(null)}>
        <SegmentedControl className="stats-report-options" aria-label={t("stats.analysis.type")}>
          {analysisSectionKeys.map((key) =>
            <SegmentedItem key={key} selected={section === key} onClick={() => setSection(key)}>{t(`stats.analysis.${key}`)}</SegmentedItem>
          )}
        </SegmentedControl>
        <div className="stats-advanced-analysis-content">
          {section === "changes" && <StatisticsCategoryVariationPanel comparison={comparison} categoryColors={categoryColors} />}
          {section === "patterns" && <StatisticsObservedPatternsPanel analysis={analysis} />}
          {section === "evolution" && <StatisticsCategoryMatrixPanel analysis={analysis} categoryColors={categoryColors} />}
        </div>
      </ActionSheet>}
    </>
  );
});
