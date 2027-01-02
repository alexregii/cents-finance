import {expectPendingButton} from "../test-fixtures/async";
import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {OfflineDataPanel} from "../features/settings/OfflineDataPanel";

const offlineApiMock = vi.hoisted(() => ({clearOfflineData: vi.fn()}));
vi.mock("../shared/api/client", () => offlineApiMock);

function resetScenario() {
  cleanup();
  vi.clearAllMocks();
  offlineApiMock.clearOfflineData.mockResolvedValue(true);
}

beforeEach(resetScenario);
afterEach(resetScenario);

describe("OfflineDataPanel", () => {
  it("reports only a partial cleanup when a local copy could not be removed", async () => {
    offlineApiMock.clearOfflineData.mockResolvedValueOnce(false);
    render(<OfflineDataPanel />);
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos"}));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Borrar datos sin conexión"})).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("La limpieza quedó incompleta; alguna copia local no se pudo borrar. Inténtalo otra vez.");
  });

  it("handles cancel, pending lock, error retry, and confirmed device-only offline clear", async () => {
    render(<OfflineDataPanel />);
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(offlineApiMock.clearOfflineData).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    resetScenario();
    render(<OfflineDataPanel />);
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    expect(screen.getByRole("dialog", {name: "¿Borrar datos sin conexión?"})).toHaveTextContent("Tus preferencias, cuentas, movimientos y ajustes del servidor no cambiarán.");
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos"}));
    expect(await screen.findByRole("status")).toHaveTextContent("Datos sin conexión eliminados de este dispositivo. El servidor no se ha modificado.");
    expect(offlineApiMock.clearOfflineData).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    resetScenario();
    let finishClear!: (cleared: boolean) => void;
    offlineApiMock.clearOfflineData.mockImplementationOnce(() => new Promise<boolean>((resolve) => {finishClear = resolve;}));
    render(<OfflineDataPanel />);
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    const confirmButton = screen.getByRole("button", {name: "Borrar datos"});
    confirmButton.focus();
    fireEvent.click(confirmButton);
    const confirm = await screen.findByRole("button", {name: "Aplicando…"});
    expectPendingButton(confirm);
    expect(screen.getByRole("button", {name: "Cancelar"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Borrando datos…"})).toBeDisabled();
    expect(offlineApiMock.clearOfflineData).toHaveBeenCalledOnce();
    await act(async () => {fireEvent.click(confirm);});
    expect(offlineApiMock.clearOfflineData).toHaveBeenCalledOnce();
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    finishClear(true);
    expect(await screen.findByRole("status")).toHaveTextContent("Datos sin conexión eliminados de este dispositivo. El servidor no se ha modificado.");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    resetScenario();
    offlineApiMock.clearOfflineData.mockRejectedValueOnce(new Error("Cache local inaccesible.")).mockResolvedValueOnce(true);
    render(<OfflineDataPanel />);
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudieron borrar los datos sin conexión. Inténtalo otra vez.");
    expect(screen.getByRole("button", {name: "Borrar datos sin conexión"})).toBeEnabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos"}));
    expect(await screen.findByRole("status")).toHaveTextContent("Datos sin conexión eliminados de este dispositivo. El servidor no se ha modificado.");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(offlineApiMock.clearOfflineData).toHaveBeenCalledTimes(2);
  });
});
