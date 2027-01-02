import {Pause, Pencil, Play, SkipForward} from "lucide-react";
import {currency, formatDate} from "../../format";
import {useI18n} from "../../shared/i18n/catalog";
import {transactionIntentHref} from "../../shared/lib/transactionIntent";
import type {PlanningCalendarItem, PlanningPayload} from "../../shared/model/planning";
import {Button, TextLink} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {annualCostLabel} from "./calendarActivity";
import {CalendarTotal, formatCalendarPayment, PaymentIcon} from "./CalendarPayments";
import type {ComposerRequest} from "./PlanningForms";
import type {CalendarActions} from "./PlanningResults";

export function CalendarPaymentSheet({item, planning, code, actions, onEdit, onClose, keepOnNavigate}: {
  item: PlanningCalendarItem;
  planning: PlanningPayload;
  code: string;
  actions?: CalendarActions;
  onEdit?: (request: ComposerRequest) => void;
  onClose: () => void;
  keepOnNavigate?: boolean;
}) {
  const {t} = useI18n();
  const confirmed = item.state === "confirmed";
  const {direction, value} = formatCalendarPayment(item, code);
  const rule = planning.rules.find(rule => rule.id === item.rule_id);
  const occurrence = !confirmed && planning.occurrences.find(o => o.rule.id === item.rule_id && o.due_date === item.date);
  const subscription = planning.calendar_subscriptions?.find(s => s.transaction_ids.includes(item.id) ||
    (item.rule_id != null && s.rule_ids.includes(item.rule_id)));
  // The review list is capped. A tracked rule can still open its history using
  // the ledger's subscription matcher and the rule's account.
  const history = subscription && rule
    ? transactionIntentHref({account: rule.account.id, exact_description: item.description,
        kind: "expense", analytics: "included", match_subscription: 1})
    : undefined;
  const state = confirmed ? "planning.cal.confirmed" : item.date < planning.period.as_of ? "planning.cal.verify" : "planning.cal.forecast";
  return <ActionSheet title={item.description} icon={<PaymentIcon item={item} />} onClose={onClose}>
    <dl className="planning-calendar-totals">
      <div><dt>{direction || formatDate(item.date) + " · " + t(state)}</dt><CalendarTotal value={value} /></div>
      <div><dt>{t("planning.forms.account")}</dt><dd>{item.account}</dd></div>
      {direction && <div><dt>{formatDate(item.date)}</dt><dd>{t(state)}</dd></div>}
      {subscription && <div><dt>{t(annualCostLabel([subscription]))}</dt><CalendarTotal value={currency(subscription.annual_cost, code)} /></div>}
    </dl>
    {subscription?.changed_id === item.id && <p>{t("planning.cal.different", {amount: currency(subscription.previous_median, code)})}</p>}
    <div className="planning-payment-actions">
      {occurrence && <Button variant="secondary" disabled={!actions} onClick={() => {
        onClose();
        actions?.skip(occurrence.id, occurrence.rule.name);
      }}><SkipForward aria-hidden="true" />{t(item.kind === "expense" ? "planning.cal.skip" : "planning.occurrences.skip")}</Button>}
      {rule && onEdit && <Button variant="secondary" disabled={!actions} onClick={() => {
        onClose();
        onEdit({kind: "recurring", edit: rule});
      }}><Pencil aria-hidden="true" />{t("planning.forms.editRecurring")}</Button>}
      {rule && rule.lifecycle !== "expired" && <Button variant="secondary" disabled={!actions} onClick={() => {
        onClose();
        actions?.toggle(rule.id, !rule.active);
      }}>{rule.active ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
        {t(rule.active ? "planning.rules.pause" : "planning.rules.reactivate")}</Button>}
      {(history || confirmed) && <TextLink href={history ?? transactionIntentHref({date_from: item.date, date_to: item.date})}
        data-history-focus={keepOnNavigate ? "planning-payment" : undefined} onClick={keepOnNavigate ? undefined : onClose}>{t("nav.viewTransactions")}</TextLink>}
    </div>
  </ActionSheet>;
}
