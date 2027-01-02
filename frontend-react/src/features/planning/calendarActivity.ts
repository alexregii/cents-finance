import type {CalendarSubscription, PlanningCalendarItem, PlanningCalendarPayload, RecurringRule} from "../../shared/model/planning";

export type CalendarFilter = "all" | "subscriptions" | "recurring";

export function annualCostLabel(subscriptions: readonly CalendarSubscription[]) {
  // Older calendars carry the amount without its source. The review list is capped.
  if (!subscriptions.length || subscriptions.some(item => typeof item.annual_cost_confirmed !== "boolean")) {
    return "planning.sub.annualCost";
  }
  if (subscriptions.every(item => item.annual_cost_confirmed)) return "planning.sub.confirmedAnnual";
  return subscriptions.some(item => item.annual_cost_confirmed) ? "planning.sub.annualMixed" : "planning.sub.annualEstimate";
}

function total(items: PlanningCalendarItem[], kind: string) {
  return items.reduce((sum, item) => item.kind === kind && !item.is_transfer
    ? sum + Math.round(item.amount * 100) : sum, 0) / 100;
}

export function calendarActivity(
  calendar: PlanningCalendarPayload, subscriptions: CalendarSubscription[], filter: CalendarFilter,
  recurring: RecurringRule[] = [],
) {
  const categories = new Map(recurring.map(rule => [rule.id, rule.category]));
  const charges = new Set(subscriptions.flatMap(s => s.transaction_ids));
  const rules = new Set(subscriptions.flatMap(s => s.rule_ids));
  const changed = new Map(subscriptions.flatMap(s => s.changed_id ? [[s.changed_id, s.previous_median] as const] : []));
  const subscription = (item: PlanningCalendarItem) => item.kind === "expense" && !item.is_transfer &&
    (charges.has(item.id) || (item.rule_id != null && rules.has(item.rule_id)));
  const matches = (item: PlanningCalendarItem) => filter === "subscriptions" ? subscription(item)
    : !item.is_transfer && (item.rule_id != null || item.state === "forecast");
  const days = calendar.days.map(day => {
    const confirmed = filter === "all" ? day.confirmed : day.confirmed.filter(matches);
    const forecast = (filter === "all" ? day.forecast : day.forecast.filter(matches))
      .map(item => item.rule_id == null ? item : {...item, category: categories.get(item.rule_id)});
    const items = [...confirmed, ...forecast];
    const services = items.filter(item => subscription(item) || item.rule_id != null || item.state === "forecast");
    return {...day, confirmed, forecast, services,
      income: filter === "all" ? day.income : total(items, "income"),
      expense: filter === "all" ? day.expense : total(items, "expense")};
  });
  const month = days.filter(day => day.in_month);
  const pending = month.flatMap(day => day.forecast).filter(item => item.kind === "expense" && !item.is_transfer);
  const payments = month.flatMap(day => day.confirmed).filter(item => item.kind === "expense" && !item.is_transfer);
  return {
    days, changed, pending, payments,
    paid: total(payments, "expense"),
    due: total(pending, "expense"),
    annual: subscriptions.reduce((sum, s) => sum + Math.round(s.annual_cost * 100), 0) / 100,
  };
}
