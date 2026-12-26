import {beforeEach, describe, expect, it} from "vitest";
import type {TransactionUrlFilters} from "../features/transactions/transactionModel";
import {
  SAVED_TRANSACTION_VIEWS_KEY,
  readSavedTransactionViews,
  resolveSavedTransactionView,
  savedTransactionViewFilters,
  writeSavedTransactionViews,
  type SavedTransactionView,
} from "../features/transactions/savedTransactionViews";

const filters: TransactionUrlFilters = {
  query: "supermercado",
  month: "2026-10",
  dateFrom: "",
  dateTo: "",
  kind: "expense",
  account: "4",
  category: "8",
  categoryFamily: "",
  source: "enable_banking",
  analytics: "included",
  statisticsAttribution: "",
  page: 3,
};

describe("saved transaction views", () => {
  beforeEach(() => window.localStorage.clear());

  it("persists filter criteria without ledger data, resolves fixed/current-month modes, and ignores invalid envelopes", () => {
    const view: SavedTransactionView = {
      id: "monthly-bank-review",
      name: "Revisar gastos bancarios",
      filters: savedTransactionViewFilters(filters),
      dateMode: "fixed",
    };
    expect(writeSavedTransactionViews([view])).toBe(true);
    const raw = window.localStorage.getItem(SAVED_TRANSACTION_VIEWS_KEY)!;
    const parsed = JSON.parse(raw);
    expect(parsed).toEqual({version: 1, views: [view]});
    expect(raw).not.toMatch(/"amount"|"total"|"ledger"|"results"/i);
    expect(view.filters).not.toHaveProperty("page");
    expect(readSavedTransactionViews()).toEqual([view]);

    const fixedView: SavedTransactionView = {
      id: "fixed-period",
      name: "Periodo elegido",
      filters: {...savedTransactionViewFilters(filters), month: "2026-08", dateFrom: "", dateTo: ""},
      dateMode: "fixed",
    };
    expect(resolveSavedTransactionView(fixedView, new Date("2027-01-03T12:00:00Z"))).toMatchObject({month: "2026-08", page: 1});

    const relativeView: SavedTransactionView = {
      id: "current-month",
      name: "Este mes",
      filters: {...savedTransactionViewFilters(filters), dateFrom: "2026-10-04", dateTo: "2026-10-19"},
      dateMode: "current-month",
    };
    expect(resolveSavedTransactionView(relativeView, new Date("2027-01-03T12:00:00Z"))).toMatchObject({month: "2027-01", dateFrom: "", dateTo: "", page: 1});
    expect(resolveSavedTransactionView(relativeView, new Date("2026-07-31T22:30:00Z")).month).toBe("2026-08");
    expect(resolveSavedTransactionView(relativeView, new Date("2026-12-31T22:30:00Z")).month).toBe("2026-12");

    window.localStorage.setItem(SAVED_TRANSACTION_VIEWS_KEY, JSON.stringify({version: 99, views: [view]}));
    expect(readSavedTransactionViews()).toEqual([]);
    window.localStorage.setItem(SAVED_TRANSACTION_VIEWS_KEY, JSON.stringify({version: 1, views: [{id: "unsafe"}]}));
    expect(readSavedTransactionViews()).toEqual([]);
  });
});
