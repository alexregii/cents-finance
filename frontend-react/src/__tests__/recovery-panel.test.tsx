import {ApiError} from "../shared/api/client";
import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {beforeEach, describe, expect, it, vi} from "vitest";
import type {RecoveryPayload, ScheduledBackupStatus} from "../features/settings/api";
import {RecoveryPanel} from "../features/settings/RecoveryPanel";

const apiMock = vi.hoisted(() => ({
  createBackup: vi.fn(),
  downloadBackup: vi.fn(),
  recovery: vi.fn(),
}));
vi.mock("../features/settings/api", () => ({settingsApi: apiMock}));

const missingBackupStatus: ScheduledBackupStatus = {
  worker: "healthy", schedule: "missing", heartbeat_at: "2026-10-21T10:00:00Z", last_failure_at: null, last_success_at: null,
};
const healthyBackupStatus: ScheduledBackupStatus = {
  worker: "healthy", schedule: "healthy", heartbeat_at: "2026-10-21T10:00:00Z", last_failure_at: null, last_success_at: "2026-10-21T09:30:00Z",
};
const emptyRecovery: RecoveryPayload = {ok: true, latest_backup: null, backup_status: missingBackupStatus, restore: {available: false, status: null}};
const populatedRecovery: RecoveryPayload = {
  ok: true,
  latest_backup: {name: "manual-fixture.zip", created_at: "2026-10-21T09:30:00Z", size: 2048},
  backup_status: healthyBackupStatus,
  restore: {available: false, status: null},
};

function resetScenario() {
  cleanup();
  vi.clearAllMocks();
  apiMock.recovery.mockResolvedValue(emptyRecovery);
  apiMock.createBackup.mockResolvedValue(populatedRecovery);
}

beforeEach(resetScenario);

