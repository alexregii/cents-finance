import {t} from "../../../shared/i18n/catalog";
import {secondaryDashboardWidgets} from "./secondaryDashboardWidgets";
import type {DashboardWidgetDefinition, DashboardWidgetProps} from "./widgetTypes";
import {dashboardActivationWidget} from "./dashboardActivationWidget";

// DashboardView renders the summary and agenda directly. Their IDs still belong to saved preferences.
export const dashboardWidgetRegistry = {
  balance: {
    id: "balance",
    get title() { return t("dashboard.widget.balance"); },
    region: "hero",
    hideable: false,
    reorderable: false,
    available: () => true,
  },
  actions: {
    id: "actions",
    get title() { return t("dashboard.widget.actions"); },
    region: "decision",
    hideable: true,
    reorderable: false,
    available: () => true,
  },
  priority: {
    id: "priority",
    get title() { return t("dashboard.widget.priority"); },
    region: "decision",
    hideable: false,
    reorderable: false,
    available: () => true,
  },
  bank_health: {
    id: "bank_health",
    get title() { return t("dashboard.widget.bank_health"); },
    region: "decision",
    hideable: false,
    reorderable: false,
    available: ({bootstrap}) => bootstrap.bank_errors.length > 0,
  },
  savings: {
    id: "savings",
    get title() { return t("dashboard.widget.savings"); },
    region: "hero",
    hideable: true,
    reorderable: false,
    available: ({data}) => data.metrics.savings_rate != null,
  },
  safe_spend: {
    id: "safe_spend",
    get title() { return t("dashboard.widget.safe_spend"); },
    region: "hero",
    hideable: true,
    reorderable: false,
    available: () => true,
  },
  budget_risk: {
    id: "budget_risk",
    get title() { return t("dashboard.widget.budget_risk"); },
    region: "decision",
    hideable: true,
    reorderable: false,
    available: ({bootstrap}) => bootstrap.budget_risk?.pace === "high",
  },
  recurring_next: {
    id: "recurring_next",
    get title() { return t("dashboard.widget.recurring_next"); },
    region: "decision",
    hideable: true,
    reorderable: false,
    available: ({bootstrap}) => Boolean(bootstrap.recurring_next),
  },
  refunds: {
    id: "refunds",
    get title() { return t("dashboard.widget.refunds"); },
    region: "decision",
    hideable: true,
    reorderable: false,
    available: ({bootstrap}) => bootstrap.refunds.length > 0,
  },
  ...secondaryDashboardWidgets,
  activation: dashboardActivationWidget,
} satisfies Record<string, DashboardWidgetDefinition>;

type DashboardWidgetId = keyof typeof dashboardWidgetRegistry;

export const DASHBOARD_WIDGET_IDS = Object.keys(dashboardWidgetRegistry) as DashboardWidgetId[];

function isDashboardWidgetId(id: string): id is DashboardWidgetId {
  return Object.prototype.hasOwnProperty.call(dashboardWidgetRegistry, id);
}

export function dashboardWidgetDefinition(id: string): DashboardWidgetDefinition | undefined {
  return isDashboardWidgetId(id) ? dashboardWidgetRegistry[id] : undefined;
}

export function DashboardWidget({id, ...props}: DashboardWidgetProps & {id: string}) {
  if (!isDashboardWidgetId(id)) return null;
  const widget = dashboardWidgetRegistry[id];
  return "render" in widget ? widget.render(props) : null;
}
