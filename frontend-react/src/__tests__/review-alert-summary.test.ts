import {describe, expect, it} from "vitest";
import {reviewAlertSummary} from "../features/review/adapters/bankReviewAdapter";

describe("reviewAlertSummary", () => {
  it("formats duplicate and transfer summary counts", () => {
    for (const [duplicates, transfers, expected] of [
      [0, 0, ""],
      [1, 0, ": 1 posible duplicado"],
      [0, 1, ": 1 posible traspaso"],
      [2, 1, ": 2 posibles duplicados; 1 posible traspaso"],
      [2, 3, ": 2 posibles duplicados; 3 posibles traspasos"],
    ] as const) {
      expect(reviewAlertSummary(duplicates, transfers)).toBe(expected);
    }
  });

  it("announces independent charges alongside possible transfers and duplicates", () => {
    expect(reviewAlertSummary(0, 0, 1)).toBe(": 1 cargo posiblemente independiente");
    expect(reviewAlertSummary(1, 2, 3)).toBe(": 1 posible duplicado; 2 posibles traspasos; 3 cargos posiblemente independientes");
  });
});
