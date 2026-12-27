import {bankGap} from "../../shared/adapters/bankConnection";
import type {BootstrapPayload} from "../../shared/model/bootstrap";
import type {DashboardData, DashboardPreferences} from "../../shared/model/dashboard";
import {DASHBOARD_WIDGET_IDS, dashboardWidgetDefinition} from "./widgets/dashboardWidgetRegistry";

export function bankNotices(data: BootstrapPayload) {
  const next = data.dashboard?.recurring_next;
  const today = data.monthly_report?.date_to ?? data.metrics.projection?.as_of ?? "";
  const untilDue = next ? Date.parse(next.date) - Date.parse(today) : NaN;
  return (data.connections ?? []).flatMap(connection => connection.accounts.flatMap(account => {
    const reason = bankGap(account, connection);
    if (!reason) return [];
    const due = next?.account_id === account.id && untilDue >= 0 && untilDue <= 7 * 86400000;
    return [{name: account.name, reason, href: "/?tab=accounts&account=" + account.id, due: due ? next.date : ""} as const];
  }));
}

export function defaultDashboardPreferences(): DashboardPreferences {
  return {
    widget_order: [...DASHBOARD_WIDGET_IDS],
    hidden_widgets: [],
    density: "normal",
    content_mode: "full",
    created_at: "",
    updated_at: "",
    last_snapshot_month: "",
  };
}

export function dashboardData(data: BootstrapPayload): DashboardData {
  return data.dashboard || {
    priority_tasks: [],
    bank_errors: [],
    recurring_next: null,
    budget_risk: null,
    category_rise: null,
    refunds: [],
    subscriptions: [],
    account_balances: data.accounts || [],
  };
}

export function dashboardWidgetOrder(preferences: DashboardPreferences): string[] {
  return [
    ...preferences.widget_order,
    ...DASHBOARD_WIDGET_IDS.filter((id) => !preferences.widget_order.includes(id)),
  ];
}

export function dashboardWidgetMoveTarget({
  order,
  id,
  direction,
}: {
  order: string[];
  id: string;
  direction: -1 | 1;
}): number {
  const index = order.indexOf(id);
  const widget = dashboardWidgetDefinition(id);
  if (index < 0 || !widget?.reorderable) return -1;
  for (let target = index + direction; target >= 0 && target < order.length; target += direction) {
    const targetWidget = dashboardWidgetDefinition(order[target]);
    if (targetWidget?.reorderable && widget.region === targetWidget.region) return target;
  }
  return -1;
}

export function canMoveDashboardWidget(args: {
  order: string[];
  id: string;
  direction: -1 | 1;
}): boolean {
  return dashboardWidgetMoveTarget(args) >= 0;
}

export function isDashboardWidgetVisible({
  id,
  hidden,
  data,
  dashboard,
}: {
  id: string;
  hidden: string[];
  data: BootstrapPayload;
  dashboard: DashboardData;
}): boolean {
  const widget = dashboardWidgetDefinition(id);
  if (!widget) return false;
  if (!widget.available({data, bootstrap: dashboard})) return false;
  return !hidden.includes(id) || !widget.hideable;
}
