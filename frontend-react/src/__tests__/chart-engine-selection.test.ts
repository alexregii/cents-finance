// @vitest-environment node
import {describe, expect, it} from "vitest";
import {shortDayLabel, shortMonthLabel} from "../features/statistics/statisticsFormatting";
import {chartEngineForLocation} from "../features/statistics/charts/chartEngineSelection";

describe("statistics category chart engine selection", () => {
  it("loads the requested engine only on supported browsers", () => {
    expect(chartEngineForLocation("")).toBe("svg");
    expect(chartEngineForLocation("?statisticsChartEngine=other")).toBe("svg");
    expect(chartEngineForLocation("?statisticsChartEngine=ag-charts")).toBe("ag-charts");
    expect(chartEngineForLocation("?statisticsChartEngine=ag-charts", "Mozilla/5.0 AppleWebKit/605.1.15 Version/26.5 Safari/605.1.15")).toBe("svg");
    expect(chartEngineForLocation("?statisticsChartEngine=ag-charts", "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/149.0 Mobile/15E148 Safari/604.1")).toBe("svg");
    expect(chartEngineForLocation("?statisticsChartEngine=ag-charts", "Mozilla/5.0 AppleWebKit/537.36 Chrome/149.0.7827.55 Safari/537.36")).toBe("ag-charts");
  });

  it("keeps the first days of the month and year on their calendar dates", () => {
    expect(shortMonthLabel("2026-01")).toMatch(/ene.*26/i);
    expect(shortDayLabel("2026-01-01")).toMatch(/^01.*ene/i);
    expect(shortDayLabel("2025-12-31")).toMatch(/^31.*dic/i);
  });
});
