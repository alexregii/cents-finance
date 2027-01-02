import {act, fireEvent, render, screen} from "@testing-library/react";
import {useState} from "react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {FinanceLineChart} from "../features/statistics/charts/FinanceLineChart";
import {CategoryBreakdown, expenseSegments} from "../features/statistics/components/StatisticsTables";
import {CategoryDonut} from "../features/statistics/charts/CategoryDonut";
import type {CategoryChartProps} from "../features/statistics/charts/chartTypes";
import {shortDayLabel, shortMonthLabel} from "../features/statistics/statisticsFormatting";
import {MoneyAmountPrivacy} from "../ui/finance/MoneyAmount";
import {euro} from "../format";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function expectColumnBounds(container: HTMLElement, series: {date: string}[], selectedIndex: number) {
  const hits = container.querySelectorAll(".svg-flow-hit");
  const columns = container.querySelectorAll(".svg-flow-col");
  expect(Array.from(hits, hit => hit.getAttribute("data-chart-point"))).toEqual(series.map(point => point.date));
  expect(columns).toHaveLength(series.length);
  expect(container.querySelectorAll(".svg-flow-highlight")).toHaveLength(1);
  return Array.from(hits, (hit, index) => {
    const left = Number(hit.getAttribute("x") ?? NaN);
    const width = Number(hit.getAttribute("width"));
    expect(width).toBeGreaterThan(0);
    const selectors = [".svg-flow-bar-income", ".svg-flow-bar-expense"];
    if (index === selectedIndex) selectors.push(".svg-flow-highlight");
    for (const selector of selectors) {
      const rects = columns[index].querySelectorAll(selector);
      expect(rects).toHaveLength(1);
      const x = Number(rects[0].getAttribute("x") ?? NaN);
      const w = Number(rects[0].getAttribute("width"));
      expect(w).toBeGreaterThan(0);
      expect(x).toBeGreaterThanOrEqual(left - 1e-6);
      expect(x + w).toBeLessThanOrEqual(left + width + 1e-6);
    }
    return left + width / 2;
  });
}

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
    expectColumnBounds(container, series, 60);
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
    expect(container.querySelector(".svg-flow-tick, .svg-flow-bar-income, .svg-flow-bar-expense, .svg-flow-net-dot, .svg-flow-net-line")).toBeNull();
    expect(container.querySelectorAll(".svg-flow-date-mark")).toHaveLength(2);
    expect(container.querySelectorAll(".svg-flow-unknown")).toHaveLength(1);
    expect(container.querySelector(".chart-inspector")).not.toHaveTextContent(/\d[\d.,\s]*€/u);
    expect(container.querySelector(".chart-inspector")).toHaveTextContent("••••");

    rerender(chart(true));
    expect(container.querySelector(".svg-flow-highlight")).toBeNull();
    expect(container.querySelector(".chart-inspector")).toBeNull();
  });

  it("keeps the same private timeline and keyboard targets for opposite results", () => {
    const select = vi.fn();
    const chart = (factor: number) => <MoneyAmountPrivacy value={true}>
      <FinanceLineChart title="Flujo" points={points.map(point => ({
        ...point, income: point.income * factor, netExpense: point.netExpense / factor, netResult: undefined,
      }))} selectedDate="2025-12" onSelectPoint={select} />
    </MoneyAmountPrivacy>;
    const {container, rerender} = render(chart(100));
    const layer = screen.getByRole("img", {name: /Importes y evolución ocultos/});
    layer.focus();
    const first = container.innerHTML;
    rerender(chart(0.01));
    expect(container.innerHTML).toBe(first);
    expect(layer).toHaveFocus();
    expect(layer).toHaveAccessibleDescription(/Periodo parcial/);
    fireEvent.keyDown(layer, {key: "ArrowRight"});
    expect(layer).toHaveAccessibleDescription(/Sin cobertura/);
    expect(container.querySelector(".chart-inspector")).not.toHaveTextContent("€");
    fireEvent.keyDown(layer, {key: "ArrowRight"});
    expect(layer).toHaveAccessibleDescription(/feb 26/i);
    fireEvent.keyDown(layer, {key: "Enter"});
    expect(select).toHaveBeenCalledWith("2026-02");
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
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    rerender(chart([day]));
    const resize = add.mock.calls.filter(([type]) => type === "resize");
    expect(resize).toHaveLength(1);
    expect(container.querySelector(".chart-inspector strong")).toHaveTextContent(shortDayLabel(date));
    expect(container.querySelector(".svg-flow-chart")).toHaveAttribute("height", "240");
    expect(container.querySelector(".chart-inspector .income")).toHaveTextContent("—");
    expect(container.querySelector(".chart-inspector .expense b")?.textContent).toBe(euro(-45));
    vi.mocked(HTMLDivElement.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 360, 240));
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(container.querySelector(".svg-flow-chart")).toHaveAttribute("width", "360");
    expect(remove).not.toHaveBeenCalledWith("resize", resize[0][1]);
    rerender(chart([]));
    expect(remove).toHaveBeenCalledWith("resize", resize[0][1]);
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
      expect(labelNodes.length).toBeGreaterThan(1);
      expect(labelNodes.map((n) => n.textContent)).toContain(shortMonthLabel(selectedDate));
      const positions = labelNodes.map((n) => Number(n.getAttribute("x"))).sort((a, b) => a - b);
      for (let i = 1; i < positions.length; i++) {
        expect(positions[i] - positions[i - 1]).toBeGreaterThanOrEqual(48);
      }
      const centers = expectColumnBounds(container, series, selectedIdx);
      const dots = container.querySelectorAll("circle.svg-flow-net-dot");
      if (count === 12) {
        expect(dots).toHaveLength(count);
      } else {
        expect(dots).toHaveLength(2);
        const active = container.querySelector("circle.svg-flow-net-dot.is-active:not(.is-partial)");
        const partial = container.querySelector("circle.svg-flow-net-dot.is-partial:not(.is-active)");
        expect(Number(active?.getAttribute("cx"))).toBeCloseTo(centers[selectedIdx], 6);
        expect(Number(partial?.getAttribute("cx"))).toBeCloseTo(centers[count - 1], 6);
      }
      unmount();
    }
  });
});

