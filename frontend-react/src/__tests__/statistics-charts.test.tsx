import {act, fireEvent, render, screen} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {FinanceLineChart} from "../features/statistics/charts/FinanceLineChart";
import {CategoryBreakdown, expenseSegments} from "../features/statistics/components/StatisticsTables";
import {CategoryDonut} from "../features/statistics/charts/CategoryDonut";
import {shortDayLabel, shortMonthLabel} from "../features/statistics/statisticsFormatting";
import {MoneyAmountPrivacy} from "../ui/finance/MoneyAmount";
import {euro} from "../format";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("finance chart", () => {
  const points = [
    {date: "2025-12", income: 120, netExpense: 40, netResult: 78, isPartial: true},
    {date: "2026-01", income: 0, netExpense: 0, netResult: 0, activityStatus: "unknown" as const},
    {date: "2026-02", income: 200, netExpense: 230},
  ];

  beforeEach(() => {
    vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 286));
  });

  it("keeps the active plot and keyboard target when its hover callback changes", async () => {
    const {default: Chart} = await import("../features/statistics/charts/engines/svg/SvgFinanceChart");
    const props = {
      points: points.map((point) => ({...point, displayLabel: point.date, netResult: point.netResult ?? null})),
      titleId: "title", captionId: "caption", height: 286, selectedIndex: -1,
      format: {amount: String, tick: String}, onSelectPoint: vi.fn(),
    };
    const previous = vi.fn();
    const current = vi.fn();
    const {rerender} = render(<Chart {...props} onHover={previous} />);
    const layer = await screen.findByRole("img");
    layer.focus();
    previous.mockClear();
    rerender(<Chart {...props} onHover={current} />);
    expect(screen.getByRole("img")).toBe(layer);
    expect(layer).toHaveFocus();
    fireEvent.keyDown(layer, {key: "ArrowRight"});
    expect(current).toHaveBeenLastCalledWith(0);
    expect(previous).not.toHaveBeenCalled();
  });

  it("keeps partial endpoints dashed and never joins months across gaps", () => {
    const {container, rerender} = render(<FinanceLineChart title="Flujo" points={[points[0]]} />);
    expect(container.querySelector(".svg-flow-net-line")).toBeNull();
    rerender(<FinanceLineChart title="Flujo" points={points} />);
    expect(container.querySelector(".svg-flow-net-line")).toBeNull();
    expect(container.querySelectorAll(".svg-flow-unknown")).toHaveLength(1);
    const series = [
      points[0],
      {...points[2], date: "2026-01"},
      points[2],
      {...points[0], date: "2026-03"},
    ];
    rerender(<FinanceLineChart title="Flujo" points={series} />);
    const lines = [...container.querySelectorAll(".svg-flow-net-line")];
    expect(lines.map(line => line.classList.contains("is-partial"))).toEqual([true, false, true]);
  });

  it("supports keyboard focus, arrow navigation, click selection and unknown months", async () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      observe = observe;
      disconnect = disconnect;
    });
    const first = vi.fn();
    const latest = vi.fn();
    const {container, rerender, unmount} = render(<FinanceLineChart title="Flujo" points={points} onSelectPoint={first} />);
    const layer = screen.getByRole("img", {name: /Flujo/});
    expect(layer).toHaveAccessibleDescription(/segmentos discontinuos/);
    expect(container.querySelectorAll(".svg-flow-bar-income")).toHaveLength(2);
    expect(container.querySelectorAll(".svg-flow-bar-expense")).toHaveLength(2);
    expect(container.querySelector(".svg-flow-unknown")).toBeInTheDocument();

    layer.focus();
    fireEvent.keyDown(layer, {key: "ArrowLeft"});
    expect(screen.getByText(/-30,00/)).toBeInTheDocument();
    fireEvent.keyDown(layer, {key: "Enter"});
    expect(first).toHaveBeenCalledWith("2026-02");

    rerender(<FinanceLineChart title="Actualizado" points={points} onSelectPoint={latest} />);
    expect(screen.getByRole("img", {name: /Actualizado/})).toBe(layer);
    expect(layer).toHaveFocus();
    fireEvent.keyDown(layer, {key: " "});
    expect(latest).toHaveBeenCalledWith("2026-02");

    const next = points.map((point) => ({...point, date: point.date.replace("2026", "2027")}));
    rerender(<FinanceLineChart title="Actualizado" points={next} onSelectPoint={latest} />);
    fireEvent.keyDown(layer, {key: "ArrowRight"});
    fireEvent.keyDown(layer, {key: "ArrowRight"});
    expect(screen.getByText(/faltan datos para confirmar si el gasto fue cero/)).toBeInTheDocument();

    const unknownHit = container.querySelector('[data-chart-point="2027-01"]') as Element;
    fireEvent.click(unknownHit);
    expect(latest).toHaveBeenLastCalledWith("2027-01");
    expect(first).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(layer).not.toBeInTheDocument();
  });

  it("keeps every bar and the selected month inside their own column on a narrow ten-year chart", () => {
    vi.mocked(HTMLDivElement.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 256, 216));
    const series = Array.from({length: 120}, (_, i) => ({
      date: new Date(Date.UTC(2016, i, 1)).toISOString().slice(0, 7), income: 40, netExpense: 20,
    }));
    const {container} = render(<FinanceLineChart title="Flujo" points={series} selectedDate={series[60].date} />);
    const column = Number(container.querySelector(".svg-flow-hit")!.getAttribute("width"));
    for (const selector of [".svg-flow-bar-income", ".svg-flow-bar-expense", ".svg-flow-highlight"]) {
      expect(Number(container.querySelector(selector)!.getAttribute("width"))).toBeLessThanOrEqual(column);
    }
  });

  it("releases a keyboard preview when moving to the month picker", () => {
    const select = vi.fn();
    const chart = (month: string) => <FinanceLineChart title="Flujo" points={points} selectedDate={month} onSelectPoint={select} />;
    const {container, rerender} = render(chart("2025-12"));
    const layer = screen.getByRole("img", {name: /Flujo/});
    layer.focus();
    fireEvent.keyDown(layer, {key: "ArrowRight"});
    expect(container.querySelector(".chart-inspector")).toHaveTextContent("Sin cobertura");
    fireEvent.blur(layer);
    rerender(chart("2026-02"));
    expect(container.querySelector(".chart-inspector")).toHaveTextContent(shortMonthLabel("2026-02"));
    fireEvent.keyDown(layer, {key: "Enter"});
    expect(select).toHaveBeenCalledWith("2026-02");
  });

  it("shows the supplied result, partial status and coverage without retaining private amounts", () => {
    const chart = (hidden: boolean, selectedDate?: string) => <MoneyAmountPrivacy value={hidden}>
      <FinanceLineChart title="Flujo" points={points} selectedDate={selectedDate} />
    </MoneyAmountPrivacy>;
    const {container, rerender} = render(chart(false, "2025-12"));
    expect(screen.getByText("Periodo parcial")).toBeInTheDocument();
    expect(screen.getByText(/\+78,00/)).toBeInTheDocument();
    expect(container.querySelector(".chart-inspector")).toHaveTextContent(shortMonthLabel("2025-12"));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(container.querySelector(".svg-flow-highlight")).toBeInTheDocument();

    rerender(chart(true, "2026-02"));
    const ticks = Array.from(container.querySelectorAll(".svg-flow-tick")).map((node) => node.textContent);
    expect(ticks.some((text) => text === "••••")).toBe(true);
    expect(container.querySelector(".chart-inspector")).not.toHaveTextContent(/\d[\d.,\s]*€/u);
    expect(container.querySelector(".chart-inspector")).toHaveTextContent("••••");

    rerender(chart(true));
    expect(container.querySelector(".svg-flow-highlight")).toBeNull();
    expect(container.querySelector(".chart-inspector")).toBeNull();
  });

  it("labels a single day and stops listening for window resizes when the data disappears", async () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const date = "2026-01-05";
    const day = {date, income: null, netExpense: 45, isPartial: true};
    const chart = (items: typeof day[]) => (
      <FinanceLineChart title="Detalle" points={items} selectedDate={date} granularity="day" height={240} />
    );
    const {container, rerender} = render(chart([]));
    expect(container).toBeEmptyDOMElement();
    rerender(chart([day]));
    expect(container.querySelector(".chart-inspector strong")).toHaveTextContent(shortDayLabel(date));
    expect(container.querySelector(".svg-flow-chart")).toHaveAttribute("height", "240");
    expect(container.querySelector(".chart-inspector .income")).toHaveTextContent("—");
    expect(container.querySelector(".chart-inspector .expense b")?.textContent).toBe(euro(-45));
    vi.mocked(HTMLDivElement.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 360, 240));
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(container.querySelector(".svg-flow-chart")).toHaveAttribute("width", "360");
    rerender(chart([]));
    expect(container).toBeEmptyDOMElement();
  });

  it("prevents x-axis label collisions and bar overflow across 12, 24 and 60 months on narrow screens", () => {
    vi.mocked(HTMLDivElement.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 320, 216));
    const makeMonths = (count: number) => Array.from({length: count}, (_, i) => {
      const year = 2022 + Math.floor(i / 12);
      const month = String((i % 12) + 1).padStart(2, "0");
      return {date: `${year}-${month}`, income: 1800, netExpense: 1200, netResult: 600, isPartial: i === count - 1};
    });

    for (const [count, selectedIdx] of [[12, 5], [24, 22], [60, 58]] as const) {
      const series = makeMonths(count);
      const selectedDate = series[selectedIdx].date;
      const {container, unmount} = render(
        <FinanceLineChart title="Flujo" points={series} selectedDate={selectedDate} onSelectPoint={vi.fn()} />,
      );
      const labelNodes = Array.from(container.querySelectorAll(".svg-flow-xlabel"));
      expect(labelNodes.map((n) => n.textContent)).toContain(shortMonthLabel(selectedDate));
      const positions = labelNodes.map((n) => Number(n.getAttribute("x"))).sort((a, b) => a - b);
      for (let i = 1; i < positions.length; i++) {
        expect(positions[i] - positions[i - 1]).toBeGreaterThanOrEqual(48);
      }
      // Bars must never exceed column width on dense multi-year ranges
      const bar = container.querySelector(".svg-flow-bar-income");
      const hit = container.querySelector(".svg-flow-hit");
      expect(Number(bar?.getAttribute("width"))).toBeLessThanOrEqual(Number(hit?.getAttribute("width")));
      // Dense ranges (>14 months) only render markers on active and partial points
      if (count > 14) {
        expect(container.querySelectorAll(".svg-flow-net-dot").length).toBeLessThanOrEqual(2);
      }
      unmount();
    }
  });
});

