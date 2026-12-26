import {cleanup, render, screen} from "@testing-library/react";
import {describe, expect, it} from "vitest";
import {ChartLegendInline} from "../features/statistics/charts/FinanceLineChart";

describe("ChartLegendInline", () => {
  it("announces partial period only when hasPartialPeriod is true", () => {
    render(<ChartLegendInline hasPartialPeriod />);
    const legend = screen.getByLabelText("Leyenda del gráfico");
    expect(legend).toHaveTextContent("Ingresos");
    expect(legend).toHaveTextContent("Gasto neto");
    expect(legend).toHaveTextContent("Resultado");
    expect(legend.querySelector(".legend-chip.partial")).toHaveTextContent("Mes parcial");

    cleanup();
    render(<ChartLegendInline />);
    expect(screen.getByLabelText("Leyenda del gráfico").querySelector(".legend-chip.partial")).toBeNull();
  });
});
