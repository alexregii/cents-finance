import {Activity, useLayoutEffect, useRef, useState} from "react";
import {ChartNoAxesCombined, Table2} from "lucide-react";
import {useDesktop} from "../../../shared/hooks/useDesktop";
import {useI18n} from "../../../shared/i18n/catalog";
import {TextButton} from "../../../ui/controls/Button";
import {ActionSheet} from "../../../ui/layout/ActionSheet";
import type {StatisticsCategoryColorMap} from "../statisticsFormatting";
import type {StatisticsPayload} from "../types";
import {StatisticsAdvancedAnalysis} from "./StatisticsAnalysis";
import {CategoryFamilyTable} from "./StatisticsTables";

type Report = "breakdown" | "analysis";
type Mark = {offset: number; anchor?: {element: HTMLElement; top: number}};

export function PeriodReports({data, categoryColors, wide, income}: {
  income: boolean;
  data: StatisticsPayload; categoryColors: StatisticsCategoryColorMap; wide: boolean;
}) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const {categories, analysis, comparison, scope} = data;
  const period = t("stats.ofPeriod");
  const labels = {breakdown: t("stats.expenseBreakdown"), analysis: t("stats.expenseAnalysis")};
  const [active, setActive] = useState<Report | null>(null);
  const [visitedBoth, setVisitedBoth] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const marks = useRef<Partial<Record<Report, Mark>>>({});
  const lastFocus = useRef<HTMLElement | null>(null);
  const switching = useRef(false);
  const returnTo = useRef<Report | null>(null);

  function close() {
    // Switching reports changes the destination, even if the sheet is now modal.
    if (desktop || visitedBoth) returnTo.current = active;
    setActive(null);
    setVisitedBoth(false);
    marks.current = {};
    lastFocus.current = null;
  }

  function show(next: Report) {
    if (active === next) return;
    const sheet = group.current?.querySelector("dialog");
    if (active && sheet) {
      // Prefer a visible control to a page offset when the table reflows.
      const element = lastFocus.current;
      const top = element?.getBoundingClientRect().top;
      const edge = sheet.querySelector(".ui-sheet__heading")!.getBoundingClientRect().bottom;
      marks.current[active] = {
        offset: sheet.getBoundingClientRect().top,
        anchor: element && top !== undefined && top >= edge && top < window.innerHeight ? {element, top} : undefined,
      };
      lastFocus.current = null;
      switching.current = true;
      setVisitedBoth(true);
    }
    setActive(next);
  }

  useLayoutEffect(() => {
    if (!active && returnTo.current) {
      const button = group.current?.querySelector<HTMLButtonElement>(`[data-report="${returnTo.current}"]`);
      returnTo.current = null;
      button?.focus({preventScroll: true});
      button?.scrollIntoView?.({block: "nearest"});
    }
    if (!switching.current || !active) return;
    switching.current = false;
    const sheet = group.current?.querySelector("dialog");
    if (!sheet) return;
    const mark = marks.current[active];
    // A sticky family selector stays put even as the months underneath scroll.
    if (mark) window.scrollBy({top: sheet.getBoundingClientRect().top - mark.offset, behavior: "instant"});
    else sheet.scrollIntoView({block: "start", behavior: "instant"});
    const anchor = mark?.anchor;
    if (anchor?.element.getClientRects().length) {
      anchor.element.focus({preventScroll: true});
      window.scrollBy({top: anchor.element.getBoundingClientRect().top - anchor.top, behavior: "instant"});
      anchor.element.scrollIntoView({block: "nearest", behavior: "instant"});
    } else {
      const button = sheet.querySelector<HTMLButtonElement>('.stats-report-switch [aria-pressed="true"]');
      button?.focus({preventScroll: true});
    }
  }, [active]);

  const trigger = (report: Report) => ({
    className: "stats-report-action",
    "data-report": report,
    "aria-haspopup": "dialog" as const,
    "aria-expanded": desktop ? active === report : undefined,
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
      event.currentTarget.focus({preventScroll: true});
      if (active === report) close(); else show(report);
    },
  });
  const heading = desktop && active && <div className="stats-report-bar">
    {analysis && categories.length > 0 ?
      <div className="stats-report-switch" role="group" aria-label={t("stats.changeReport")}>
        {(["breakdown", "analysis"] as const).map(report =>
          <TextButton key={report} aria-pressed={active === report} onClick={() => show(report)}>{labels[report]}</TextButton>)}
      </div> : <strong aria-hidden="true">{labels[active]}</strong>}
    <span>{scope.label} · {t(scope.basis === "analytics" ? "stats.analyticalCategories" : "stats.allCategories")}</span>
  </div>;

  return <div ref={group} className="stats-period-reports" role="group" aria-label={t(wide ? "stats.expenseReports" : "stats.periodReports")}
    onFocusCapture={event => {
      if (event.target.closest(".ui-sheet__body")) lastFocus.current = event.target;
    }}>
    {wide && <h3 aria-live={desktop ? "polite" : undefined}>{t(desktop && income ? "stats.expensesOnly" : "stats.expenseReports")}</h3>}
    {categories.length > 0 && <TextButton {...trigger("breakdown")}>
      <Table2 aria-hidden="true" />
      <span>{wide ? labels.breakdown : t("stats.exactAmounts")}</span>
      <small>{t(categories.length === 1 ? "stats.familyCountOne" : "stats.familyCountMany", {count: categories.length, period})}</small>
    </TextButton>}
    {analysis && <TextButton {...trigger("analysis")}>
      <ChartNoAxesCombined aria-hidden="true" />
      <span>{wide ? labels.analysis : t("stats.analysis.title")}</span>
      <small>{t("stats.analysis.subtitle")}</small>
    </TextButton>}
    {active && <ActionSheet inline={desktop} heading={heading} onClose={close}
      title={desktop ? labels[active] : active === "analysis" ? t("stats.analysis.title") : t("stats.expensesTitle", {period})}
      className={active === "analysis" ? "stats-report-sheet stats-advanced-analysis" : "stats-report-sheet"}>
      {(active === "breakdown" || (desktop && visitedBoth)) && <Activity mode={active === "breakdown" ? "visible" : "hidden"}>
        <CategoryFamilyTable rows={categories} scopeLabel={desktop ? scope.label : undefined} title={t("stats.distributionTitle", {period})} categoryColors={categoryColors} />
      </Activity>}
      {analysis && (active === "analysis" || (desktop && visitedBoth)) && <Activity mode={active === "analysis" ? "visible" : "hidden"}>
        <StatisticsAdvancedAnalysis analysis={analysis} comparison={comparison} categoryColors={categoryColors} />
      </Activity>}
    </ActionSheet>}
  </div>;
}
