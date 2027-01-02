import {CreditCard, FileUp, Settings, PiggyBank, Plus, RefreshCw, WalletCards} from "lucide-react";
import {lazy} from "react";
import {HomeIcon, MovementsIcon, ReviewIcon, StatisticsIcon} from "./navigationIcons";
import {DashboardView} from "../features/dashboard/DashboardView";
import {StatisticsSection} from "../features/statistics/StatisticsSection";
import {loadStatisticsView} from "../features/statistics/loadStatisticsView";
import {LoadingPanel} from "../shared/components/ui";
import type {AppNavigationState, SectionAction, SectionDefinition} from "./contracts";
import type {Tab} from "../shared/lib/navigation";
import {t} from "../shared/i18n/catalog";

const loadTransactionsView = () => import("../features/transactions/TransactionsView");
const loadReviewView = () => import("../features/review/ReviewView");
const loadPlanningView = () => import("../features/planning/PlanningView");
const loadAccountsView = () => import("../features/accounts/AccountsView");
const loadSettingsView = () => import("../features/settings/SettingsView");
const TransactionsView = lazy(async () => ({default: (await loadTransactionsView()).TransactionsView}));
const ReviewView = lazy(async () => ({default: (await loadReviewView()).ReviewView}));
const PlanningView = lazy(async () => ({default: (await loadPlanningView()).PlanningView}));
const AccountsView = lazy(async () => ({default: (await loadAccountsView()).AccountsView}));
const SettingsView = lazy(async () => ({default: (await loadSettingsView()).SettingsView}));

export const addMovementAction: SectionAction = {
  get label() { return t("nav.addMovement"); },
  Icon: Plus,
  onClick: ({openNewMovement}) => openNewMovement(),
};

