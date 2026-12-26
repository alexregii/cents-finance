import {act, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {AccountsView} from "../features/accounts/AccountsView";
import {accountsApi, type BankSetupInfo} from "../features/accounts/api";
import {ApiError} from "../shared/api/client";
import {setLocale} from "../shared/i18n/locale";
import {deferred, expectPendingButton} from "../test-fixtures/async";

const ready: BankSetupInfo = {
  callback: "https://cents.example.org/bancos/enable-banking/callback/",
  certificate: "synthetic certificate", revalidate: false,
};
const refresh = vi.fn(async () => undefined);
const panel = <AccountsView accounts={[]} connections={[]} bankingConfigured={false} canSetupBank
  pendingBankReviewCount={0} onOpenReview={vi.fn()} refresh={refresh} />;
const open = () => fireEvent.click(screen.getByRole("button", {name: "Configurar Enable Banking"}));
const close = () => fireEvent.click(screen.getByRole("button", {name: "Cerrar conexión bancaria"}));
const register = async () => fireEvent.click(await screen.findByRole("button", {name: "Ya la he registrado"}));
const enterDetails = () => {
  fireEvent.change(screen.getByLabelText(/Identificador de la aplicación/), {target: {value: "test-app"}});
  const password = screen.getByLabelText("Tu contraseña de Cents");
  fireEvent.change(password, {target: {value: "synthetic input"}});
  return password;
};

beforeEach(() => {
  refresh.mockClear();
  vi.spyOn(accountsApi, "bankSetup").mockResolvedValue(ready);
  vi.spyOn(accountsApi, "prepareBank").mockResolvedValue(ready);
  vi.spyOn(accountsApi, "activateBank").mockResolvedValue({ok: true});
});
afterEach(() => {vi.restoreAllMocks();});

describe("Personal bank setup", () => {
  it("resumes the server certificate after reopening and reloading, without restoring application credentials", async () => {
    const stored = vi.spyOn(Storage.prototype, "setItem");
    const view = render(panel);
    open();
    expect(await screen.findByText(/Tu certificado ya está preparado/)).toBeVisible();
    expect(screen.getByRole("heading", {name: "Registra tu aplicación personal"})).toHaveFocus();
    expect(screen.getByRole("link", {name: "Descargar certificado público"})).toHaveAttribute("href",
      "data:application/x-pem-file;charset=utf-8,synthetic%20certificate");
    await register();
    enterDetails();
    close();
    expect(screen.getByRole("button", {name: "Configurar Enable Banking"})).toHaveFocus();
    open();
    await register();
    expect(screen.getByLabelText(/Identificador de la aplicación/)).toHaveValue("");
    expect(screen.getByLabelText("Tu contraseña de Cents")).toHaveValue("");
    enterDetails();
    view.unmount();
    render(panel);
    open();
    expect(await screen.findByDisplayValue(ready.callback)).toHaveAttribute("readonly");
    act(() => {setLocale("en", {persist: false});});
    expect(screen.getByText(/Your certificate is ready/)).toBeVisible();
    expect(accountsApi.bankSetup).toHaveBeenCalledTimes(3);
    expect(accountsApi.prepareBank).not.toHaveBeenCalled();
    expect(accountsApi.activateBank).not.toHaveBeenCalled();
    expect(stored).not.toHaveBeenCalled();
  });

  it("keeps the redirect revalidation path separate from registration", async () => {
    vi.mocked(accountsApi.bankSetup).mockResolvedValue({...ready, revalidate: true});
    render(panel);
    open();
    expect(await screen.findByRole("heading", {name: "Vuelve a validar tu aplicación"})).toHaveFocus();
    expect(screen.getByText(/Conserva el certificado actual/)).toBeVisible();
    expect(screen.queryByText(/Tu certificado ya está preparado|Descargar certificado|Crear certificado/)).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Ya he actualizado la dirección"}));
    expect(screen.getByText(/Usa el mismo ID/)).toBeVisible();
    enterDetails();
    fireEvent.click(screen.getByRole("button", {name: "Comprobar y elegir banco"}));
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(accountsApi.prepareBank).not.toHaveBeenCalled();
    expect(accountsApi.activateBank).toHaveBeenCalledOnce();
  });

  it.each(["read", "prepare"])("recovers a failed %s by reading the current server state without a second write", async (step) => {
    const pending = deferred<BankSetupInfo>();
    const load = vi.mocked(accountsApi.bankSetup);
    if (step === "read") load.mockRejectedValueOnce(new Error("Sin respuesta"));
    else {
      load.mockResolvedValueOnce({...ready, certificate: null});
      vi.mocked(accountsApi.prepareBank).mockRejectedValueOnce(new Error("Sin respuesta"));
    }
    load.mockReturnValueOnce(pending.promise);
    render(panel);
    open();
    if (step === "prepare") fireEvent.click(await screen.findByRole("button", {name: "Crear certificado"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sin respuesta");
    const retry = screen.getByRole("button", {name: "Volver a consultar el estado del alta"});
    expect(retry).toHaveFocus();
    fireEvent.click(retry);
    expectPendingButton(retry);
    fireEvent.click(retry);
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve(ready));
    expect(screen.getByRole("heading", {name: "Registra tu aplicación personal"})).toHaveFocus();
    expect(screen.getByText(/Tu certificado ya está preparado/)).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(accountsApi.prepareBank).toHaveBeenCalledTimes(step === "read" ? 0 : 1);
  });

  it("aborts pending checks on close and ignores a late result from a previous opening", async () => {
    const stale = deferred<BankSetupInfo>();
    vi.mocked(accountsApi.bankSetup).mockReturnValueOnce(stale.promise);
    render(panel);
    open();
    const [signal] = vi.mocked(accountsApi.bankSetup).mock.calls[0];
    close();
    expect(signal.aborted).toBe(true);
    open();
    await screen.findByDisplayValue(ready.callback);
    await act(async () => stale.resolve({...ready, certificate: null}));
    expect(screen.getByDisplayValue(ready.callback)).toBeVisible();
    expect(screen.queryByRole("button", {name: "Crear certificado"})).toBeNull();
  });

  it("checks a lost activation response before refreshing, without resending the password", async () => {
    vi.mocked(accountsApi.bankSetup).mockResolvedValueOnce(ready)
      .mockRejectedValueOnce(new ApiError("Configurada", 409, undefined, "bank_exists"));
    vi.mocked(accountsApi.activateBank).mockRejectedValueOnce(new Error("Sin respuesta"));
    refresh.mockRejectedValueOnce(new Error("Sin conexión"));
    render(panel);
    open();
    await register();
    const password = enterDetails();
    fireEvent.click(screen.getByRole("button", {name: "Comprobar y elegir banco"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sin respuesta");
    expect(password).toHaveValue("");
    expect(refresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Volver a consultar el estado del alta"}));
    const retry = await screen.findByRole("button", {name: "Reintentar"});
    expect(screen.getByRole("status")).toHaveTextContent("La conexión bancaria está configurada.");
    expect(retry).toHaveFocus();
    fireEvent.click(retry);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(accountsApi.bankSetup).toHaveBeenCalledTimes(2);
    expect(accountsApi.activateBank).toHaveBeenCalledOnce();
    expect(accountsApi.prepareBank).not.toHaveBeenCalled();
  });
});
