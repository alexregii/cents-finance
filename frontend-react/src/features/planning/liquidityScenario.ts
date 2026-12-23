import type {LiquidityAccountForecast, LiquidityCashflow, LiquidityDailyPoint} from "../../shared/model/planning";

export type LiquidityScenario = "base" | "conservador";

const cents = (value: number) => Math.round(value * 100);
const hasBalance = (value: number | null): value is number => Number.isFinite(value);
export const flowKey = (flow: LiquidityCashflow) => `${flow.state}:${flow.source_id}:${flow.date}:${flow.kind}`;

function withoutProjectedIncome(flows: LiquidityCashflow[]) {
  let excluded = 0;
  const cashflows: LiquidityCashflow[] = [];
  for (const flow of flows) {
    if (flow.state !== "confirmed" && flow.kind === "income") excluded += cents(flow.signed_amount);
    else cashflows.push(flow);
  }
  return {excluded, cashflows};
}

export function prepareLiquidityScenario(account: LiquidityAccountForecast, scenario: LiquidityScenario): LiquidityAccountForecast {
  if (account.status === "unknown") return account;
  // A missing cut or close is not evidence of a zero balance, even in the base case.
  if (!hasBalance(account.starting_balance) || !hasBalance(account.minimum_balance)
    || account.daily_series.some((day) => !hasBalance(day.closing_balance))) {
    return {...account, status: "unknown", minimum_balance: null, minimum_date: null, first_deficit_date: null, daily_series: []};
  }
  if (scenario === "base") return account;

  // Carry cents from one close to the next opening, including flows before the range.
  const initial = withoutProjectedIncome(account.starting_adjustments);
  const start = cents(account.starting_balance) - initial.excluded;
  let balance = start;
  let minimum = start;
  let minimumDate = account.daily_series[0]?.date ?? null;
  let firstDeficitDate = start < 0 ? minimumDate : null;

  const dailySeries = account.daily_series.map((day): LiquidityDailyPoint => {
    const {excluded, cashflows} = withoutProjectedIncome(day.cashflows);
    const forecastNet = cents(day.forecast_net_cashflow) - excluded;
    const opening = balance;
    balance += cents(day.confirmed_net_cashflow) + forecastNet;
    if (balance < minimum) {
      minimum = balance;
      minimumDate = day.date;
    }
    if (balance < 0) firstDeficitDate ??= day.date;
    return {
      ...day, cashflows,
      opening_balance: opening / 100,
      closing_balance: balance / 100,
      forecast_net_cashflow: forecastNet / 100,
      forecast_income: (cents(day.forecast_income) - excluded) / 100,
    };
  });

  return {
    ...account,
    starting_balance: start / 100,
    starting_adjustments: initial.cashflows,
    minimum_balance: minimum / 100,
    minimum_date: minimumDate,
    first_deficit_date: firstDeficitDate,
    daily_series: dailySeries,
  };
}

export function topLiquidityCauses(account: LiquidityAccountForecast): LiquidityCashflow[] {
  const cutoff = account.first_deficit_date ?? account.minimum_date;
  if (account.status !== "known" || !cutoff) return [];
  const charges = new Map<string, LiquidityCashflow>();
  const collect = (flow: LiquidityCashflow) => {
    if (flow.signed_amount >= 0) return;
    const key = flowKey(flow);
    if (!charges.has(key)) charges.set(key, flow);
  };
  account.starting_adjustments.forEach(collect);
  for (const day of account.daily_series) {
    if (day.date <= cutoff) day.cashflows.forEach(collect);
  }
  return [...charges.values()].sort((left, right) => cents(left.signed_amount) - cents(right.signed_amount)).slice(0, 3);
}
