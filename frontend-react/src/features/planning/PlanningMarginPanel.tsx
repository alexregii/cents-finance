import {useDesktop} from "../../shared/hooks/useDesktop";
import type {ReactNode} from "react";
import {AlertTriangle, ArrowUpRight, CircleAlert} from "lucide-react";
import {useI18n} from "../../shared/i18n/catalog";
import type {PlanningPayload} from "../../shared/model/planning";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {usePrivateAmounts} from "./PlanningAmounts";

const marginItems = [
  ["confirmed_expense", "planning.margin.confirmedExpense"],
  ["pending_recurring", "planning.margin.pendingRecurring"],
  ["savings_goal", "planning.goal.title"],
  ["available", "planning.margin.available"],
] as const;

export function useMarginDecisions(planning?: PlanningPayload) {
  const {t} = useI18n();
  if (!planning) return [];
  const overdue = planning.occurrences.filter((item) => item.due_date < planning.period.as_of);
  const exceeded = planning.budget_progress.filter((item) => item.actual_percent > 100);
  const overPace = planning.budget_progress.filter((item) => item.actual_percent <= 100 && item.projected_percent > 100);
  return [
    ...(overdue.length ? [{title: t(overdue.length === 1 ? "planning.margin.overdueOne" : "planning.margin.overdueMany", {count: overdue.length}), href: "#planning-occurrences", action: t("planning.margin.reviewOccurrences")}] : []),
    ...(exceeded.length ? [{exceeded: true, title: t(exceeded.length === 1 ? "planning.margin.exceededOne" : "planning.margin.exceededMany", {count: exceeded.length}), href: "#planning-budgets", action: t("planning.margin.reviewBudgets")}] : []),
    ...(overPace.length ? [{title: t(overPace.length === 1 ? "planning.margin.overPaceOne" : "planning.margin.overPaceMany", {count: overPace.length}), href: "#planning-budgets", action: t("planning.margin.reviewBudgets")}] : []),
  ];
}

export function PlanningMarginPanel({planning, monthControl, periodNote, inSheet}: {
  inSheet?: boolean;
  planning: PlanningPayload;
  monthControl?: ReactNode;
  periodNote?: ReactNode;
}) {
  const {t} = useI18n();
  const {margin} = planning;
  const privateAmounts = usePrivateAmounts();
  const longAmount = !privateAmounts && Math.abs(margin.available) >= 100_000;
  // A deficit or a refund cannot be represented as shares of expected income.
  const showBar = !privateAmounts && margin.expected_income > 0 && marginItems.every(([key]) => margin[key] >= 0);
  const desktop = useDesktop();
  const warnings = useMarginDecisions(planning);
  // When booked expenses alone exceed income, reducing the savings goal cannot cover the gap.
  const overspend = desktop && margin.available < 0 && margin.confirmed_expense > margin.expected_income
    ? warnings.find(item => "exceeded" in item) : undefined;
  const decisions = overspend ? warnings.filter(item => item !== overspend) : warnings;
  const shortfall = overspend ? {...overspend, detail: ""} : margin.pending_recurring > 0 && planning.rules.length
    ? {detail: "", href: "#planning-recurring-rules", action: t("planning.margin.reviewRecurring")}
    : margin.savings_goal > 0
      ? {detail: "", href: "#planning-savings-goal", action: t("planning.margin.reviewSavingsGoal")}
      : {detail: t("planning.margin.expenseExceedsIncome"), href: "", action: ""};

  return (
    <section aria-label={t("planning.margin.title")} className="planning-margin-panel">
      <div className={`planning-margin-card${margin.available < 0 ? " has-alert" : ""}`}>
        {!inSheet && <div className="planning-margin-lead">
          <h2 id="planning-margin-title" tabIndex={-1}>{t("planning.margin.title")}</h2>
          <strong className={`money${margin.available < 0 ? " negative" : ""}`}
            data-long-amount={longAmount || undefined}>
            <MoneyAmount value={margin.available} tone="inherit" animated={false} separateDecimals />
          </strong>
          {monthControl}
        </div>}
        {showBar && <div className="planning-margin-bar" aria-hidden="true">
          {marginItems.map(([key]) => margin[key] > 0 &&
            <span key={key} data-item={key} style={{flexGrow: margin[key] * 100}} />)}
        </div>}
        <dl className="planning-margin-breakdown">
          <div>
            <dt>{t("planning.margin.expectedIncome")}<span className="sr-only">{t("planning.margin.includingPending")}</span></dt>
            <dd className="money"><MoneyAmount value={margin.expected_income} tone="inherit" animated={false} /></dd>
          </div>
          {marginItems.map(([key, labelKey]) => <div data-item={key} key={key}>
            <dt>{t(labelKey)}</dt>
            <dd className="money">
              <MoneyAmount value={key === "available" || !margin[key] ? margin[key] : -margin[key]} tone="inherit" animated={false} />
            </dd>
          </div>)}
        </dl>
        {margin.available < 0 && (shortfall.href ? (
          <a className="planning-margin-alert" href={shortfall.href} aria-label={overspend ? overspend.title + " · " + shortfall.action : shortfall.action}>
            <span className="planning-margin-alert__label">
              <CircleAlert aria-hidden="true" />{overspend?.title ?? t("planning.margin.negative")}
            </span>
            <span className="planning-margin-alert__action" aria-hidden="true">
              {shortfall.action}<ArrowUpRight />
            </span>
          </a>
        ) : (
          <div className="planning-margin-alert planning-margin-alert--static">
            <CircleAlert aria-hidden="true" /><span>{shortfall.detail}</span>
          </div>
        ))}
      </div>
      {periodNote && <div className="planning-margin-details">{periodNote}</div>}
      {decisions.length ? <section className="planning-decisions-section" aria-label={t("planning.margin.attention")}>
        <ol className="planning-decision-list">{decisions.map((decision, index) => {
          const copyId = `planning-decision-${index}`;
          return <li key={decision.title}>
            <a className="planning-decision-row" href={decision.href} aria-label={decision.action} aria-describedby={copyId}>
              <AlertTriangle className="planning-decision-icon" aria-hidden="true" />
              <span id={copyId} className="planning-decision-title">{decision.title}</span>
              <ArrowUpRight className="planning-decision-arrow" aria-hidden="true" />
            </a>
          </li>;
        })}</ol>
      </section> : null}
    </section>
  );
}
