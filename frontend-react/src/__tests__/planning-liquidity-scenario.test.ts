import {describe, expect, it} from "vitest";
import type {LiquidityAccountForecast, LiquidityCashflow, LiquidityDailyPoint} from "../shared/model/planning";
import {prepareLiquidityScenario, topLiquidityCauses} from "../features/planning/liquidityScenario";

const flow = (sourceId: number, date: string, kind: LiquidityCashflow["kind"], state: LiquidityCashflow["state"], amount: number): LiquidityCashflow => ({
  source_id: sourceId,
  account_id: 1,
  date,
  kind,
  state,
  amount,
  signed_amount: kind === "expense" || kind === "transfer_out" ? -amount : amount,
  description: `Flujo ${sourceId}`,
  origin: state === "confirmed" ? "manual" : "recurring",
  transfer_group: "",
});

const day = (date: string, opening: number, confirmed: LiquidityCashflow[], forecast: LiquidityCashflow[]): LiquidityDailyPoint => ({
  date,
  opening_balance: opening,
  closing_balance: opening + confirmed.reduce((total, item) => total + item.signed_amount, 0) + forecast.reduce((total, item) => total + item.signed_amount, 0),
  confirmed_net_cashflow: confirmed.reduce((total, item) => total + item.signed_amount, 0),
  forecast_net_cashflow: forecast.reduce((total, item) => total + item.signed_amount, 0),
  confirmed_income: 0,
  confirmed_expense: 0,
  confirmed_transfer_net: 0,
  forecast_income: forecast.filter((item) => item.kind === "income").reduce((total, item) => total + item.amount, 0),
  forecast_expense: forecast.filter((item) => item.kind === "expense").reduce((total, item) => total + item.amount, 0),
  forecast_transfer_net: 0,
  cashflows: [...confirmed, ...forecast],
});

const knownAccount = (): LiquidityAccountForecast => {
  const rent = flow(3, "2026-10-24", "expense", "confirmed", 60);
  const salary = flow(4, "2026-10-23", "income", "forecast", 100);
  const dailyExpense = flow(5, "2026-10-23", "expense", "forecast", 30);
  return {
    account_id: 1,
    name: "Principal",
    status: "known",
    starting_balance: 130,
    provenance: {kind: "ledger", cut_date: "2026-10-22"},
    unknown_reasons: [],
    starting_adjustments: [
      flow(1, "2026-10-22", "income", "forecast_before_start", 50),
      flow(2, "2026-10-22", "expense", "forecast_before_start", 20),
    ],
    minimum_balance: 70,
    minimum_date: "2026-10-24",
    first_deficit_date: null,
    daily_series: [
      day("2026-10-23", 130, [], [salary, dailyExpense]),
      day("2026-10-24", 200, [rent], []),
    ],
  };
};

describe("liquidity forecast scenarios", () => {
  it("carries cents through confirmed transfers and keeps the first day of a tied minimum", () => {
    const account = knownAccount();
    const initial = "2026-10-23";
    const next = "2026-10-24";
    const transfer = flow(6, initial, "transfer_out", "confirmed", 0.30);
    const salary = flow(7, initial, "income", "confirmed", 0.10);
    const forecast = flow(8, initial, "income", "forecast", 0.20);
    const expense = flow(9, initial, "expense", "forecast", 0.01);
    account.starting_balance = 0.20;
    account.starting_adjustments = [];
    account.daily_series = [day(initial, 0.20, [transfer, salary], [forecast, expense]), day(next, 0.19, [], [])];
    const conservative = prepareLiquidityScenario(account, "conservador");
    expect(conservative.daily_series[0]).toMatchObject({
      opening_balance: 0.20, closing_balance: -0.01, forecast_income: 0, cashflows: [transfer, salary, expense],
    });
    expect(conservative.daily_series[1]).toMatchObject({opening_balance: -0.01, closing_balance: -0.01});
    expect(conservative).toMatchObject({first_deficit_date: initial, minimum_date: initial, minimum_balance: -0.01});
    expect(account.daily_series[0].cashflows).toContain(forecast);
    expect(topLiquidityCauses(conservative)).toEqual([transfer, expense]);
  });

  it("counts a duplicate charge only once and ignores later charges after an opening deficit", () => {
    const account = knownAccount();
    account.starting_balance = 40;
    const charge = account.starting_adjustments[1];
    account.daily_series[0].cashflows.push({...charge});
    const conservative = prepareLiquidityScenario(account, "conservador");
    expect(conservative).toMatchObject({starting_balance: -10, first_deficit_date: "2026-10-23", minimum_date: "2026-10-24"});
    expect(topLiquidityCauses(conservative).map((item) => item.source_id)).toEqual([5, 2]);
  });

  it("handles conservador projected-income removal, unchanged base, and unknown balances", () => {
    const conservador = prepareLiquidityScenario(knownAccount(), "conservador");
    expect(conservador.starting_balance).toBe(80);
    expect(conservador.starting_adjustments.map(({source_id}) => source_id)).toEqual([2]);
    expect(conservador.daily_series[0]).toMatchObject({
      opening_balance: 80,
      forecast_income: 0,
      forecast_expense: 30,
      forecast_net_cashflow: -30,
      closing_balance: 50,
    });
    expect(conservador.first_deficit_date).toBe("2026-10-24");
    expect(conservador.minimum_balance).toBe(-10);
    expect(conservador.minimum_date).toBe("2026-10-24");
    expect(conservador.daily_series[0].cashflows.map(({source_id}) => source_id)).toEqual([5]);
    expect(topLiquidityCauses(conservador).map(({source_id}) => source_id)).toEqual([3, 5, 2]);

    const baseAccount = knownAccount();
    expect(prepareLiquidityScenario(baseAccount, "base")).toBe(baseAccount);

    const unknownAccount = {...knownAccount(), status: "unknown" as const, starting_balance: null, minimum_balance: null, first_deficit_date: null};
    const unknownResult = prepareLiquidityScenario(unknownAccount, "conservador");
    expect(unknownResult.status).toBe("unknown");
    expect(unknownResult.starting_balance).toBeNull();
    expect(unknownResult.minimum_balance).toBeNull();
    expect(unknownResult.first_deficit_date).toBeNull();
  });
});