describe("RecoveryPanel", () => {
  it("keeps backup creation unavailable while checking the installation and in the disposable demo", async () => {
    apiMock.recovery.mockResolvedValueOnce({...emptyRecovery, can_download: true, demo_mode: true});
    render(<RecoveryPanel />);
    expect(screen.queryByRole("button", {name: "Crear copia ahora"})).not.toBeInTheDocument();
    expect(await screen.findByText(/Modo demo/)).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Crear copia ahora"})).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(apiMock.createBackup).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", {name: "Descargar copia cifrada"})).toBeNull();
  });

  it("explains key custody and downloads once without creating a server copy, including after a retry", async () => {
    apiMock.recovery.mockResolvedValueOnce({...populatedRecovery, can_download: true});
    apiMock.downloadBackup.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(new Blob(["zip"]));
    const create = vi.fn(() => "blob:backup");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; });
    try {
      render(<RecoveryPanel />);
      const download = await screen.findByRole("button", {name: "Descargar copia cifrada"});
      expect(download).toHaveAccessibleDescription(/storage.key/);
      fireEvent.click(screen.getByRole("button", {name: "Cómo recuperar tus datos"}));
      expect(screen.getByRole("dialog")).toHaveTextContent("Tu contraseña no la sustituye");
      fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
      fireEvent.click(download);
      expect(await screen.findByRole("alert")).toHaveTextContent("verificar o descargar");
      expect(create).not.toHaveBeenCalled();
      fireEvent.click(download);
      fireEvent.click(download);
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      expect(click.mock.instances[0]).toHaveAttribute("download", expect.stringMatching(/^cents-.*\.zip$/));
      expect(apiMock.downloadBackup).toHaveBeenCalledTimes(2);
      expect(apiMock.createBackup).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    } finally {
      vi.unstubAllGlobals();
      click.mockRestore();
    }
  });

  it("renders export links, hides maintenance restore actions, distinguishes loading from missing backup, and surfaces stale workers and failures", async () => {
    let resolveRecovery!: (value: RecoveryPayload) => void;
    apiMock.recovery.mockImplementationOnce(() => new Promise((resolve) => {resolveRecovery = resolve;}));
    render(<RecoveryPanel />);
    expect(screen.getByRole("link", {name: "Excel"})).toHaveAttribute("href", "/exportar/excel/");
    expect(screen.getByRole("link", {name: "Exportación portable"})).toHaveAttribute("href", "/api/recovery/export/");
    expect(screen.queryByLabelText("Archivo ZIP de copia")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /Restaurar copia/i})).not.toBeInTheDocument();
    expect(screen.getByText("Consultando copias…")).toBeInTheDocument();
    expect(screen.queryByText("Todavía no hay una copia programada")).not.toBeInTheDocument();
    resolveRecovery({...emptyRecovery, restore: {available: true, status: null}});
    expect(await screen.findByText("Todavía no hay una copia programada")).toBeInTheDocument();
    expect(screen.queryByLabelText("Archivo ZIP de copia")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /Restaurar copia/i})).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", {name: /MCP/i})).not.toBeInTheDocument();

    resetScenario();
    apiMock.recovery.mockResolvedValueOnce({
      ...populatedRecovery,
      backup_status: {
        worker: "stale",
        schedule: "failed",
        heartbeat_at: "2026-10-19T08:00:00Z",
        last_failure_at: "2026-10-21T08:00:00Z",
        last_success_at: "2026-10-19T07:00:00Z",
      },
    });
    render(<RecoveryPanel />);
    expect(await screen.findByText("El servicio de copias lleva un tiempo sin enviar señales")).toBeInTheDocument();
    expect(screen.getByText(/Última señal: .*Último intento fallido:/)).toBeInTheDocument();
    expect(screen.getByText("Crea una copia manual y comprueba el servicio de copias del servidor.")).toBeInTheDocument();
    expect(screen.getByText(/Último archivo disponible: .*manual-fixture.zip/)).toBeInTheDocument();
    expect(document.querySelector(".recovery-status")).toHaveAttribute("data-attention", "true");

    resetScenario();
    apiMock.recovery.mockResolvedValueOnce({
      ...emptyRecovery,
      backup_status: {
        worker: "healthy",
        schedule: "failed",
        heartbeat_at: "2026-10-21T10:00:00Z",
        last_failure_at: "2026-10-21T09:00:00Z",
        last_success_at: "2026-10-20T09:00:00Z",
      },
    });
    render(<RecoveryPanel />);
    expect(await screen.findByText("Falló la última copia programada")).toBeInTheDocument();
    expect(screen.getByText(/Último fallo: .*Última copia válida:/)).toBeInTheDocument();
    expect(screen.getByText(/El servicio volverá a intentarlo automáticamente/)).toBeInTheDocument();
  });

  it("handles initial query retry and backup creation lock/recovery", async () => {
    apiMock.recovery.mockRejectedValueOnce(new Error("Storage no disponible."));
    render(<RecoveryPanel />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No se pudo consultar el estado de las copias.");
    expect(alert).toHaveClass("recovery-status");
    expect(alert).toHaveTextContent("Comprueba la conexión y vuelve a intentarlo.");
    expect(screen.getAllByText("No se pudo consultar el estado de las copias.")).toHaveLength(1);
    expect(screen.queryByText("Todavía no hay una copia programada")).not.toBeInTheDocument();
    let resolveRetry!: (payload: RecoveryPayload) => void;
    apiMock.recovery.mockImplementationOnce(() => new Promise((resolve) => {resolveRetry = resolve;}));
    const retry = screen.getByRole("button", {name: "Reintentar consulta"});
    retry.focus();
    fireEvent.click(retry);
    const pending = await screen.findByRole("button", {name: "Consultando copias…"});
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("No se pudo consultar el estado de las copias.")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(screen.getAllByText("Consultando copias…")).toHaveLength(1);
    expect(pending).toHaveAttribute("aria-busy", "true");
    expect(pending).toHaveAttribute("aria-disabled", "true");
    expect(pending).not.toBeDisabled();
    expect(pending).toHaveFocus();
    expect(screen.getByRole("status")).toBe(alert);
    fireEvent.click(pending);
    expect(apiMock.recovery).toHaveBeenCalledTimes(2);
    resolveRetry(emptyRecovery);
    expect(await screen.findByText("Todavía no hay una copia programada")).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".recovery-status")).toHaveFocus());
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(apiMock.recovery).toHaveBeenCalledTimes(2);

    resetScenario();
    let resolveBackup!: (value: RecoveryPayload) => void;
    apiMock.createBackup.mockImplementationOnce(() => new Promise((resolve) => {resolveBackup = resolve;}));
    render(<RecoveryPanel />);
    const create = await screen.findByRole("button", {name: "Crear copia ahora"});
    await waitFor(() => expect(create).toBeEnabled());
    create.focus();
    fireEvent.click(create);
    await waitFor(() => expect(create).toHaveAttribute("aria-busy", "true"));
    expect(create).toHaveAttribute("aria-disabled", "true");
    expect(create).not.toBeDisabled();
    expect(create).toHaveFocus();
    fireEvent.click(create);
    expect(apiMock.createBackup).toHaveBeenCalledOnce();
    resolveBackup(populatedRecovery);
    expect(await screen.findByText("Copias programadas al día")).toBeInTheDocument();
    expect(create).toHaveFocus();
    apiMock.createBackup.mockRejectedValueOnce(new Error("Disco lleno."));
    fireEvent.click(create);
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo crear la copia de seguridad. Inténtalo otra vez.");
    expect(create).toBeEnabled();
    expect(create).not.toHaveAttribute("aria-disabled", "true");
    expect(create).toHaveFocus();
    fireEvent.click(create);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(apiMock.createBackup).toHaveBeenCalledTimes(3);
  });

  it("distinguishes a missing attachment without hiding the previous backup", async () => {
    apiMock.recovery.mockResolvedValueOnce(populatedRecovery);
    apiMock.createBackup.mockRejectedValueOnce(new ApiError("failed", 500, undefined, "backup_attachment"));
    render(<RecoveryPanel />);
    const create = await screen.findByRole("button", {name: "Crear copia ahora"});
    fireEvent.click(create);
    expect(await screen.findByRole("alert")).toHaveTextContent("adjunto ausente o ilegible");
    expect(screen.getByText(/manual-fixture.zip/)).toBeInTheDocument();
    expect(create).toBeEnabled();
    expect(create).not.toHaveAttribute("aria-disabled", "true");
    expect(create).toHaveFocus();
    fireEvent.click(create);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(apiMock.createBackup).toHaveBeenCalledTimes(2);
  });

  it("respects focus moved away while retrying the recovery query", async () => {
    let finish!: (payload: RecoveryPayload) => void;
    apiMock.recovery.mockRejectedValueOnce(new Error("Sin respuesta"))
      .mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    render(<RecoveryPanel />);
    fireEvent.click(await screen.findByRole("button", {name: "Reintentar consulta"}));
    const download = screen.getByRole("link", {name: "Excel"});
    download.focus();
    await act(async () => finish(populatedRecovery));
    expect(screen.getByText("Copias programadas al día")).toBeInTheDocument();
    expect(download).toHaveFocus();
  });
});
