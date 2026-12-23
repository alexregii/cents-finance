import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {OfflineDataPanel} from "../features/settings/OfflineDataPanel";

const offlineApiMock = vi.hoisted(() => ({clearOfflineData: vi.fn()}));
vi.mock("../shared/api/client", () => offlineApiMock);

function resetScenario() {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  offlineApiMock.clearOfflineData.mockResolvedValue(undefined);
  window.localStorage.clear();
}

beforeEach(resetScenario);
afterEach(resetScenario);

describe("OfflineDataPanel", () => {
  it("handles cancel, pending lock, error retry, and confirmed device-only offline clear", async () => {
    const cancelStatus = vi.fn();
    render(<OfflineDataPanel setStatus={cancelStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(offlineApiMock.clearOfflineData).not.toHaveBeenCalled();
    expect(cancelStatus).not.toHaveBeenCalled();

    resetScenario();
    const okStatus = vi.fn();
    render(<OfflineDataPanel setStatus={okStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    expect(screen.getByRole("dialog", {name: "¿Borrar datos sin conexión?"})).toHaveTextContent("Tus preferencias, cuentas, movimientos y ajustes del servidor no cambiarán.");
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos"}));
    await waitFor(() => expect(okStatus).toHaveBeenCalledWith("Datos sin conexión eliminados de este dispositivo. El servidor no se ha modificado."));
    expect(offlineApiMock.clearOfflineData).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    resetScenario();
    let finishClear!: () => void;
    offlineApiMock.clearOfflineData.mockImplementationOnce(() => new Promise<void>((resolve) => {finishClear = resolve;}));
    const lockStatus = vi.fn();
    render(<OfflineDataPanel setStatus={lockStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    const confirmButton = screen.getByRole("button", {name: "Borrar datos"});
    confirmButton.focus();
    fireEvent.click(confirmButton);
    const confirm = await screen.findByRole("button", {name: "Aplicando…"});
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).toHaveAttribute("aria-busy", "true");
    expect(confirm).not.toBeDisabled();
    expect(confirm).toHaveFocus();
    expect(screen.getByRole("button", {name: "Cancelar"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Borrando datos…"})).toBeDisabled();
    expect(offlineApiMock.clearOfflineData).toHaveBeenCalledOnce();
    finishClear();
    await waitFor(() => expect(lockStatus).toHaveBeenCalledWith("Datos sin conexión eliminados de este dispositivo. El servidor no se ha modificado."));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    resetScenario();
    offlineApiMock.clearOfflineData.mockRejectedValueOnce(new Error("Cache local inaccesible.")).mockResolvedValueOnce(undefined);
    const retryStatus = vi.fn();
    render(<OfflineDataPanel setStatus={retryStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos"}));
    await waitFor(() => expect(retryStatus).toHaveBeenCalledWith("No se pudieron borrar los datos sin conexión. Inténtalo otra vez."));
    expect(screen.getByRole("button", {name: "Borrar datos sin conexión"})).toBeEnabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos sin conexión"}));
    fireEvent.click(screen.getByRole("button", {name: "Borrar datos"}));
    await waitFor(() => expect(retryStatus).toHaveBeenCalledWith("Datos sin conexión eliminados de este dispositivo. El servidor no se ha modificado."));
    expect(offlineApiMock.clearOfflineData).toHaveBeenCalledTimes(2);
  });
});
