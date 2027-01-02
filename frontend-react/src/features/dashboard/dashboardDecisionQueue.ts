import {areAmountsPrivate, euro, formatDate} from "../../format";
import {t} from "../../shared/i18n/catalog";
import type {BootstrapPayload} from "../../shared/model/bootstrap";
import {dashboardData} from "./dashboardModel";

export type DashboardDecision = {
  id: string;
  title: string;
  detail: string;
  actionLabel: string;
  action: "accounts" | "review" | "planning" | "transactions";
  href?: string;
  priority?: number;
};

// This is deliberately independent from DashboardWidgetRegistry. The registry
// owns presentation and personalization; this queue owns operational priority
// and actions. A hidden widget therefore cannot silence a financial alert.

const attentionSignalDetail = (signal: BootstrapPayload["signals"][number]) => {
  switch (signal.detail.kind) {
    case "projection_vs_median":
      return t("dashboard.signal.projection", {projected: euro(signal.detail.projected), baseline: euro(signal.detail.baseline)});
    case "above_historical_median":
      return t("dashboard.signal.aboveMedian", {baseline: euro(signal.detail.baseline)});
    case "previous_median":
      return t("dashboard.signal.previousMedian", {
        latest: euro(signal.detail.latest_amount),
        date: formatDate(signal.detail.date),
        baseline: euro(signal.detail.baseline),
      });
    case "text":
      return signal.detail.text;
  }
};

function queueActionLabel(id: string): string | undefined {
  switch (id) {
    case "bank:connection": return t("dashboard.queue.bankConnection");
    case "bank:pending": return t("dashboard.queue.bankPending");
    case "csv:pending": return t("dashboard.queue.csvPending");
    case "duplicates:pending": return t("dashboard.queue.duplicatesPending");
    case "transactions:uncategorized": return t("dashboard.queue.uncategorized");
    case "recurring:expired": return t("dashboard.queue.recurringExpired");
    default: return undefined;
  }
}

function decisionActionForHref(href: string): Pick<DashboardDecision, "action" | "actionLabel"> {
  const tab = new URL(href, window.location.origin).searchParams.get("tab");
  if (tab === "accounts") return {action: tab, actionLabel: t("dashboard.queue.bankConnection")};
  if (tab === "transactions") return {action: tab, actionLabel: t("nav.viewTransactions")};
  if (tab === "planning") return {action: tab, actionLabel: t("dashboard.queue.openPlan")};
  return {action: "review", actionLabel: t("dashboard.queue.openReview")};
}

export const marginHref = (start: string) => `/?tab=planning&plan_month=${start.slice(0, 7)}#planning-margin-title`;

export function buildDashboardDecisionQueue(data: BootstrapPayload, privateAmounts = areAmountsPrivate(), desktop = false): DashboardDecision[] {
  // The review queue replaces the bank and import summaries, not the
  // separately ranked spending signals or planning notices.
  const dashboard = dashboardData(data);
  const decisions: DashboardDecision[] = (data.review_queue ?? []).map((item) => {
    const {action, actionLabel} = decisionActionForHref(item.href);
    return {...item, action, actionLabel: queueActionLabel(item.id) ?? actionLabel};
  });
  const hasQueue = decisions.length > 0;

  if (!hasQueue && dashboard.bank_errors.length) {
    decisions.push({
      id: "bank-errors",
      title: dashboard.bank_errors.length === 1
        ? t("dashboard.queue.bankErrorOne")
        : t("dashboard.queue.bankErrorMany", {count: dashboard.bank_errors.length}),
      detail: dashboard.bank_errors.length === 1 ? dashboard.bank_errors[0].bank_name : t("dashboard.queue.bankErrors"),
      actionLabel: t("dashboard.queue.bankConnection"),
      action: "accounts",
      href: "/?tab=accounts#bank-connections",
    });
  }

  if (!hasQueue && data.review.has_pending_review) {
    const count = data.review.total_pending_count;
    decisions.push({
      id: "pending-review",
      title: count ? t(count === 1 ? "dashboard.queue.pendingTxOne" : "dashboard.queue.pendingTxMany", {count}) : t("dashboard.queue.pendingTxMultiple"),
      detail: t("dashboard.queue.pendingInReview"),
      actionLabel: t("dashboard.queue.openReview"),
      action: "review",
      href: data.review.bank_pending_count && !data.review.csv_pending_count ? "/?tab=review&focus=bank-review"
        : data.review.csv_pending_count && !data.review.bank_pending_count ? "/?tab=review&focus=csv-review"
          : "/?tab=review&focus=review-attention",
    });
  }

  for (const task of dashboard.priority_tasks) {
    if (["bank-error", "bank-review", "csv", "budget"].includes(task.id)) continue;
    const href = task.id === "recurring" ? "/?tab=planning#planning-occurrences"
      : task.id === "safe-spend" ? marginHref(data.metrics.start) : task.url;
    decisions.push({
      id: `priority-${task.id}`,
      title: task.label,
      detail: t(task.count === 1 ? "dashboard.queue.pendingOne" : "dashboard.queue.pendingMany", {count: task.count}),
      ...decisionActionForHref(href),
      href,
    });
  }

  if (dashboard.budget_risk?.pace === "high") {
    const risk = dashboard.budget_risk;
    const exceeded = risk.actual_percent > 100;
    decisions.push({
      id: "budget-risk",
      title: t("dashboard.queue.budgetRiskTitle", {category: risk.category.display_name}),
      detail: privateAmounts
        ? t("dashboard.queue.budgetHidden")
        : t(exceeded ? "dashboard.queue.budgetExceeded" : "dashboard.queue.budgetRiskDetail", {
          spent: euro(risk.spent), limit: euro(risk.limit),
          percent: Math.round(exceeded ? risk.actual_percent : risk.projected_percent),
        }),
      actionLabel: t("dashboard.queue.reviewBudget"),
      action: "planning",
      href: desktop ? `/?tab=planning&plan_month=${data.metrics.start.slice(0, 7)}#planning-budget-${risk.id}` : "/?tab=planning#planning-budgets",
    });
  }

  if (dashboard.refunds.length) {
    const refund = dashboard.refunds[0];
    decisions.push({
      id: "pending-refunds",
      title: dashboard.refunds.length === 1 ? t("dashboard.queue.refundOne") : t("dashboard.queue.refundMany", {count: dashboard.refunds.length}),
      detail: dashboard.refunds.length === 1 && !privateAmounts ? `${refund.description} · ${euro(refund.amount)}` : t("dashboard.queue.pendingInTx"),
      actionLabel: t("nav.viewTransactions"),
      action: "transactions",
      href: refund.url,
    });
  }

  for (const signal of data.signals ?? []) {
    const historyLabel = signal.detail.kind === "previous_median" ? t("dashboard.queue.subHistory")
      : signal.value_kind === "text" ? t("dashboard.queue.chargeHistory") : null;
    const target = new URL(signal.url, window.location.origin);
    if (!historyLabel && !["month", "date_from", "date_to"].some((key) => target.searchParams.has(key))) {
      target.searchParams.set("month", data.metrics.start.slice(0, 7));
    }
    const href = `${target.pathname}${target.search}${target.hash}`;
    const id = `signal-${signal.title}-${signal.label}`;
    if (decisions.some((decision) => decision.id === id && decision.href === href)) continue;
    decisions.push({
      id,
      title: `${signal.title}: ${signal.label}`,
      detail: privateAmounts ? t("dashboard.queue.viewDetail") : attentionSignalDetail(signal),
      actionLabel: historyLabel || t("nav.viewTransactions"),
      action: "transactions",
      href,
    });
  }

  return decisions;
}
