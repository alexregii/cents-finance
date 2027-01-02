// @vitest-environment node
import {afterEach, describe, expect, it, vi} from "vitest";
import {
  categoryChartColors,
  categoryChartColor,
  categoryChartColorMap,
  formatPercentagePoints,
  formatPercent,
  shortDayLabel,
  shortMonthLabel,
  signedCompactEuro,
} from "../features/statistics/statisticsFormatting";
import {dateInputValue, euroAxisNumber} from "../format";
import {isIsoDate, validateStatisticsRange} from "../shared/api/statisticsRange";
import {defaultStatisticsRange} from "../features/statistics/statisticsRoute";

describe("statistics formatting", () => {
  afterEach(() => vi.useRealTimers());

  it("uses the report's Madrid day at the month boundary even on a device abroad", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-31T22:30:00Z"));
    expect(validateStatisticsRange({from: "2026-07-31", to: "2026-08-01"})).toBe("");
    expect(defaultStatisticsRange()).toEqual({from: "2026-06-01", to: "2026-08-01"});
    vi.setSystemTime(new Date("2026-12-31T22:30:00Z"));
    expect(validateStatisticsRange({from: "2026-12-31", to: "2027-01-01"})).toContain("futuro");
  });

  it("formats local ranges/labels/percents, assigns stable category colors, and validates custom ranges", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-13T12:00:00Z"));
    expect(dateInputValue(new Date(2026, 0, 2, 12))).toBe("2026-01-02");
    expect(defaultStatisticsRange()).toEqual({from: "2026-05-01", to: "2026-07-13"});
    expect(shortMonthLabel("2026-07")).toContain("26");
    expect(shortDayLabel("2026-07-13")).toContain("13");
    expect(shortMonthLabel("")).toBe("");
    expect(formatPercent(12.34)).toBe("12,3 %");
    expect(formatPercent(null)).toBe("No disponible");
    expect(formatPercentagePoints(null)).toBe("Sin base comparable");
    expect(formatPercentagePoints(1.2)).toBe("+1,2 pp");
    expect(signedCompactEuro(250)).toMatch(/^\+/);

    const categories = [
      {family_id: 3, family_name: "Ocio", color: "#123456"},
      {family_id: 8, family_name: "Hogar", color: "#123456"},
      {family_id: 11, family_name: "Salud", color: "#123456"},
    ];
    const palette = categoryChartColorMap(categories.map(item => ({id: item.family_id, parent_id: null})));
    const colors = categoryChartColors(categories, palette);
    expect(new Set(colors).size).toBe(categories.length);
    expect(categoryChartColors(categories, palette)).toEqual(colors);
    expect(categoryChartColors([categories[1]], palette)[0]).toBe(colors[1]);
    expect(euroAxisNumber(1_250)).not.toContain("€");
    const ticks = [1_500, 1_750, 2_000, 2_250, 2_500, 2_750];
    expect(new Set(ticks.map(euroAxisNumber)).size).toBe(ticks.length);
    expect(euroAxisNumber(0.25)).toBe("0,25");

    expect(isIsoDate("2026-02-29")).toBe(false);
    expect(isIsoDate("2000-02-29")).toBe(true);
    expect(isIsoDate("1900-02-29")).toBe(false);
    expect(validateStatisticsRange({from: "", to: "2026-01-01"}, "2026-07-13")).toContain("Completa");
    expect(validateStatisticsRange({from: "2026-02-01", to: "2026-01-01"}, "2026-07-13")).toContain("inicio");
    expect(validateStatisticsRange({from: "2026-01-01", to: "2026-07-14"}, "2026-07-13")).toContain("futuro");
    expect(validateStatisticsRange({from: "2016-01-01", to: "2026-01-01"}, "2026-07-13")).toContain("120 meses");
    expect(validateStatisticsRange({from: "2016-01-31", to: "2026-01-01"}, "2026-07-13")).toContain("120 meses");
    expect(validateStatisticsRange({from: "2016-01-31", to: "2025-12-31"}, "2026-07-13")).toBe("");
    expect(validateStatisticsRange({from: "2026-01-01", to: "2026-07-13"}, "2026-07-13")).toBe("");
  });

  it("uses family identity across ranks, omissions, catalogue ordering and translated names", () => {
    const catalogue = [1, 10, 15, 22, 28, 33, 38, 45, 49].map(id => ({id, parent_id: null}));
    const year = [1, 10, 38, 45, 15, 22, 49, 28, 33].map(family_id => ({family_id}));
    const quarter = [1, 10, 45, 22, 15, 28, 38].map(family_id => ({family_id}));
    const colors = categoryChartColorMap(catalogue);
    const reordered = categoryChartColorMap([...catalogue].reverse().filter(item => item.id !== 33));
    const annual = categoryChartColors(year, colors);
    const quarterly = categoryChartColors(quarter, reordered);
    expect(annual[2]).toBe(quarterly[6]);
    expect(annual[3]).toBe(quarterly[2]);
    expect(new Set(annual).size).toBe(annual.length);
    const missing = [{family_id: null, family_name: "Sin categoría"}, {family_id: null, family_name: "Uncategorized"}];
    expect(new Set(categoryChartColors(missing, colors)).size).toBe(1);
    expect(annual).not.toContain(categoryChartColor(missing[0], colors));
  });

  it("resolves collisions over all families without assigning slots to children or exhausting the palette", () => {
    const catalogue = Array.from({length: 50}, (_, i) => ({id: i * 25 + 1, parent_id: null}));
    const colors = categoryChartColorMap([{id: 2, parent_id: 1}, ...catalogue]);
    expect(colors.has(2)).toBe(false);
    expect(colors.size).toBe(50);
    expect(new Set([...colors.values()].slice(0, 25)).size).toBe(25);
    expect(colors).toEqual(categoryChartColorMap([...catalogue].reverse()));
    expect(categoryChartColor({family_id: 26}, colors)).not.toBe(categoryChartColor({family_id: 1}, colors));
  });
});
