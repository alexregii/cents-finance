import {useDesktop} from "../../../shared/hooks/useDesktop";
import {useEffectEvent, useLayoutEffect, useRef, useState, type FocusEvent, type FormEvent, type MouseEvent, type ReactNode} from "react";
import {useReducedMotion} from "motion/react";
import {CalendarRange, ListFilter, Loader2, SlidersHorizontal} from "lucide-react";
import {ledgerDate} from "../../../format";
import {SectionTools} from "../../../shared/components/SectionTools";
import {shortDayLabel, shortMonthLabel} from "../statisticsFormatting";
import {ActionSheet} from "../../../ui/layout/ActionSheet";
import {SegmentedControl, SegmentedItem} from "../../../ui/controls/SegmentedControl";
import {Button, TextButton} from "../../../ui/controls/Button";
import {FormField, Input} from "../../../ui/controls/FormField";
import type {StatisticsScope} from "../types";
import type {useStatisticsData} from "../hooks/useStatisticsData";
import {t, useI18n} from "../../../shared/i18n/catalog";

function compactPeriod({period, date_from: start, date_to: end}: StatisticsScope) {
  if (period !== "custom") return t("stats.monthsCount", {count: period});
  if (start === end) return shortDayLabel(end);
  if (start.slice(0, 7) === end.slice(0, 7)) return `${Number(start.slice(-2))}–${shortDayLabel(end)}`;
  return `${shortMonthLabel(start)} – ${shortMonthLabel(end)}`;
}

function revealFilter({target}: FocusEvent<HTMLElement>) {
  if (target.matches("[data-initial-focus], :focus-visible, [data-input-modality='keyboard'] *")) {
    target.scrollIntoView?.({block: "nearest", behavior: "instant"});
  }
}

