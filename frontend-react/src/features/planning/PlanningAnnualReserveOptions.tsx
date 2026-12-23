import {annualDueDate} from "./planningDates";
import {euro, formatDate, maskedEuro} from "../../format";
import {t, useI18n} from "../../shared/i18n/catalog";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import type {PlanningPayload, SavingsObjective} from "../../shared/model/planning";
import {usePlanningPage} from "./usePlanningPage";
import {Button, TextButton} from "../../ui/controls/Button";

type Props = {
  rules: PlanningPayload["rules"];
  objectives: SavingsObjective[];
  pending: number | "goal" | null;
  onPrepare: (ruleId: number, triggerButton: HTMLButtonElement) => void;
};

export function annualReserveDescription(reserve: NonNullable<SavingsObjective["annual_reserve"]>, privateAmounts: boolean) {
  const amount = privateAmounts ? () => maskedEuro : euro;
  if (reserve.status === "active") {
    if (reserve.remaining_amount <= 0 || reserve.monthly_amount === 0) {
      return t("planning.reserve.covered", {date: formatDate(reserve.due_date)});
    }
    const remaining = t("planning.reserve.remaining", {amount: amount(reserve.remaining_amount), date: formatDate(reserve.due_date)});
    if (reserve.monthly_amount === null || reserve.months_remaining === null) return remaining;
    const period = reserve.months_remaining === 1 ? t("planning.reserve.oneMonth") : t("planning.reserve.manyMonths", {count: reserve.months_remaining});
    return t("planning.reserve.suggested", {amount: amount(reserve.monthly_amount), period, remaining});
  }
  if (reserve.status === "overdue") return t("planning.reserve.overdue", {amount: amount(reserve.remaining_amount)});
  if (reserve.status === "paused") return t("planning.reserve.paused");
  if (reserve.status === "suspended") return t("planning.reserve.suspended");
  if (reserve.status === "archived") return t("planning.reserve.archived");
  return t("planning.reserve.none");
}

export function PlanningAnnualReserveOptions({rules, objectives, pending, onPrepare}: Props) {
  const {t} = useI18n();
  const linkedRuleIds = new Set(objectives.map((item) => item.recurring_rule_id));
  const annualRules = rules.filter((rule) => rule.active && rule.kind === "expense" && rule.frequency === "yearly" && !linkedRuleIds.has(rule.id));
  const {visible, more, showMore} = usePlanningPage(annualRules, 3, (rule) => `planning-prepare-${rule.id}`);
  if (!annualRules.length) return null;

  return <section className="planning-annual-reserve-options" aria-labelledby="planning-annual-reserve-title">
    <h3 id="planning-annual-reserve-title">{t("planning.reserve.title")}</h3>
    <p className="planning-objective-note">{t("planning.reserve.note")}</p>
    <ul className="planning-annual-reserves">
      {visible.map((rule) => <li key={rule.id}>
        <strong>{rule.name}</strong><span className="money"><MoneyAmount value={rule.amount} animated={false} tone="inherit" /></span>
        <small>{t("planning.reserve.meta", {account: rule.account.name, date: annualDueDate(rule)})}</small>
        <Button id={`planning-prepare-${rule.id}`} variant="secondary" aria-disabled={pending !== null || undefined} aria-busy={pending === rule.id || undefined} onClick={(event) => onPrepare(rule.id, event.currentTarget)}>
          {pending === rule.id ? t("planning.reserve.preparing") : t("planning.reserve.prepare")}
        </Button>
      </li>)}
    </ul>
    {more > 0 && <TextButton onClick={showMore}>{t("planning.reserve.seeMore", {count: more})}</TextButton>}
  </section>;
}
