import {useDesktop} from "../../shared/hooks/useDesktop";
import {lazy, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState, useTransition} from "react";
import {motion, useReducedMotion} from "motion/react";
import {ArrowLeft, ArrowRight, Banknote, Bell, Settings2} from "lucide-react";
import {historyEntryId} from "../../shared/lib/navigation";
import {areAmountsPrivate, formatDate, formatMonth} from "../../format";
import {SectionTools} from "../../shared/components/SectionTools";
import {ErrorBanner} from "../../shared/components/ui";
import type {BootstrapPayload} from "../../shared/model/bootstrap";
import {motionEase} from "../../shared/lib/motion";
import {Button, CardAction, IconButton, TextButton, TextLink} from "../../ui/controls/Button";
import {MoneyAmount, MoneyAmountPrivacy} from "../../ui/finance/MoneyAmount";
import {AnimatedNumber} from "../../ui/finance/AnimatedNumber";
import {BalanceCover} from "./components/BalanceCover";
import {DashboardAgenda} from "./components/DashboardAgenda";
import {AccountCoverage, MonthlyResults, PlanLink, ReviewBrief} from "./components/DashboardSummary";
import {useDashboardOverview} from "./useDashboardOverview";
import {useDashboardPreferences} from "./useDashboardPreferences";
import {dashboardWidgetDefinition, DashboardWidget} from "./widgets/dashboardWidgetRegistry";
import {previewCount, RecentMovements} from "./widgets/RecentMovements";
import {bankNotices} from "./dashboardModel";
import {buildDashboardDecisionQueue, marginHref} from "./dashboardDecisionQueue";
import {useI18n} from "../../shared/i18n/catalog";

const DashboardCustomizer = lazy(() => import("./components/DashboardCustomizer").then(({DashboardCustomizer}) => ({default: DashboardCustomizer})));
const DashboardSnapshotPanel = lazy(() => import("./components/DashboardSnapshot").then(({DashboardSnapshotPanel}) => ({default: DashboardSnapshotPanel})));

interface DashboardViewProps {
  data: BootstrapPayload;
  isActive?: boolean;
  privateAmounts?: boolean;
  validatingCache?: boolean;
  onRefresh?: () => Promise<void>;
  onAddTransaction: () => void;
  onOpenAccounts: () => void;
  onCreateObjective: () => void;
  onOpenTransactions: (href?: string) => void;
  onOpenReview: () => void;
  onOpenImport: () => void;
  onOpenPlanning: () => void;
  onOpenStatistics: (search?: URLSearchParams) => void;
}

