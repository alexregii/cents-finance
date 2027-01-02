import {useDesktop} from "../../../shared/hooks/useDesktop";
import {CalendarDays, ChevronRight, Table2} from "lucide-react";
import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {formatMonth} from "../../../format";
import {categoryChartColor, formatPercent, type StatisticsCategoryColorMap} from "../statisticsFormatting";
import type {
  StatisticsCategoryFamily,
  StatisticsMonthlyPoint,
} from "../types";
import {useAmountsPrivate, useChartFormat} from "../charts/chartPresentation";
import {categorySegmentKey, type CategorySegment} from "../charts/chartTypes";
import {Button, ButtonLink, TextButton} from "../../../ui/controls/Button";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {Select} from "../../../ui/controls/FormField";
import {SegmentedControl, SegmentedItem} from "../../../ui/controls/SegmentedControl";
import {ActionSheet} from "../../../ui/layout/ActionSheet";
import {StatisticsList} from "./StatisticsList";
import {useI18n} from "../../../shared/i18n/catalog";

interface MonthlySeriesProps {
  rows: StatisticsMonthlyPoint[];
  selectedMonth: string;
  onSelectMonth: (month: string) => void;
}

export function MonthlySeriesControls(props: MonthlySeriesProps) {
  const {t} = useI18n();
  const {rows, selectedMonth, onSelectMonth} = props;
  const desktop = useDesktop();
  const [open, setOpen] = useState(false);
  const requestedDetail = useRef("");
  useLayoutEffect(() => {
    if (!requestedDetail.current || selectedMonth !== requestedDetail.current) return;
    requestedDetail.current = "";
    const panel = document.getElementById("statistics-month-detail");
    panel?.focus({preventScroll: true});
    // Let the month loader reserve its space before measuring the scroll target.
    window.requestAnimationFrame(() => {
      if (panel && document.activeElement === panel) panel.scrollIntoView?.({block: "start"});
    });
  }, [open, selectedMonth]);
  const selected = rows.find((row) => row.month === selectedMonth);
  const monthLabel = desktop && selected ? formatMonth(selected.month) : undefined;
  const reversedRows = useMemo(() => [...rows].reverse(), [rows]);
  const count = t(rows.length === 1 ? "stats.monthCountOne" : "stats.monthCountMany", {count: rows.length});

  return (
    <div className="stats-month-controls">
      <div className="stats-month-navigation">
        <div className="sr-status" role="status" aria-live="polite">{selected ? t("stats.monthSelected", {month: formatMonth(selected.month)}) : ""}</div>
        <div className="stats-month-picker-row">
          <label className="stats-month-picker">
            <span><CalendarDays aria-hidden="true" /></span>
            <span className="stats-month-select">
              <Select aria-label={t("stats.monthToInspect")} value={selectedMonth} onChange={(event) => onSelectMonth(event.target.value)}>
                <option value="">{t("stats.chooseMonth")}</option>
                {reversedRows.map((row) => (
                  <option
                    key={row.month}
                    value={row.month}
                    aria-label={row.activity_status === "unknown" ? `${formatMonth(row.month)} · ${t("stats.unknownCoverage")}` : undefined}
                    title={row.activity_status === "unknown" ? t("stats.unknownCoverageMonth") : undefined}
                  >
                    {formatMonth(row.month)}{row.activity_status === "unknown" ? " · ?" : row.is_partial || !row.is_complete ? t("stats.partialSuffix") : ""}
                  </option>
                ))}
              </Select>
            </span>
          </label>
        </div>
      </div>
      <TextButton
        className="stats-month-table-trigger"
        aria-label={`${t("stats.fullMonthlyTable")}, ${count}`}
        aria-haspopup="dialog"
        onClick={(event) => {
          event.currentTarget.focus({preventScroll: true});
          setOpen(true);
        }}
      >
        <Table2 aria-hidden="true" />
        <span className="stats-month-table-label-full" aria-hidden="true">{t("stats.fullMonthlyTable")}</span>
        <span className="stats-month-table-label-compact" aria-hidden="true">{t("stats.tableShort")}</span>
        <small aria-hidden="true">{count}</small>
      </TextButton>
      {open && <ActionSheet title={monthLabel ? t("stats.monthlyTrend") + " · " + monthLabel : t("stats.monthlyTrend")}
        closeLabel={monthLabel ? t("common.close") + " · " + monthLabel : undefined} className="stats-report-sheet" onClose={() => setOpen(false)}>
        <MonthlySeriesTable {...props} onSelectMonth={(month) => {
          requestedDetail.current = month;
          setOpen(false);
          onSelectMonth(month);
        }} />
      </ActionSheet>}
    </div>
  );
}

