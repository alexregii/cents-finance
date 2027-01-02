import type {MouseEvent} from "react";
import {Activity, CircleAlert} from "lucide-react";
import {formatDate} from "../../../format";
import type {DashboardData} from "../../../shared/model/dashboard";
import {CardAction, NoticeTile, type NoticeTone} from "../../../ui/controls/Button";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import type {DashboardDecision} from "../dashboardDecisionQueue";
import {t, useI18n} from "../../../shared/i18n/catalog";

const priorityLabel = (priority?: number): {label: string; tone: NoticeTone} | null =>
  priority == null ? null : priority <= 5 ? {label: t("dashboard.priorityCritical"), tone: "critical"} : priority <= 20 ? {label: t("dashboard.priorityHigh"), tone: "high"} : {label: t("dashboard.priorityNormal"), tone: "default"};

export function DashboardAgenda({desktop, decisions, attentionTitle, hidden, recurring, onOpenAccounts, onOpenTransactions, onOpenPlanning, onOpenReview}: {
  desktop: boolean;
  decisions: DashboardDecision[];
  attentionTitle?: string;
  hidden: string[];
  recurring: DashboardData["recurring_next"];
  onOpenAccounts: () => void;
  onOpenTransactions: (href?: string) => void;
  onOpenPlanning: () => void;
  onOpenReview: () => void;
}) {
  const {t: tr} = useI18n();
  if (!decisions.length && !recurring) return null;
  const showDetail = (id: string) => !(id === "budget-risk" && hidden.includes("budget_risk")
    || id === "pending-refunds" && hidden.includes("refunds"));
  const decisionAction = (decision: DashboardDecision, index: number) => {
    const priority = priorityLabel(decision.priority);
    const Icon = priority ? CircleAlert : Activity;
    const label = `dashboard-notice-${index}`;
    const shared = {
      stamp: <Icon aria-hidden="true" />,
      stampTitle: priority ? tr("dashboard.priorityLabel", {label: priority.label}) : undefined,
      tone: priority?.tone ?? "default",
      title: decision.title,
      detail: showDetail(decision.id) ? decision.detail : undefined,
      srNote: priority ? tr("dashboard.priorityLabel", {label: priority.label}) : undefined,
      copyId: label,
      "data-history-focus": desktop ? `dashboard-alert-${decision.id.startsWith("signal-") ? index : decision.id}` : undefined,
      "aria-describedby": label,
      "aria-label": decision.actionLabel,
    };
    if (decision.href) {
      const open = (event: MouseEvent<HTMLAnchorElement>) => {
        if (decision.action !== "transactions" || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpenTransactions(decision.href);
      };
      return <NoticeTile {...shared} href={decision.href} onClick={open} />;
    }
    const onClick = decision.action === "review" ? onOpenReview : decision.action === "planning" ? onOpenPlanning
      : decision.action === "accounts" ? onOpenAccounts : () => onOpenTransactions();
    return <NoticeTile {...shared} onClick={onClick} />;
  };

  return <aside className="dashboard-agenda" aria-label={tr("dashboard.agendaLabel")}>
    {decisions.length > 0 && <section aria-labelledby="dashboard-alerts-title">
      <h2 id="dashboard-alerts-title">{attentionTitle ?? tr("dashboard.attentionTitle")}</h2>
      <ol className="dashboard-decision-queue dashboard-surface">
        {decisions.map((decision, index) => <li key={`${decision.id}:${decision.href ?? ""}`}>
          {decisionAction(decision, index)}
        </li>)}
      </ol>
    </section>}
    {recurring && <section className="dashboard-reminders dashboard-surface" aria-labelledby="dashboard-reminders-title">
      <div className="dashboard-reminders-body">
        <h2 id="dashboard-reminders-title">{tr("dashboard.remindersTitle")}</h2>
        <div className="dashboard-reminder-detail">
          <strong>{recurring.name}</strong>
          <MoneyAmount value={recurring.amount} label={recurring.name} />
          <span>{formatDate(recurring.date)} · {recurring.account}</span>
        </div>
      </div>
      <CardAction data-history-focus={desktop ? "dashboard-recurring" : undefined} href={`/?tab=planning&plan_month=${recurring.date.slice(0, 7)}#planning-occurrences`}>
        {tr("dashboard.viewForecast")}
      </CardAction>
    </section>}
  </aside>;
}