export const sectionDefinitions: readonly SectionDefinition[] = [
  {
    id: "dashboard", get label() { return t("nav.dashboard"); }, Icon: HomeIcon, navigationGroup: "primary",
    action: addMovementAction,
    render: ({bootstrap, isActive, navigate, openNewMovement, openTransactionIntent, privacyMode, validatingCache, reload}) => (
      <DashboardView
        data={bootstrap}
        isActive={isActive}
        validatingCache={validatingCache}
        onRefresh={reload}
        privateAmounts={privacyMode}
        onAddTransaction={openNewMovement}
        onOpenAccounts={() => navigate("accounts")}
        onCreateObjective={() => navigate("planning", {hash: "#planning-objective-create"})}
        onOpenTransactions={(href) => openTransactionIntent(href || {})}
        onOpenReview={() => navigate("review")}
        onOpenImport={() => navigate("review", {search: new URLSearchParams("focus=csv-import")})}
        onOpenPlanning={() => navigate("planning", {search: new URLSearchParams({plan_month: bootstrap.metrics.start.slice(0, 7)})})}
        onOpenStatistics={(search) => navigate("statistics", {search})}
      />
    ),
  },
  {
    id: "transactions", get label() { return t("nav.transactions"); }, Icon: MovementsIcon, navigationGroup: "primary",
    action: addMovementAction,
    render: ({options, bootstrap, reload, newMovementToken, newMovementDate, privacyMode, isActive, routeKey, navigate}) => options ? (
      <TransactionsView
        options={options}
        bootstrap={bootstrap}
        onChanged={reload}
        openComposerToken={newMovementToken} newMovementDate={newMovementDate}
        privateAmounts={privacyMode}
        isActive={isActive}
        routeKey={routeKey}
        onNewRule={() => navigate("settings", {search: new URLSearchParams("focus=new-rule")})}
        onOpenSavedView={(search) => navigate("transactions", {search, history: "push"})}
      />
    ) : <LoadingPanel label={t("nav.loadingOptions")} />,
    preload: loadTransactionsView,
  },
  {
    id: "review", get label() { return t("nav.review"); }, Icon: ReviewIcon, navigationGroup: "primary",
    action: {
      get label() { return t("nav.importCsv"); },
      Icon: FileUp,
      onClick: ({navigate}) => navigate("review", {search: new URLSearchParams("focus=csv-import")}),
    },
    render: ({bootstrap, privacyMode, isActive, navigate, routeKey, reload}) => <ReviewView connections={bootstrap.connections} refreshConnections={reload} privateAmounts={privacyMode} isActive={isActive} routeKey={routeKey} navigateToSettings={(search) => navigate("settings", {search})} onOpenBankConnections={() => navigate("accounts", {hash: "#bank-connections"})} />,
    preload: loadReviewView,
  },
  {
    id: "planning", get label() { return t("nav.planning"); }, Icon: PiggyBank, navigationGroup: "secondary",
    action: {
      get label() { return t("nav.addToPlan"); },
      Icon: PiggyBank,
      onClick: ({openPlanningComposer}) => openPlanningComposer(),
    },
    render: ({planningComposerToken, routeKey, isActive, navigate, openMovementOn}) => <PlanningView onMovement={openMovementOn} openComposerToken={planningComposerToken} routeKey={routeKey} isActive={isActive} navigate={navigate} navigateToSettings={(search) => navigate("settings", {search})} />,
    preload: loadPlanningView,
  },
  {
    id: "accounts", get label() { return t("nav.accounts"); }, Icon: CreditCard, navigationGroup: "secondary",
    action: {
      get label() { return t("nav.refreshAccounts"); },
      Icon: RefreshCw,
      onClick: ({reload}) => reload(),
    },
    render: ({bootstrap, navigate, reload, routeKey, openTransactionIntent, privacyMode}) => (
      <AccountsView
        accounts={bootstrap.inactive_accounts?.length ? bootstrap.accounts.concat(bootstrap.inactive_accounts) : bootstrap.accounts}
        connections={bootstrap.connections}
        bankingConfigured={bootstrap.review.has_banking_configured}
        canSetupBank={bootstrap.can_setup_bank}
        bankChoice={bootstrap.bank_choice}
        totalBalance={bootstrap.metrics.total_balance}
        pendingBankReviewCount={bootstrap.review.bank_pending_count}
        pendingCsvReviewCount={bootstrap.review.csv_pending_count}
        privateAmounts={privacyMode}
        onOpenReview={(search) => navigate("review", {search})}
        onOpenTransactions={(href) => openTransactionIntent(href)}
        onNavigateAccount={(id, history) => navigate("accounts", {search: id ? new URLSearchParams([["account", String(id)]]) : new URLSearchParams(), history})}
        routeKey={routeKey}
        refresh={reload}
      />
    ),
    preload: loadAccountsView,
  },
  {
    id: "statistics", get label() { return t("nav.statistics"); }, Icon: StatisticsIcon, navigationGroup: "primary",
    action: {
      get label() { return t("nav.viewTransactions"); },
      Icon: WalletCards,
      onClick: ({navigate}) => navigate("transactions"),
    },
    render: ({bootstrap, isActive, routeKey, privacyMode, navigate}) => (
      <StatisticsSection categories={bootstrap.categories} routeKey={routeKey} isActive={isActive} privateAmounts={privacyMode} navigate={navigate} />
    ),
    preload: loadStatisticsView,
  },
  {
    id: "settings", get label() { return t("nav.settings"); }, Icon: Settings, navigationGroup: "secondary",
    action: addMovementAction,
    render: ({bootstrap, reload, appPreferences, savedPreferences, updateAppPreferences, routeKey, navigate, isActive, demoMode}) => <SettingsView isActive={isActive}
      categories={bootstrap.categories} accounts={bootstrap.accounts} connections={bootstrap.connections} routeKey={routeKey} demoMode={demoMode}
      navigateSettings={(search, history) => navigate("settings", {search, history})}
      onReviewRule={(id) => navigate("review", {search: new URLSearchParams({focus: "review-rules", rule: String(id)})})}
      onViewCategory={(id) => navigate("transactions", {search: new URLSearchParams({category: String(id)})})}
      onImport={() => navigate("review", {search: new URLSearchParams("focus=csv-import")})}
      onCategoriesChanged={reload} globalPreferences={{preferences: appPreferences, savedPreferences, onChange: updateAppPreferences}}
    />,
    preload: loadSettingsView,
  },
];

export const sectionById = (id: SectionDefinition["id"]): SectionDefinition =>
  sectionDefinitions.find((section) => section.id === id) || sectionDefinitions[0];

export function sectionButtonProps({activeTab, preload, navigate}: AppNavigationState, id: Tab) {
  const prepare = () => {void preload(id);};
  return {
    className: activeTab === id ? "active" : "",
    "aria-current": activeTab === id ? "page" as const : undefined,
    onPointerDown: prepare,
    onMouseEnter: prepare,
    onFocus: prepare,
    onClick: () => navigate(id),
  };
}

export const primarySections = sectionDefinitions.filter(({navigationGroup}) => navigationGroup === "primary");
export const secondarySections = sectionDefinitions.filter(({navigationGroup}) => navigationGroup === "secondary");