function MonthlySeriesTable({rows, selectedMonth, onSelectMonth}: MonthlySeriesProps) {
  const {t} = useI18n();
  const {amount: euro} = useChartFormat();
  const privateAmounts = useAmountsPrivate();
  return (
    <div className="chart-summary-table responsive-summary-table monthly-series-table">
      <table>
        <caption className="sr-only">{t("stats.monthlyTrendCaption")}</caption>
        <thead>
          <tr>
            <th>{t("stats.col.month")}</th>
            <th>{t("stats.col.income")}</th>
            <th>{t("stats.col.netExpense")}</th>
            <th>{t("stats.col.refunds")}</th>
            <th>{t("stats.col.result")}</th>
            <th>{t("stats.col.expenseDelta")}</th>
            <th>{t("stats.col.resultDelta")}</th>
            <th>{t("stats.col.status")}</th>
            <th><span className="sr-only">{t("common.actions")}</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const selected = row.month === selectedMonth;
            const unknown = row.activity_status === "unknown";
            const change = (value: number | null | undefined) => unknown || value == null ? "—" : `${!privateAmounts && value > 0 ? "+" : ""}${euro(value)}`;
            const amount = (value: number) => unknown ? <span title={t("stats.coverageNotVerifiedTitle")}><span aria-hidden="true">—</span><span className="sr-only">{t("stats.unknownCoverageSr")}</span></span> : euro(value);
            return (
              <tr className={selected ? "selected" : ""} key={row.month}>
                <th data-label={t("stats.col.month")} scope="row">{formatMonth(row.month)}</th>
                <td data-label={t("stats.col.income")} className="positive">{amount(row.income)}</td>
                <td data-label={t("stats.col.netExpense")}>{amount(row.net_expense)}</td>
                <td data-label={t("stats.col.refunds")}>{amount(row.refunds_applied)}</td>
                <td data-label={t("stats.col.result")} className={unknown || privateAmounts ? "" : row.analytical_result >= 0 ? "positive" : "negative"}>{amount(row.analytical_result)}</td>
                <td data-label={t("stats.col.expenseDeltaLong")} className={unknown || privateAmounts || row.expense_change == null ? "" : row.expense_change > 0 ? "negative" : "positive"}>{change(row.expense_change)}</td>
                <td data-label={t("stats.col.resultDeltaLong")} className={unknown || privateAmounts || row.result_change == null ? "" : row.result_change >= 0 ? "positive" : "negative"}>{change(row.result_change)}</td>
                <td data-label={t("stats.col.status")}>{unknown ? <span className="status-chip">{t("stats.coverageNotVerified")}</span> : row.is_partial || !row.is_complete ? <span className="status-chip">{t("stats.partial")}</span> : t("stats.complete")}</td>
                <td data-label={t("common.actions")}>
                  <div className="stats-table-actions">
                    <Button variant="secondary" aria-current={selected || undefined} aria-controls={selected ? "statistics-month-detail" : undefined}
                      aria-label={t("stats.viewDetailOf", {month: formatMonth(row.month)})} onClick={(event) => {
                        // WebKit can leave the previous detail focused on a pointer click.
                        event.currentTarget.focus({preventScroll: true});
                        onSelectMonth(row.month);
                      }}>
                      {t("stats.viewDetail")}
                    </Button>
                    <ButtonLink variant="secondary" href={row.movements_url} aria-label={t("stats.viewTxOfMonth", {month: formatMonth(row.month)})}>{t("stats.movements")}</ButtonLink>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function expenseSegments(items: StatisticsCategoryFamily[], categoryColors: StatisticsCategoryColorMap) {
  return items.filter((item) => item.net_expense > 0)
    .map((item) => ({...item, amount: item.net_expense, color: categoryChartColor(item, categoryColors)}));
}

export function CategoryBreakdown({items, categoryColors, month}: {
  month?: string;
  items: StatisticsCategoryFamily[];
  categoryColors: StatisticsCategoryColorMap;
}) {
  const {t} = useI18n();
  const [open, setOpen] = useState(false);
  const origin = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    // After Back the native modal was reopened without its original invoker.
    if (open || !origin.current) return;
    if (month) origin.current.focus({preventScroll: true});
    origin.current = null;
  }, [open, month]);
  const period = t("stats.ofMonth");
  const rows = useMemo(() => expenseSegments(items, categoryColors), [items, categoryColors]);
  return <>
    {rows.length ? <CategoryQuickLinks rows={rows} monthly label={t("stats.col.netExpense")} /> : <p className="stats-empty-breakdown">{t("stats.noCategorizedExpense")}</p>}
    <TextButton className="stats-report-action" aria-haspopup="dialog" onClick={event => {
      if (month) origin.current = event.currentTarget;
      event.currentTarget.focus({preventScroll: true});
      setOpen(true);
    }}>
      <Table2 aria-hidden="true" />
      <span>{t("stats.exactAmounts")}</span>
      <small>{t(items.length === 1 ? "stats.familyCountOne" : "stats.familyCountMany", {count: items.length, period})}</small>
    </TextButton>
    {open && <ActionSheet title={month ? t("dashboard.expenses") + " · " + month : t("stats.expensesTitle", {period})}
      closeLabel={month ? t("common.close") + " · " + month : undefined} className="stats-report-sheet" onClose={() => setOpen(false)}>
      <CategoryFamilyTable monthly scopeLabel={month} rows={items} title={t("stats.distributionTitle", {period})} categoryColors={categoryColors} />
    </ActionSheet>}
  </>;
}

export function CategoryQuickLinks({rows, label, monthly = false, barTotal, selectedKey, focusedKey}: {
  rows: CategorySegment[]; label: string; monthly?: boolean; barTotal?: number;
  selectedKey?: string | null; focusedKey?: string | null;
}) {
  const {t} = useI18n();
  const hidden = useAmountsPrivate();
  const desktop = useDesktop();
  const indexFor = (key?: string | null) => !hidden && key ? rows.findIndex(row => categorySegmentKey(row) === key) : -1;
  const selected = indexFor(selectedKey);
  const focused = indexFor(focusedKey);
  const title = t(monthly ? "stats.openTxMonthFamily" : "stats.openTxPeriodFamily");
  return (
    <nav className="stats-category-rank stats-category-quick-links" aria-label={title}>
      <StatisticsList items={rows} pageSize={monthly ? 4 : 9} minVisible={Math.max(selected, focused) + 1}
        data-wide={!hidden && rows.some(({amount}) => amount >= 1_000_000) || undefined}
        moreLabel={(count) => t(count === 1 ? "stats.viewMoreCatsOne" : "stats.viewMoreCatsMany", {count})}>
        {(item, index) => (
          <li key={`${item.family_id ?? "uncategorized"}-${item.family_name}`}>
            <a href={item.movements_url} data-history-focus={desktop ? `stats-${monthly ? "month" : "period"}-${item.family_id}` : undefined}
              aria-current={index === selected || undefined} data-chart-focus={index === focused || undefined}>
              {barTotal !== undefined && barTotal > 0 && !hidden ? <i className="stats-share" aria-hidden="true">
                <span style={{width: Math.min(100, item.amount / barTotal * 100) + "%"}} />
              </i> : <i style={{background: item.color}} aria-hidden="true" />}
              <strong>{item.family_name}</strong>
              <small>{hidden ? null : formatPercent(item.percentage)}</small>
              <b><MoneyAmount animated={false} tone="inherit" value={item.amount} label={`${label} · ${item.family_name}`} /></b>
              <ChevronRight aria-hidden="true" />
            </a>
          </li>
        )}
      </StatisticsList>
    </nav>
  );
}

export function CategoryFamilyTable({rows, title, categoryColors, scopeLabel, monthly = false}: {
  monthly?: boolean;
  rows: StatisticsCategoryFamily[]; title: string; categoryColors: StatisticsCategoryColorMap; scopeLabel?: string;
}) {
  const {t} = useI18n();
  const hidden = useAmountsPrivate();
  const {amount: euro} = useChartFormat();
  const historyPrefix = monthly ? "stats-month" : "stats-period";
  const withSubcategories = rows.filter((item) => item.subcategories.length);
  const [subcategories, setSubcategories] = useState(false);
  return (
    <>
      {withSubcategories.length > 0 && <SegmentedControl className="stats-report-options" aria-label={t("stats.expenseBreakdown")}>
        <SegmentedItem selected={!subcategories} onClick={() => setSubcategories(false)}>{t("stats.families")}</SegmentedItem>
        <SegmentedItem selected={subcategories} onClick={() => setSubcategories(true)}>{t("stats.subcategories")}</SegmentedItem>
      </SegmentedControl>}
      {!subcategories || !withSubcategories.length ? <div className="chart-summary-table responsive-summary-table category-summary-table">
        <table>
          <caption className="sr-only">{title}</caption>
          <thead>
            <tr>
              <th>{t("stats.mainFamily")}</th>
              <th>{t("stats.percentage")}</th>
              <th>{t("stats.col.refunds")}</th>
              <th>{t("stats.col.netExpense")}</th>
              <th><span className="sr-only">{t("stats.col.action")}</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((item) => (
              <tr key={`${item.family_id ?? "uncategorized"}-${item.family_name}`}>
                <th data-label={t("stats.mainFamily")} scope="row">
                  <span className="stats-summary-category-label">
                    <i style={{background: categoryChartColor(item, categoryColors)}} aria-hidden="true" />
                    {item.family_name}
                  </span>
                </th>
                <td data-label={t("stats.percentage")}>{hidden ? "••••" : formatPercent(item.percentage)}</td>
                <td data-label={t("stats.col.refunds")}><MoneyAmount animated={false} tone="inherit" value={item.refunds_applied} label={t("stats.col.refunds")} /></td>
                <td data-label={t("stats.col.netExpense")}><MoneyAmount animated={false} tone="inherit" value={item.net_expense} label={t("stats.col.netExpense")} /></td>
                <td data-label={t("stats.col.action")}>
                  <a className="stats-table-link" href={item.movements_url} data-history-focus={scopeLabel ? `${historyPrefix}-family-${item.family_id}` : undefined}>
                    {scopeLabel ? <>{t("nav.viewTransactions")}<span className="sr-only"> · {item.family_name} · {scopeLabel}</span></> : t("stats.viewAllMovements")}
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div> : (
        <div className="stats-subcategory-groups">
          {withSubcategories.map((family) => (
            <section key={`${family.family_id ?? "uncategorized"}-detail`}>
              <h3><i style={{background: categoryChartColor(family, categoryColors)}} aria-hidden="true" />{family.family_name}</h3>
              <ul>
                {family.subcategories.map((subcategory) => (
                  <li key={`${subcategory.category_id ?? "uncategorized"}-${subcategory.name}`}>
                    <a href={subcategory.movements_url} data-history-focus={scopeLabel ? `${historyPrefix}-sub-${family.family_id}-${subcategory.category_id}` : undefined}>{subcategory.name}</a>
                    <span>{hidden ? euro(subcategory.net_expense) : subcategory.refunds_applied > 0
                      ? t("stats.grossMinusRefund", {gross: euro(subcategory.gross_expense), refund: euro(subcategory.refunds_applied), net: euro(subcategory.net_expense)})
                      : `${euro(subcategory.net_expense)} · ${t("stats.ofFamily", {pct: formatPercent(subcategory.percentage_of_family)})}`}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
