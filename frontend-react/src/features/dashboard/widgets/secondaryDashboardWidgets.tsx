import {AnimatedNumber} from "../../../ui/finance/AnimatedNumber";
import {previewCount, RecentMovements} from "./RecentMovements";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {CardAction} from "../../../ui/controls/Button";
import {Panel, SectionHeader} from "../../../shared/components/ui";
import {t} from "../../../shared/i18n/catalog";
import type {DashboardPanelDefinition} from "./widgetTypes";

export const secondaryDashboardWidgets = {
  subscriptions: {
    id: "subscriptions",
    get title() { return t("dashboard.widget.subscriptions"); },
    region: "more",
    hideable: true,
    reorderable: true,
    available: ({bootstrap}) => bootstrap.subscriptions.length > 0,
    render: ({bootstrap, compact}) => {
      if (!bootstrap.subscriptions.length) return null;
      const density = compact ? " compact" : "";
      return (
        <Panel className={`dashboard-widget dashboard-widget--actionable${density}`}>
          <div className="dashboard-widget-body">
            <SectionHeader title={t("dashboard.subscriptionsDetected")} />
            <span className="dashboard-widget-meta">{t(bootstrap.subscriptions.length === 1 ? "dashboard.pendingPatternOne" : "dashboard.pendingPatternMany", {count: bootstrap.subscriptions.length})}</span>
          </div>
          <CardAction href="/?tab=planning#planning-candidates-heading">{t("dashboard.reviewSubsInPlan")}</CardAction>
        </Panel>
      );
    },
  },
  accounts: {
    id: "accounts",
    get title() { return t("dashboard.widget.accounts"); },
    region: "activity",
    hideable: true,
    reorderable: true,
    available: ({bootstrap}) => bootstrap.account_balances.length > 0,
    render: ({bootstrap, compact}) => {
      const density = compact ? " compact" : "";
      return (
        <Panel className={`dashboard-widget activity-accounts-widget${density}`}>
          <SectionHeader title={t("dashboard.widget.accounts")} />
          <div className="account-balance-list">
            {bootstrap.account_balances.map((account) => (
              <div key={account.id}>
                <span
                  className="account-dot"
                  style={{background: account.color}}
                  aria-hidden="true"
                />
                <strong>{account.name}</strong>
                <b><MoneyAmount value={account.balance} tone="inherit" label={account.name} /></b>
              </div>
            ))}
          </div>
        </Panel>
      );
    },
  },
  category_rise: {
    id: "category_rise",
    get title() { return t("dashboard.widget.category_rise"); },
    region: "more",
    hideable: true,
    reorderable: true,
    available: ({bootstrap}) => Boolean(bootstrap.category_rise),
    render: ({bootstrap, compact, privateAmounts, onStats}) => {
      if (!bootstrap.category_rise) return null;
      const density = compact ? " compact" : "";
      return (
        <Panel className={`dashboard-widget dashboard-widget--actionable activity-recent-widget${density}`}>
          <div className="dashboard-widget-body">
            <SectionHeader title={t("dashboard.widget.category_rise")} />
            <div className="widget-line">
              <div>
                <strong>{bootstrap.category_rise.category}</strong>
                <span><MoneyAmount value={bootstrap.category_rise.current} compact tone="inherit" /> {t("dashboard.thisMonth")}</span>
              </div>
              <b className={privateAmounts ? undefined : "negative"}>{!privateAmounts && "+"}<MoneyAmount value={bootstrap.category_rise.difference} compact tone="inherit" /></b>
            </div>
            {!privateAmounts && <small>
              {bootstrap.category_rise.percent == null
                ? t("dashboard.noComparableBase")
                : <>+<AnimatedNumber value={bootstrap.category_rise.percent} format={{minimumFractionDigits: 1, maximumFractionDigits: 1}} suffix="%" /> {t("dashboard.vsPreviousMonth")}</>}
            </small>}
          </div>
          <CardAction onClick={onStats}>{t("dashboard.viewMonthStats")}</CardAction>
        </Panel>
      );
    },
  },
  recent: {
    id: "recent",
    get title() { return t("dashboard.widget.recent"); },
    region: "activity",
    hideable: true,
    reorderable: true,
    available: () => true,
    render: ({data, privateAmounts, onOpenTransactions}) =>
      <RecentMovements movements={data.recent.slice(0, previewCount)} onOpenTransactions={onOpenTransactions} privateAmounts={privateAmounts} />,
  },
} satisfies Record<string, DashboardPanelDefinition>;
