import {useDesktop} from "../../shared/hooks/useDesktop";
import {useNamedAction} from "../../shared/hooks/useAsyncAction";
import {Activity, useCallback, useEffect, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {motion, useReducedMotion} from "motion/react";
import {ArrowLeft, CalendarRange, Loader2, Repeat2, Target, WalletCards, X} from "lucide-react";
import {formatDate, formatMonth} from "../../format";
import {useRetryFocus} from "../../shared/hooks/useRetryFocus";
import {ViewLoadError} from "../../shared/components/ViewLoadError";
import {ErrorBanner, LoadingPanel, StatusBanner} from "../../shared/components/ui";
import {useMonthlyPlan} from "./useMonthlyPlan";
import {navigateRoute, type AppNavigation, type Tab} from "../../shared/lib/navigation";
import {PlanningForms, type ComposerRequest} from "./PlanningForms";
import {PlanningAutomationPanel, PlanningProjectionPanel} from "./PlanningForecastPanels";
import {PlanningResults, PlanningTracking} from "./PlanningResults";
import {motionEase} from "../../shared/lib/motion";
import {PlanningSavingsGoal} from "./PlanningSavingsGoal";
import {PlanningMarginPanel} from "./PlanningMarginPanel";
import {PlanningSections, planSection} from "./PlanningSections";
import {PlanningCalendar, PlanningMonthNavigation} from "./PlanningCalendar";
import {Button, IconButton, TextButton, TextLink} from "../../ui/controls/Button";
import {useFocusPlanningRouteTarget, type ComposerKind} from "./focusPlanningResult";
import {isValidPlanMonth, usePlanRoute} from "./usePlanRoute";
import {PlanningLiquidityPanel} from "./PlanningLiquidityPanel";
import {useI18n} from "../../shared/i18n/catalog";
import {getIntlLocale} from "../../shared/i18n/locale";
import {PlanningSavingsObjectives} from "./PlanningSavingsObjectives";

function formatShortMonth(month: string) {
  return new Intl.DateTimeFormat(getIntlLocale(), {month: "short", year: "numeric"}).format(new Date(`${month}-01T00:00:00`));
}

function PlanningMonthControl({month, disabled, onChange, centered, retained, pendingMonth}: {
  centered?: boolean;
  retained?: boolean;
  pendingMonth?: string;
  month: string;
  disabled: boolean;
  onChange: (month: string) => void;
}) {
  const {t} = useI18n();
  // Browsers without a month picker expose a text field. A partial edit is not a new plan.
  const [draft, setDraft] = useState<{month: string; text: string}>();
  const text = draft?.month === month ? draft.text : month;
  return <label className="planning-month-control" title={formatMonth(`${month}-01`)}>
    {centered ? <strong id="planning-requested-month" aria-live="polite">
      {pendingMonth && <Loader2 aria-label={t("planning.loading")} className="spin" />} {formatMonth((pendingMonth ?? month) + "-01")}
    </strong> : <>
      <CalendarRange aria-hidden="true" />
      <span aria-hidden="true">{formatShortMonth(month)}</span>
    </>}
    <input aria-label={t("planning.monthLabel")} aria-describedby={retained ? "planning-shown-month" : undefined}
      type="month" placeholder={t("planning.monthPlaceholder")} value={text} disabled={disabled}
      onBlur={() => setDraft(undefined)}
      onChange={({currentTarget}) => {
        const next = currentTarget.value;
        if (currentTarget.type === "text" && !isValidPlanMonth(next)) {
          setDraft({month, text: next});
          return;
        }
        setDraft(undefined);
        onChange(next);
      }} />
  </label>;
}

const fallbackNavigate: AppNavigation["navigate"] = (tab: Tab, transition = {}) =>
  navigateRoute({tab, ...transition});

function focusChoice(group: HTMLDivElement | null) {
  group?.querySelector("button")?.focus({preventScroll: true});
  group?.scrollIntoView?.({block: "nearest", behavior: "instant"});
}

type Props = {
  openComposerToken?: number;
  onMovement?: (date: string) => void;
  routeKey?: string;
  isActive?: boolean;
  navigate?: AppNavigation["navigate"];
  navigateToSettings?: (search: URLSearchParams) => void;
};

export function PlanningView({
  openComposerToken = 0, onMovement, routeKey: suppliedRoute, isActive = true, navigate = fallbackNavigate,
  navigateToSettings = (search) => navigateRoute({tab: "settings", search}),
}: Props) {
  const {t} = useI18n();
  const {routeKey, hash, search, selectedMonth, selectMonth, clearPreparedBudgetRoute, budgetFor} =
    usePlanRoute(suppliedRoute, isActive, navigate);
  const desktop = useDesktop();
  const calendarFilter = hash === "#planning-subscriptions" ? "subscriptions"
    : hash === "#planning-recurring" ? "recurring" : "all";
  const clearCreateLink = useCallback(() => navigate("planning", {hash: "#planning-savings", history: "replace"}), [navigate]);
  const {
    planning, calendar, loading, error, setError, savedResult, setSavedResult, showSaved, retry, load, reload, refreshMargin,
  } = useMonthlyPlan(isActive, selectedMonth);
  const [status, setStatus] = useState("");
  const [feedbackHost, setFeedbackHost] = useState<HTMLDivElement | null>(null);
  const feedback = {setError, setStatus, feedbackRef: setFeedbackHost};
  const [composer, setComposer] = useState<{token: number; request: ComposerRequest | null}>({token: 0, request: null});
  const actions = useNamedAction("");
  const reduceMotion = useReducedMotion();
  const {preparedBudget, issue, pending} = budgetFor(planning, loading);
  const followSection = useFocusPlanningRouteTarget(
    routeKey, isActive, planning?.period.month === selectedMonth ? selectedMonth : undefined, navigate,
  );
  useEffect(() => {
    if (!isActive || error || !status) return;
    const timer = window.setTimeout(() => setStatus(""), 5000);
    return () => window.clearTimeout(timer);
  }, [isActive, error, status]);

  const retryButton = useRef<HTMLButtonElement>(null);
  const retained = Boolean(planning && planning.period.month !== selectedMonth);
  const retryLoad = useRetryFocus(retry, {
    active: isActive, loading,
    target: !planning ? ".load-error-panel button" : retained ? ".planning-month-notice .ui-text-button" : ".planning-month-control input",
  });
  if (!planning && loading) return <LoadingPanel label={t("planning.loading")} />;
  if (!planning) return <ViewLoadError message={error} onRetry={retryLoad} />;

  const openComposer = (request: ComposerRequest) => setComposer({token: openComposerToken, request});
  const newBudget = () => openComposer({kind: "budget", month: selectedMonth});
  const closeComposer = (kind: ComposerKind) => {
    setComposer((current) => current.request?.kind === kind ? {...current, request: null} : current);
    if (kind === "budget") clearPreparedBudgetRoute();
  };
  const saved = (kind: ComposerKind, id: number, message: string) => {
    setStatus(message);
    return showSaved({kind, id});
  };

  const {status: period, start, as_of, partial} = planning.period;
  // The last day still belongs to the current period, but covers the full month.
  const lastDay = period === "current" && !partial;
  const asOf = {date: formatDate(as_of)};
  const label = retained
    ? t("planning.dataOf", {month: formatMonth(start), closed: period === "past" ? t("planning.closedSuffix") : ""})
    : lastDay ? t("planning.dataAsOf", asOf)
    : period === "current" ? t("planning.partialPeriod")
    : period === "future" ? t("planning.forecast") : t("planning.closedPeriod");
  const details = period === "past" || (lastDay && !retained) ? ""
    : period === "current" ? t(retained && partial ? "planning.partialDataAsOf" : "planning.dataAsOf", asOf)
    : t(retained ? "planning.forecastCalcAsOf" : "planning.calcAsOf", asOf);
  const reviewCategory = () => {
    if (issue?.categoryId) navigateToSettings(new URLSearchParams({settings_section: "classification", category: String(issue.categoryId)}));
  };

  const section = planSection(hash, search);
  const tracking = !calendar || section === "tracking" ? "all"
    : section === "budget" || section === "recurring" || section === "occurrences" ? section : "closed";
  const changeMonth = (month: string) => {
    setStatus("");
    selectMonth(month, hash);
  };
  const showMonthNotice = Boolean(calendar && retained && !loading);
  const monthControl = <PlanningMonthControl centered={Boolean(calendar)} month={selectedMonth} retained={showMonthNotice}
    pendingMonth={retained && loading ? calendar?.month : undefined}
    disabled={actions[0] === "budget-copy"} onChange={changeMonth} />;
  const periodNote = <span className="planning-period-note"><strong>{label}</strong>{details && <span> · {details}</span>}</span>;
  const sectionPeriod = calendar && section !== "calendar" ? "planning-section-period" : undefined;
  // These lists reflect the ledger as of today, even when opened from a different month.
  const currentList = section === "savings" || section === "recurring" || section === "subscriptions";
  const forecast = desktop && section === "forecast";
  const showCalendar = !desktop || !(forecast || section === "savings" || section === "subscriptions");
  const onMonth = loading || retained || actions[0] ? undefined : changeMonth;
  const trackingPanel = tracking !== "closed" && tracking !== "all";
  const sectionContext = sectionPeriod && <div className="planning-section-context">
    <TextLink className="planning-back" href="#planning-all" onClick={followSection} aria-describedby={sectionPeriod}>
      <ArrowLeft aria-hidden="true" />{t("planning.sections.back")}
    </TextLink>
    <span id={sectionPeriod} className="planning-period-note">
      {(!retained || currentList) && !(desktop && currentList) && <><strong>{t("dashboard.planOfMonth", {month: formatMonth(start)})}</strong> · </>}
      {currentList ? t("planning.dataAsOf", asOf) : <>{label}{details && ` · ${details}`}</>}
    </span>
  </div>;
  const monthError = isActive && showMonthNotice && !feedbackHost && !issue?.retry && error;
  const monthNotice = showMonthNotice && <div className="planning-month-notice">
    <span id="planning-shown-month">{periodNote}</span>
    {!issue?.retry &&
      <TextButton ref={retryButton} aria-describedby={monthError ? "planning-month-error" : "planning-requested-month"}
        onClick={retryLoad}>{t("common.retry")}</TextButton>}
    {monthError && <div className="planning-month-error">
      <span id="planning-month-error" role="alert">{t("planning.errorKeptData", {error})}</span>
      <IconButton variant="subtle" aria-label={t("review.dismissNotice")} onClick={() => {
        retryButton.current?.focus({preventScroll: true});
        document.getElementById("planning-shown-month")?.scrollIntoView?.({block: "nearest", behavior: "instant"});
        setError("");
      }}><X aria-hidden="true" /></IconButton>
    </div>}
  </div>;
  const goals = <>
    <PlanningSavingsObjectives objectives={planning.savings_objectives} rules={planning.rules}
      clearCreateLink={clearCreateLink}
      routeKey={routeKey} isActive={isActive} refreshPlan={reload} {...feedback} />
    <div id="planning-savings-goal" tabIndex={-1}>
      <PlanningSavingsGoal goal={planning.goal} refreshMargin={refreshMargin} {...feedback} />
    </div>
  </>;

  return (
    <div className="view-stack planning-view" data-section={desktop && calendar ? section : undefined}
      data-tracking={desktop && calendar && trackingPanel || undefined} aria-busy={loading}>
      {pending && <StatusBanner message={t("planning.checkingPreparedBudget")} />}
      {issue && <div className="planning-prepared-budget-recovery">
        <ErrorBanner message={t("planning.preparedBudgetNotSaved", {message: issue.message})} />
        <div className="inline-actions">
          <Button variant="secondary" onClick={() => {clearPreparedBudgetRoute(); newBudget();}}>{t("planning.chooseCategoryAndMonth")}</Button>
          {issue.categoryId && <Button variant="secondary" onClick={reviewCategory}>{t("planning.reviewCategory")}</Button>}
          {issue.retry && <Button variant="secondary" onClick={retry}>{t("common.retry")}</Button>}
        </div>
      </div>}
      {isActive && !monthError && (error || status) ? createPortal(
        <motion.div
          key={error ? `error:${error}` : `status:${status}`}
          className="planning-feedback"
          initial={reduceMotion ? false : {opacity: 0, y: -4}}
          animate={{opacity: 1, y: 0}}
          transition={reduceMotion ? {duration: 0} : {duration: 0.16, ease: motionEase}}
        >
          {error ? <ErrorBanner message={t("planning.errorKeptData", {error})} /> : <StatusBanner message={status} />}
          <IconButton aria-label={t("review.dismissNotice")} onClick={() => {setError(""); setStatus("");}}><X aria-hidden="true" /></IconButton>
        </motion.div>,
        feedbackHost ?? document.body,
      ) : null}

      {composer.token !== openComposerToken ? <div key={openComposerToken} className="planning-composer-choice" ref={focusChoice} role="group" aria-label={t("planning.whatToAdd")}>
        <strong>{t("planning.whatToAdd")}</strong>
        <div className="inline-actions">
          <Button variant="primary" onClick={newBudget}><WalletCards aria-hidden="true" />{t("planning.budget")}</Button>
          <Button variant="secondary" onClick={() => openComposer({kind: "recurring"})}><Repeat2 aria-hidden="true" />{t("planning.recurring")}</Button>
          <Button variant="secondary" aria-haspopup="dialog" onClick={() => {
            setComposer({...composer, token: openComposerToken});
            navigate("planning", {hash: "#planning-objective-create", history: "replace"});
          }}><Target aria-hidden="true" />{t("planning.goal")}</Button>
        </div>
      </div> : null}

      {desktop && calendar && <PlanningSections planning={planning} current={section} onOpen={followSection} />}
      <PlanningTracking
        section={tracking} sectionPeriod={sectionPeriod}
        overview={(calendarActions) => <>
          {calendar ? <>
            {showCalendar ? <PlanningCalendar desktop={desktop} isActive={isActive} calendar={calendar} subscriptions={planning.calendar_subscriptions}
              planning={planning} monthControl={monthControl} monthNotice={monthNotice} periodNote={periodNote}
              filter={calendarFilter} onMonth={onMonth}
              actions={loading || retained || actions[0] ? undefined : calendarActions}
              onEdit={openComposer} onMovement={onMovement}>
              {!desktop && section === "calendar" && <PlanningSections planning={planning} onOpen={followSection} />}
            </PlanningCalendar> : monthNotice}
            {section === "calendar" && !showMonthNotice && period === "past" && <div className="planning-month-notice">{periodNote}</div>}
            {!trackingPanel && sectionContext}
          </> : <PlanningResults planning={planning} monthControl={monthControl} periodNote={periodNote}>{goals}</PlanningResults>}
          {calendar && section === "margin" && <PlanningMarginPanel planning={planning} periodNote={periodNote} />}
          {calendar && <Activity mode={section === "savings" ? "visible" : "hidden"}>
            <div className="planning-goals" id="planning-savings" tabIndex={-1} aria-describedby={sectionPeriod}>{goals}</div>
          </Activity>}
          <Activity mode={!calendar || section === "forecast" ? "visible" : "hidden"}>
            <div id="planning-forecast" className="view-stack" tabIndex={-1} aria-describedby={sectionPeriod}>
              {calendar && <PlanningProjectionPanel planning={planning} monthNavigation={forecast &&
                <PlanningMonthNavigation month={calendar.month} monthControl={monthControl} onMonth={onMonth} />} />}
              <PlanningLiquidityPanel desktop={desktop} accounts={planning.accounts} today={as_of} routeKey={routeKey} navigate={navigate} isActive={isActive} />
            </div>
          </Activity>
        </>}
        showRecurringLink={Boolean(calendar && planning.rules.length) && calendarFilter !== "recurring"}
        planning={planning} selectedMonth={selectedMonth} loading={loading} load={load} isActive={isActive}
        actions={actions} onEdit={openComposer} savedResult={savedResult} {...feedback}
        onEntryComplete={(kind, id) => setSavedResult((current) => current?.kind === kind && current.id === id ? null : current)}
        onBudgetCopySaved={(id, message) => saved("budget", id, message)}
      >
        <PlanningForms
          planning={planning} selectedMonth={selectedMonth} preparedBudget={preparedBudget}
          actions={actions} request={composer.request} onClose={closeComposer}
          onSaved={(kind, id, message) => {
            if (kind === "budget") clearPreparedBudgetRoute();
            return saved(kind, id, message);
          }}
        />
        {trackingPanel && sectionContext}
      </PlanningTracking>
      <Activity mode={!calendar || section === "subscriptions" ? "visible" : "hidden"}>
        <PlanningAutomationPanel desktop={desktop} planning={planning} load={reload} navigateToSettings={navigateToSettings} isActive={isActive} sectionPeriod={sectionPeriod}
          showSubscriptionLink={Boolean(calendar && planning.calendar_subscriptions?.length) && calendarFilter !== "subscriptions"}
          {...feedback} />
      </Activity>
    </div>
  );
}