function InteractiveDonut(props: CategoryChartProps) {
  const [key, select] = useState<string | null>(null);
  return <CategoryDonut {...props} selectedKey={key} onSelectSegment={select} />;
}

it("switches the donut center between the reported total and the selected share", async () => {
  const casa = {family_id: 1, family_name: "Casa", amount: 45, percentage: 75, color: "red", movements_url: "/?tab=transactions&category_family=1"};
  const {container} = render(<InteractiveDonut segments={[casa]} total={60} label="Gasto neto del mes" />);
  const sector = await screen.findByRole("button", {name: /Casa: 45,00\s*€.*75/});
  expect(container.querySelector(".donut-copy strong")).toHaveTextContent("60,00 €");
  fireEvent.click(sector);
  expect(container.querySelector(".donut-copy strong")).toHaveTextContent("45,00 €");
  fireEvent.click(sector);
  expect(container.querySelector(".donut-copy strong")).toHaveTextContent("60,00 €");
});

it("selects individual sectors before opening movements and leaves only private list links when masked", async () => {
  const category = {family_id: 1, family_name: "Casa", net_expense: 45, percentage: 100, color: "red",
    gross_expense: 45, refunds_applied: 0, movements_url: "/?tab=transactions&category_family=1", subcategories: []};
  const items = [category, {...category, family_id: 2, family_name: "Sin gasto", net_expense: 0}];
  const colors = new Map([[1, "#336699"]]);
  const breakdown = (hidden: boolean) => <MoneyAmountPrivacy value={hidden}>
    <InteractiveDonut segments={expenseSegments(items, colors)} total={45} label="Gasto neto del mes" />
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
    <InteractiveDonut segments={expenseSegments(items.slice(1), colors)} total={0} label="Gasto neto del mes" />
    <CategoryBreakdown items={items.slice(1)} categoryColors={colors} />
  </MoneyAmountPrivacy>);
  expect(container.querySelector(".donut-empty-ring")).toBeInTheDocument();
  expect(screen.getByText("Sin gasto categorizado.")).toBeInTheDocument();
});