it("uses the reported total, selects individual sectors before opening movements, and leaves only private list links when masked", async () => {
  const category = {family_id: 1, family_name: "Casa", net_expense: 45, percentage: 100, color: "red",
    gross_expense: 45, refunds_applied: 0, movements_url: "/?tab=transactions&category_family=1", subcategories: []};
  const items = [category, {...category, family_id: 2, family_name: "Sin gasto", net_expense: 0}];
  const colors = new Map([["id:1", "#336699"]]);
  const breakdown = (hidden: boolean) => <MoneyAmountPrivacy value={hidden}>
    <CategoryDonut segments={expenseSegments(items, colors)} total={45} label="Gasto neto del mes" />
    <CategoryBreakdown items={items} categoryColors={colors} />
  </MoneyAmountPrivacy>;
  const {container, rerender} = render(breakdown(false));
  const segment = await screen.findByRole("button", {name: /Casa: 45,00\s*€.*100/}, {timeout: 3_000});
  expect(segment).toHaveAttribute("stroke", "#336699");
  expect(container.querySelector(".stats-category-quick-links i")).toHaveStyle({background: "#336699"});
  expect(container.querySelectorAll(".donut-segment")).toHaveLength(1);
  expect(container.querySelector("figcaption")).toHaveTextContent("1 familia principal");
  expect(container.querySelector(".donut-copy")).toHaveTextContent("45,00 €");
  fireEvent.click(segment);
  expect(segment).toHaveAttribute("aria-pressed", "true");
  const centerLink = screen.getByRole("link", {name: /Casa: 45,00\s*€.*Ver movimientos/});
  expect(centerLink).toHaveAttribute("href", category.movements_url);
  fireEvent.click(segment);
  expect(segment).toHaveAttribute("aria-pressed", "false");
  expect(screen.queryByRole("link", {name: /Ver movimientos/})).not.toBeInTheDocument();
  rerender(breakdown(true));
  expect(container.querySelector(".donut-segment")).not.toBeInTheDocument();
  expect(container).not.toHaveTextContent(/45,00|100\s*%/);
  expect(container.querySelector(".stats-category-quick-links a")).toHaveAttribute("href", category.movements_url);
  rerender(<MoneyAmountPrivacy value={false}>
    <CategoryDonut segments={expenseSegments(items.slice(1), colors)} total={0} label="Gasto neto del mes" />
    <CategoryBreakdown items={items.slice(1)} categoryColors={colors} />
  </MoneyAmountPrivacy>);
  expect(container.querySelector(".donut-empty-ring")).toBeInTheDocument();
  expect(screen.getByText("Sin gasto categorizado.")).toBeInTheDocument();
});
