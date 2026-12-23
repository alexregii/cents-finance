import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {StatisticsViewModule} from "../features/statistics/loadStatisticsView";

const loadStatisticsViewMock = vi.hoisted(() => vi.fn());

vi.mock("../features/statistics/loadStatisticsView", async (importOriginal) => {
  const original = await importOriginal<typeof import("../features/statistics/loadStatisticsView")>();
  return {...original, loadStatisticsView: loadStatisticsViewMock};
});

import {StatisticsSection} from "../features/statistics/StatisticsSection";
import {createStatisticsViewLoader} from "../features/statistics/loadStatisticsView";

function resetScenario() {
  cleanup();
  loadStatisticsViewMock.mockReset();
  vi.restoreAllMocks();
}

describe("lazy statistics", () => {
  beforeEach(resetScenario);
  afterEach(resetScenario);

  it("deduplicates/retries loader imports, reserves chart geometry while loading, and recovers from boundary errors", async () => {
    const mod = {StatisticsView: () => null};
    const importer = vi.fn<() => Promise<StatisticsViewModule>>()
      .mockRejectedValueOnce(new Error("chunk unavailable"))
      .mockResolvedValue(mod);
    const load = createStatisticsViewLoader(importer);
    const first = load();
    expect(load()).toBe(first);
    await expect(first).rejects.toThrow("chunk unavailable");
    await expect(load()).resolves.toBe(mod);
    expect(importer).toHaveBeenCalledTimes(2);

    let resolveModule!: (value: StatisticsViewModule) => void;
    loadStatisticsViewMock.mockReturnValue(new Promise<StatisticsViewModule>((resolve) => {
      resolveModule = resolve;
    }));
    const {container} = render(<StatisticsSection />);
    expect(screen.queryByRole("heading", {name: "Estadísticas"})).not.toBeInTheDocument();
    expect(screen.getByLabelText("Descargando estadísticas…")).toHaveAttribute("aria-busy", "true");
    expect(container.querySelector(".chart-placeholder")).toHaveStyle({height: "286px"});
    expect(container.querySelector(".category-donut")).toBeInTheDocument();
    await act(async () => resolveModule({StatisticsView: () => <p>Estadísticas descargadas</p>}));
    expect(await screen.findByText("Estadísticas descargadas")).toBeInTheDocument();
    expect(container.querySelector("[aria-busy=true]")).not.toBeInTheDocument();

    resetScenario();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    loadStatisticsViewMock
      .mockRejectedValueOnce(new Error("fallo de red"))
      .mockResolvedValueOnce({StatisticsView: () => <p>Descarga recuperada</p>});
    render(<StatisticsSection />);
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo descargar la sección de estadísticas.");
    expect(screen.queryByRole("heading", {name: "Estadísticas"})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(await screen.findByText("Descarga recuperada")).toBeInTheDocument();
    await waitFor(() => expect(loadStatisticsViewMock).toHaveBeenCalledTimes(2));
  });
});
