import {beforeEach, describe, expect, it} from "vitest";
import {availableAttribution, buildTransactionParams, readTransactionFiltersFromUrl} from "../features/transactions/transactionModel";

describe("transaction URL filters", () => {
  beforeEach(() => window.history.replaceState({}, "", "/?tab=transactions"));

  it("restores/builds statistical attribution filters, preserves uncategorized, and rejects invalid values", () => {
    window.history.replaceState({}, "", "/?tab=transactions&date_from=2026-01-01&date_to=2026-07-13&analytics=included&category_family=4&statistics_attribution=purchase&page=2");
    const purchaseFilters = readTransactionFiltersFromUrl();
    expect(purchaseFilters).toMatchObject({
      dateFrom: "2026-01-01",
      dateTo: "2026-07-13",
      analytics: "included",
      categoryFamily: "4",
      statisticsAttribution: "purchase",
      page: 2,
    });
    expect(Object.fromEntries(buildTransactionParams(purchaseFilters))).toMatchObject({
      date_from: "2026-01-01",
      date_to: "2026-07-13",
      analytics: "included",
      category_family: "4",
      statistics_attribution: "purchase",
      page: "2",
    });

    window.history.replaceState({}, "", "/?tab=transactions&category_family=uncategorized");
    const uncategorized = readTransactionFiltersFromUrl();
    expect(uncategorized.categoryFamily).toBe("uncategorized");
    expect(Object.fromEntries(buildTransactionParams(uncategorized, {compact: true}))).toMatchObject({
      category_family: "uncategorized",
    });

    window.history.replaceState({}, "", "/?tab=transactions&category_family=4,uncategorized,7");
    expect(readTransactionFiltersFromUrl().categoryFamily).toBe("4,uncategorized,7");

    window.history.replaceState({}, "", "/?tab=transactions&statistics_attribution=refund_date&category_family=not-an-id");
    expect(readTransactionFiltersFromUrl()).toMatchObject({
      categoryFamily: "",
      statisticsAttribution: "",
    });

    window.history.replaceState({}, "", "/?tab=transactions&date_from=2026-06-01&date_to=2026-06-30&analytics=included&statistics_attribution=report");
    const reportFilters = readTransactionFiltersFromUrl();
    expect(reportFilters.statisticsAttribution).toBe("report");
    expect(Object.fromEntries(buildTransactionParams(reportFilters))).toMatchObject({
      date_from: "2026-06-01",
      date_to: "2026-06-30",
      analytics: "included",
      statistics_attribution: "report",
    });
  });

  it("preserves the income family calculation on the route and drops it for incompatible filters", () => {
    const filters = readTransactionFiltersFromUrl(new URLSearchParams("date_from=2025-03-01&date_to=2025-03-31&analytics=included&kind=income&category_family=3&statistics_attribution=income"));
    expect(buildTransactionParams(filters).get("statistics_attribution")).toBe("income");
    expect(availableAttribution(filters, [])).toBe("income");
    expect(availableAttribution({...filters, categoryFamily: "uncategorized"}, [])).toBe("income");
    for (const patch of [{categoryFamily: "3,4"}, {query: "15.00"}, {category: "4"}, {kind: "expense"}, {categoryFamily: ""}]) {
      expect(availableAttribution({...filters, ...patch}, [])).toBe("");
    }
  });

  it("only offers statistical attribution for dates accepted by both reports and movements", () => {
    const filters = {...readTransactionFiltersFromUrl(), dateFrom: "2016-01-31", dateTo: "2025-12-31"};
    expect(availableAttribution(filters, [])).toBe("report");
    expect(availableAttribution({...filters, dateTo: "2026-01-01"}, [])).toBe("");
    expect(availableAttribution({...filters, dateFrom: "2019-02-29"}, [])).toBe("");
    expect(availableAttribution({...filters, dateFrom: "2020-02-29", categoryFamily: "uncategorized"}, [])).toBe("purchase");
  });

  it("preserves the exact concept of a purchase link through route and API serialization", () => {
    window.history.replaceState({}, "", "/?tab=transactions&description=Mercado+Central&statistics_attribution=purchase");
    const filters = readTransactionFiltersFromUrl();
    expect(filters).toMatchObject({query: "", exactDescription: "Mercado Central", statisticsAttribution: "purchase"});
    expect(Object.fromEntries(buildTransactionParams(filters))).toMatchObject({description: "Mercado Central", statistics_attribution: "purchase"});

    const route = buildTransactionParams({...filters, statisticsAttribution: ""}, {forRoute: true, compact: true});
    expect(Object.fromEntries(route)).toEqual({exact_description: "Mercado Central"});
    window.history.replaceState({}, "", `/?tab=transactions&${route}`);
    expect(Object.fromEntries(buildTransactionParams(readTransactionFiltersFromUrl()))).toMatchObject({description: "Mercado Central"});
  });
});