export function DashboardView({data, isActive = true, validatingCache, onRefresh, privateAmounts: hiddenAmounts, onAddTransaction, onOpenAccounts, onCreateObjective, onOpenTransactions, onOpenReview, onOpenImport, onOpenPlanning, onOpenStatistics}: DashboardViewProps) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const [editorHeight, setEditorHeight] = useState<number>();
  const shell = useRef<HTMLDivElement>(null);
  // Navigation unmounts Resumen. Only restore the history entry that opened details.
  const saved = desktop && window.history.state?.dashboardMore;
  const restored = saved && saved.entry === historyEntryId() ? saved : null;
  const [more, setMore] = useState<"idle" | "open" | "alerts" | "closed">(restored ? restored.alerts ? "alerts" : "open" : "idle");
  const [loadingMore, startOpening] = useTransition();
  const closeCustomizer = useCallback(() => setEditorHeight(undefined), []);
  const reduceMotion = useReducedMotion();
  const beforeDetails = useRef<{top: number; alerts: boolean; opened: boolean} | null>(
    restored ? {top: restored.top, alerts: restored.alerts, opened: true} : null,
  );
  const alerts = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLButtonElement>(null);
  const customize = useRef<HTMLButtonElement>(null);
  const {dashboard, canMove, error, hidden, move, order, preferences, reset, setError, setDensity, setPreferences, toggle, visible} = useDashboardPreferences(data);
  const moreOpen = more === "open" || more === "alerts";
  useLayoutEffect(() => {
    const origin = beforeDetails.current;
    if (!origin || !isActive || origin.opened === moreOpen) return;
    origin.opened = moreOpen;
    const trigger = !moreOpen && origin.alerts ? alerts.current : null;
    (trigger ?? details.current)?.focus({preventScroll: true});
    const top = moreOpen ? 0 : origin.top;
    if (window.scrollY !== top) window.scrollTo({top, behavior: "instant"});
    if (desktop && moreOpen && details.current && details.current.getBoundingClientRect().bottom > window.innerHeight) {
      details.current.scrollIntoView?.({block: "start", behavior: "instant"});
    }
    if (!moreOpen) beforeDetails.current = null;
  }, [desktop, isActive, moreOpen]);
  const privateAmounts = hiddenAmounts || areAmountsPrivate();
  const active = data.accounts.filter((account) => account.active).length;
  const history = useDashboardOverview(data.metrics, active > 0 && !privateAmounts && !validatingCache);
  const retryOverview = () => {
    if (history.error === "stale" && onRefresh) {
      setError("");
      void onRefresh().catch(() => setError(t("dashboard.overviewRefreshError")));
    } else history.retry();
  };
  const showMargin = visible.includes("safe_spend");
  const decisions = useMemo(() => buildDashboardDecisionQueue(data, privateAmounts, desktop), [data, privateAmounts, desktop]);
  // The margin note already includes the amount, context and link to Plan.
  const agendaItems = showMargin ? decisions.filter((item) => item.id !== "priority-safe-spend") : decisions;
  const bankError = dashboard.bank_errors.length > 0 || data.review.bank_connections_needing_reconnect > 0 || Boolean(data.review.bank_connections_with_errors);
  const notices = bankNotices(data);
  const due = notices.find(item => item.due);
  const stale = Boolean(data.review.bank_connections_stale);
  const bankAttention = notices.length > 0 || bankError || stale;
  const hasAlerts = bankAttention || decisions.length > 0;
  // Bank notices can overlap the queue, and the margin can have its own section.
  const alertCount = !bankAttention && agendaItems.length === decisions.length ? agendaItems.length : 0;
  const alertLabel = bankError ? t("dashboard.alertBankError")
    : alertCount === 1 ? t("dashboard.alertOne")
      : alertCount ? t("dashboard.alertMany", {count: alertCount})
        : t(stale && !decisions.length ? "dashboard.alertStale" : "dashboard.attentionTitle");
  const toggleMore = (fromAlerts: boolean) => {
    if (loadingMore) return;
    if (!moreOpen) beforeDetails.current = {top: window.scrollY, alerts: fromAlerts, opened: false};
    if (desktop || window.history.state?.dashboardMore) {
      const dashboardMore = !desktop || moreOpen ? null : {entry: historyEntryId(), top: window.scrollY, alerts: fromAlerts};
      window.history.replaceState({...window.history.state, dashboardMore}, "");
    }
    startOpening(() => setMore(moreOpen ? "closed" : fromAlerts ? "alerts" : "open"));
  };
  const margin = data.metrics.safe_to_spend;
  const compact = preferences.density === "compact";
  const openMonthReport = () => {
    const {metrics, monthly_report} = data;
    onOpenStatistics(new URLSearchParams(monthly_report ?? {
      period: "custom", basis: "all", date_from: metrics.start, date_to: metrics.projection?.as_of ?? metrics.end,
    }));
  };
  const hideActivation = () => {
    toggle("activation");
    customize.current?.focus();
  };
  const renderWidget = (id: string) => <DashboardWidget
    key={id} id={id} data={data} desktop={desktop} bootstrap={dashboard} privateAmounts={privateAmounts} compact={compact}
    onAddTransaction={onAddTransaction} onOpenAccounts={onOpenAccounts} onCreateObjective={onCreateObjective}
    onHideActivation={hideActivation} onOpenTransactions={onOpenTransactions} onReview={onOpenReview}
    onStats={openMonthReport}
  />;
  const agenda = <DashboardAgenda desktop={desktop} decisions={agendaItems} hidden={hidden} recurring={visible.includes("recurring_next") ? dashboard.recurring_next : null}
    attentionTitle={more === "alerts" && alertCount ? alertLabel : undefined}
    onOpenAccounts={onOpenAccounts} onOpenTransactions={onOpenTransactions} onOpenPlanning={onOpenPlanning} onOpenReview={onOpenReview} />;
  const coverage = <AccountCoverage desktop={desktop} review={data.review} active={active} notices={notices}
    bankError={bankError && !decisions.some((item) => item.action === "accounts")} />;

  const results = <MonthlyResults metrics={data.metrics} onOpenStatistics={openMonthReport} />;
  const recent = visible.includes("recent") && renderWidget("recent");
  const month = data.metrics.start.slice(0, 7);
  const snapshot = <DashboardSnapshotPanel currentMonth={month} preferences={preferences} setPreferences={setPreferences} />;
  return <MoneyAmountPrivacy value={privateAmounts}>
    <SectionTools active={isActive && !moreOpen && hasAlerts}>
      <IconButton
        data-header-additive
        variant="subtle"
        id="dashboard-alert-summary"
        className="dashboard-alerts-trigger"
        aria-label={alertLabel}
        title={alertLabel}
        ref={alerts}
        onClick={() => toggleMore(true)}
      >
        <Bell aria-hidden="true" />
        <span className={`dashboard-alerts-badge${bankError ? " is-critical" : ""}`} aria-hidden="true">
          {alertCount ? (alertCount > 99 ? "99+" : alertCount) : "!"}
        </span>
      </IconButton>
    </SectionTools>
    <div ref={shell} className={`dashboard-shell mode-full${compact ? " is-compact" : ""}`} style={{minHeight: editorHeight}}>
      {error && editorHeight == null && <ErrorBanner message={error} />}
      {editorHeight != null && <Suspense fallback={<span className="sr-only" role="status">{t("dashboard.openingCustomizer")}</span>}>
        <DashboardCustomizer order={order} hidden={hidden} error={error} onClose={closeCustomizer} onMove={move}
          canMove={canMove} onToggle={toggle} onReset={reset} density={preferences.density} onDensity={setDensity} />
      </Suspense>}
      <div hidden={!desktop && moreOpen}>
        <div className="dashboard-columns">
          <section className="dashboard-column" aria-label={t("dashboard.monthStatus")}>
            <BalanceCover total={data.metrics.total_balance} days={history.overview?.daily_balances}
              error={history.error} retry={retryOverview} privateAmounts={privateAmounts} hasAccounts={active > 0} onOpenAccounts={onOpenAccounts} />
            {due && <TextLink className="dashboard-bank-due" href={due.href}>
              {t("dashboard.bankBeforeDue", {name: due.name, reason: t(due.reason), date: formatDate(due.due)})}
            </TextLink>}
            {!desktop && results}
          </section>
          <motion.div className="dashboard-column dashboard-activity" layout={!reduceMotion}
            transition={{layout: {duration: .18, ease: motionEase}}}>
            {desktop && results}
            <ReviewBrief review={data.review} hasAlerts={hasAlerts} onOpenReview={onOpenReview} />
            {!desktop && recent}
            <PlanLink start={data.metrics.start} count={history.overview?.savings_objective_count} onOpenPlanning={onOpenPlanning} />
          </motion.div>
        </div>
        {desktop && !moreOpen && recent}
        {visible.includes("activation") && renderWidget("activation")}
      </div>
      <div className={moreOpen ? "dashboard-tools dashboard-tools--back" : "dashboard-tools"}>
        <TextButton className="dashboard-more-trigger" aria-expanded={desktop ? moreOpen : undefined} aria-busy={loadingMore || undefined}
          aria-description={more === "alerts" ? alertLabel : undefined}
          ref={details} onClick={() => toggleMore(false)}>
          {moreOpen ? <><ArrowLeft aria-hidden="true" />{t("dashboard.backToOverview")}</> : <>{t("dashboard.moreInfo")}<ArrowRight aria-hidden="true" /></>}
        </TextButton>
        <Button ref={customize} className="dashboard-customize-trigger" aria-haspopup="dialog"
          onClick={(event) => {
            event.currentTarget.focus({preventScroll: true});
            // A shorter mode must not scroll the page behind the dialog.
            setEditorHeight(shell.current?.offsetHeight);
          }}>
          <Settings2 aria-hidden="true" /> {t("dashboard.customize")}
        </Button>
      </div>
      <Suspense fallback={null}>
        {more !== "idle" && <section className="dashboard-more-content" aria-label={t("dashboard.moreInfo")} hidden={!moreOpen}>
          {agenda}
          {desktop && snapshot}
          <div className="dashboard-surface dashboard-surface--flush">
            {coverage}
            {visible.includes("actions") && <nav className="dashboard-quick-actions" aria-label={t("dashboard.quickActions")}>
              <CardAction data-history-focus={desktop ? "dashboard-import" : undefined} icon={<Banknote aria-hidden="true" />} onClick={onOpenImport}>{t("nav.importCsv")}</CardAction>
            </nav>}
          </div>
          {(showMargin || (visible.includes("savings") && data.metrics.savings_rate != null && !privateAmounts)) && <div className="dashboard-month-notes dashboard-surface dashboard-surface--flush">
            <div className="dashboard-month-notes-body">
              {desktop && <h2>{formatMonth(month)}</h2>}
              {showMargin && <div className="dashboard-safe-spend-note">
                <div className="dashboard-metric-row">
                  <span>{t("dashboard.safeSpend")}</span>
                  <strong className={privateAmounts || margin == null ? "" : margin < 0 ? "negative" : "positive"}>
                    {margin == null ? t("dashboard.noData") : <MoneyAmount tone="inherit" value={margin} label={t("dashboard.safeSpend")} />}
                  </strong>
                </div>
                {desktop && margin != null && <span>{t("dashboard.marginCalculation")}</span>}
              </div>}
              {visible.includes("savings") && data.metrics.savings_rate != null && !privateAmounts && (
                <div className="dashboard-metric-row">
                  <span>{t("dashboard.monthlySavings")}</span>
                  <strong><AnimatedNumber value={data.metrics.savings_rate} format={{minimumFractionDigits: 1, maximumFractionDigits: 1}} suffix="%" /></strong>
                </div>
              )}
            </div>
            {showMargin && <CardAction data-history-focus={desktop ? "dashboard-margin" : undefined} href={marginHref(data.metrics.start)}>{t("dashboard.viewBreakdownInPlan")}</CardAction>}
          </div>}
          {visible.map((id) => {
            if (id === "recent" && desktop) return <RecentMovements inDetails key={id} movements={data.recent} privateAmounts={privateAmounts} onOpenTransactions={onOpenTransactions} />;
            if (id === "recent" && data.recent.length > previewCount) return <RecentMovements key={id} movements={data.recent.slice(previewCount)} privateAmounts={privateAmounts} />;
            return id === "accounts" || dashboardWidgetDefinition(id)?.region === "more" ? renderWidget(id) : null;
          })}
          {!desktop && snapshot}
        </section>}
      </Suspense>
    </div>
  </MoneyAmountPrivacy>;
}