export function StatisticsFilters({controls, scope, isActive, wide, reportPending, children}: {
  isActive: boolean;
  wide: boolean;
  controls: ReturnType<typeof useStatisticsData>["controls"];
  scope?: StatisticsScope;
  reportPending: boolean;
  children?: ReactNode;
}) {
  const {t: tr} = useI18n();
  const desktop = useDesktop();
  const trigger = useRef<HTMLButtonElement>(null);
  const scopeTitle = useRef<HTMLElement>(null);
  const previousScope = useRef(scope);
  useLayoutEffect(() => {
    const before = previousScope.current;
    previousScope.current = scope;
    // A late response can remove the report row the user returned to while waiting.
    if (!desktop || !isActive || !before || !scope || document.activeElement !== document.body) return;
    if (before.date_from !== scope.date_from || before.date_to !== scope.date_to || before.basis !== scope.basis) {
      scopeTitle.current?.focus();
    }
  }, [scope, desktop, isActive]);
  const submittedRange = useRef<HTMLFormElement | null>(null);
  const [openedFrom, setOpenedFrom] = useState<"header" | "toolbar" | null>(null);
  const open = openedFrom !== null;
  // The toolbar can move to the other side of the overview after the sheet closes.
  useLayoutEffect(() => {
    const button = trigger.current;
    if (open || !button || button !== document.activeElement) return;
    const bounds = button.getBoundingClientRect();
    const top = document.querySelector(".app-header")?.getBoundingClientRect().bottom ?? 0;
    const bottom = document.querySelector(".bottom-nav")?.getBoundingClientRect().top || window.innerHeight;
    if (bounds.top < top || bounds.bottom > bottom) {
      const toolbar = button.parentElement;
      const target = toolbar && toolbar.getBoundingClientRect().height <= bottom - top ? toolbar : button;
      target.scrollIntoView?.({block: "center", behavior: "instant"});
    }
  }, [open, wide]);
  const showInvalidRange = useEffectEvent(() => {
    if (open || !isActive || !controls.rangeError) return;
    // An invalid link has no opener for the sheet to return focus to.
    trigger.current?.focus({preventScroll: true});
    setOpenedFrom("toolbar");
  });
  useLayoutEffect(() => showInvalidRange(), [isActive, controls.rangeError]);
  const reduceMotion = useReducedMotion();
  const {basis, period, customEditorOpen, customApplyPending, draftRange, rangeError, setDraftRange} = controls;
  // A repeated submission can produce exactly the same error. Editing a date must keep focus.
  useLayoutEffect(() => {
    const form = submittedRange.current;
    if (!form) return;
    submittedRange.current = null;
    const error = form.querySelector<HTMLElement>("#statistics-range-error");
    error?.focus({preventScroll: true});
    error?.scrollIntoView?.({block: "start", behavior: "instant"});
  });
  const activeFilterCount = Number(period !== "12") + Number(basis !== "analytics");
  const filterLabel = tr(activeFilterCount === 1 ? "stats.activeFilterOne" : "stats.activeFilterMany", {count: activeFilterCount});
  const today = ledgerDate();
  const dates = [
    {field: "from", label: tr("stats.from"), min: undefined, max: draftRange.to || today},
    {field: "to", label: tr("stats.to"), min: draftRange.from || undefined, max: today},
  ] as const;
  const openFilters = (event: MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.focus({preventScroll: true});
    if (desktop && open) return closeFilters();
    setOpenedFrom(event.currentTarget === trigger.current ? "toolbar" : "header");
  };
  const closeFilters = () => {
    setOpenedFrom(null);
    if (openedFrom === "header") window.scrollTo({top: 0, behavior: "instant"});
  };
  const submitRange = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (customApplyPending) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (submitter instanceof HTMLButtonElement) submitter.focus({preventScroll: true});
    submittedRange.current = event.currentTarget;
    controls.applyCustomRange();
  };
  const feedback = reportPending ? <span className="sr-status" role="status" aria-live="polite" aria-atomic="true">{tr("stats.updatingReport")}</span> : children;

  return <>
    {scope && <SectionTools active={isActive}>
      <TextButton data-header-additive className="stats-period-shortcut" title={scope.label}
        aria-label={tr("stats.reportPeriodAria", {label: scope.label, basis: tr(basis === "analytics" ? "stats.analyticalCategories" : "stats.allCategories")})}
        aria-haspopup="dialog" aria-expanded={desktop ? open : undefined} onClick={openFilters}>
        <CalendarRange aria-hidden="true" /><span>{compactPeriod(scope)}</span>
      </TextButton>
    </SectionTools>}
    <div className="stats-scope-toolbar">
      <div className="stats-scope-meta" aria-live="polite">
        <strong ref={scopeTitle} tabIndex={desktop ? -1 : undefined}>{scope?.label || (period === "custom" ? tr("stats.customPeriod") : tr("stats.monthsCount", {count: period}))}</strong>
        <span>{tr(basis === "analytics" ? "stats.analyticalCategories" : "stats.allCategories")}</span>
        {!open && rangeError ? <span className="field-error" role="alert">{rangeError}</span>
          : activeFilterCount ? <span className="status-chip">{filterLabel}</span> : null}
        {scope?.is_partial ? <span className="status-chip">{tr("stats.includesPartial")}</span> : null}
      </div>
      <Button
        variant="secondary"
        ref={trigger}
        className="stats-edit-scope"
        aria-haspopup="dialog" aria-expanded={desktop ? open : undefined}
        aria-label={tr("stats.changeReport")}
        onClick={openFilters}
      >
        {reportPending ? <Loader2 aria-hidden="true" className={reduceMotion ? "" : "spin"} /> : <SlidersHorizontal aria-hidden="true" />}
        <span className="stats-edit-label-full">{tr("stats.changeReport")}</span>
        <span className="stats-edit-label-compact" aria-hidden="true">{tr("stats.changeShort")}</span>
      </Button>
    </div>
    {isActive && open ? (
      <ActionSheet inline={desktop} className="stats-filter-panel" title={tr("stats.changePeriodAndBasis")} onClose={closeFilters}>
        <span className="stats-filter-status">
          <span aria-hidden={Boolean(activeFilterCount)} style={{visibility: activeFilterCount ? "hidden" : "visible"}}>{tr("stats.standardReport")}</span>
          <span aria-hidden={!activeFilterCount} style={{visibility: activeFilterCount ? "visible" : "hidden"}}>{filterLabel}.</span>
        </span>
        <div className="stats-filter-groups" onFocus={revealFilter}>
          <fieldset className="stats-filter-group">
            <legend><CalendarRange aria-hidden="true" />{tr("stats.period")}</legend>
            <SegmentedControl className="stats-period-options" aria-label={tr("stats.period")}>
              {(["3", "6", "12"] as const).map((value) => (
                <SegmentedItem
                  key={value}
                  selected={!customEditorOpen && period === value}
                  data-initial-focus={!customEditorOpen && period === value || undefined}
                  aria-label={tr("stats.monthsCount", {count: value})}
                  title={tr("stats.monthsCount", {count: value})}
                  onClick={() => controls.selectPreset(value)}
                >
                  <span className="stats-preset-label-full">{tr("stats.monthsCount", {count: value})}</span>
                  <span className="stats-preset-label-short" aria-hidden="true">{tr("stats.monthsShort", {count: value})}</span>
                </SegmentedItem>
              ))}
              <SegmentedItem
                selected={customEditorOpen}
                data-initial-focus={customEditorOpen || undefined}
                aria-label={tr("stats.custom")}
                title={tr("stats.custom")}
                onClick={controls.openCustomEditor}
              >
                <span className="stats-custom-period-label-full">{tr("stats.custom")}</span>
                <span className="stats-custom-period-label-short" aria-hidden="true">{tr("stats.customShort")}</span>
              </SegmentedItem>
            </SegmentedControl>
          </fieldset>
          <fieldset className="stats-filter-group">
            <legend><ListFilter aria-hidden="true" />{tr("stats.basis")}</legend>
            <SegmentedControl className="stats-basis-options" aria-label={tr("stats.basis")}>
              <SegmentedItem selected={basis === "analytics"} onClick={() => {if (basis !== "analytics") controls.setBasis("analytics");}}>{tr("stats.analyticalCategories")}</SegmentedItem>
              <SegmentedItem selected={basis === "all"} onClick={() => {if (basis !== "all") controls.setBasis("all");}}>{tr("stats.allCategories")}</SegmentedItem>
            </SegmentedControl>
          </fieldset>
        </div>

        {customEditorOpen ? (
          <form className="stats-custom-range-row" onFocus={revealFilter} onSubmit={submitRange} noValidate>
            {rangeError ? <p className="field-error" id="statistics-range-error" tabIndex={-1}>
              <span role="alert">{rangeError}</span>
            </p> : null}
            {dates.map(({field, label, min, max}) => (
              <FormField key={field} label={label}>
                <Input
                  type="date"
                  name={`date_${field}`}
                  autoComplete="off"
                  value={draftRange[field]}
                  min={min}
                  max={max}
                  aria-invalid={Boolean(rangeError)}
                  aria-describedby={rangeError ? "statistics-range-error" : undefined}
                  onChange={(event) => setDraftRange({...draftRange, [field]: event.target.value})}
                />
              </FormField>
            ))}
            <Button variant="primary" type="submit" aria-disabled={customApplyPending || undefined} aria-busy={customApplyPending || undefined} onClick={(event) => event.currentTarget.focus({preventScroll: true})}>{tr(customApplyPending ? "shared.applying" : "stats.applyRange")}</Button>
          </form>
        ) : null}

        <div className="stats-filter-actions">
          <TextButton className="filter-clear-all" disabled={!activeFilterCount && !customEditorOpen} onClick={controls.resetFilters}>{tr("stats.clearFilters")}</TextButton>
        </div>

        {feedback}
      </ActionSheet>
    ) : feedback}
  </>;
}
