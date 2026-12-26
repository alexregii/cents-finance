import {act, fireEvent, render, screen, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ReviewView} from "../features/review/ReviewView";
import {reviewApi} from "../features/review/api";
import {dataLifetime, hasPendingWrites} from "../shared/api/client";
import {importsApi} from "../shared/api/imports";
import {loadCatalog, t} from "../shared/i18n/catalog";
import {setLocale} from "../shared/i18n/locale";
import type {CsvImportPreview, ImportPayload, ImportRowsPayload} from "../shared/model/imports";
import {deferred, expectPendingButton} from "../test-fixtures/async";
import {createAccountAndCategory} from "../test-fixtures/catalog";

const {account} = createAccountAndCategory();
const profile = {
  id: 17, name: "Genérico", delimiter: ",", date_format: "%Y-%m-%d", date_column: "date",
  description_column: "description", amount_column: "amount", category_column: "", subcategory_column: "",
};
const catalog: ImportPayload = {
  accounts: [account, {...account, id: 2, name: "Ahorros"}],
  profiles: [{...profile, id: 11, name: "Personalizado"}, profile], default_profile_id: profile.id, batches: [],
};
const statement = () => new File([
  "Fecha;Concepto;Cargo;Abono;Divisa;Comisión\n31/12/2025;Devolución del mercado;;7,62;EUR;\n" +
  "02/01/2026;Tren;41,80;;EUR;0,80\n06/01/2026;Farmacia;12,45;;EUR;\n",
], "extracto.csv", {type: "text/csv"});
const sample: CsvImportPreview = {
  ok: true, template: "es-v1", row_count: 3, ambiguous_dates: true, split_amounts: true, fees: true, currency_column: true,
  rows: [
    {row: 2, date: "2025-12-31", description: "Devolución del mercado", amount_cents: 762},
    {row: 3, date: "2026-01-02", description: "Tren", amount_cents: -4180},
    {row: 4, date: "2026-01-06", description: "Farmacia", amount_cents: -1245},
  ],
};
const problem = (reason: string, row?: number) => Response.json({
  ok: false, code: "csv_upload", errors: {file: ["Private server detail"]}, csv_issue: {reason, row},
}, {status: 400});

const transport = vi.fn<typeof fetch>();
const button = (name: string) => screen.getByRole("button", {name});
const check = () => screen.getByRole("checkbox", {name: t("review.eu.confirm")});
const choose = (file: File) => fireEvent.change(screen.getByLabelText(t("review.csvFile")), {target: {files: [file]}});
const submit = () => fireEvent.submit(screen.getByLabelText(t("review.csvFile")).closest("form")!);
const body = (index: number) => transport.mock.calls[index][1]!.body as FormData;
const view = (privateAmounts = false, isActive = true) => <ReviewView connections={[]} privateAmounts={privateAmounts}
  isActive={isActive} routeKey="http://localhost/?tab=review&focus=csv-import" />;

async function open(imports = catalog) {
  vi.spyOn(importsApi, "imports").mockResolvedValue(imports);
  const rendered = render(view());
  await screen.findByLabelText(t("review.csvFile"));
  return rendered;
}

async function preview(data: CsvImportPreview = sample) {
  transport.mockResolvedValueOnce(Response.json(data));
  submit();
  await screen.findByRole("checkbox", {name: t("review.eu.confirm")});
}

function reopen() {
  fireEvent.click(button("Más opciones de revisión"));
  fireEvent.click(button("Importar CSV"));
}

beforeEach(() => {
  vi.spyOn(reviewApi, "bankReview").mockResolvedValue({rows: [], unlinked_transfers: [], categories: [], refund_candidates: []});
  vi.stubGlobal("fetch", transport.mockReset());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("European CSV preview", () => {
  it("only previews on request, then sends one confirmed batch with the same file and no profile", async () => {
    await open();
    expect(screen.getByRole("combobox", {name: "Perfil"})).toHaveValue("17");
    expect(button("Subir CSV")).toBeDisabled();
    fireEvent.change(screen.getByRole("combobox", {name: "Cuenta"}), {target: {value: "2"}});
    const file = statement();
    choose(file);
    expect(button("Subir CSV")).toBeEnabled();
    fireEvent.click(button("Detectar formato europeo"));
    expect(screen.getByText(t("review.eu.previewHint"))).toBeVisible();
    expect(transport).not.toHaveBeenCalled();

    const read = deferred<Response>();
    const upload = deferred<Response>();
    transport.mockReturnValueOnce(read.promise).mockReturnValueOnce(upload.promise);
    const lifetime = dataLifetime();
    const readButton = button("Ver vista previa");
    readButton.focus();
    act(() => { submit(); submit(); });
    expectPendingButton(readButton);
    submit();
    expect(transport).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledWith("/api/imports/preview/", expect.objectContaining({method: "POST", cache: "no-store"}));
    expect([...body(0).keys()]).toEqual(["file"]);
    expect(body(0).get("file")).toBe(file);
    expect(hasPendingWrites()).toBe(false);
    await act(async () => read.resolve(Response.json(sample)));
    expect(lifetime.aborted).toBe(false);
    const region = screen.getByRole("region", {name: "Formato español · día/mes/año"});
    expect(within(region).getByRole("heading")).toHaveFocus();
    expect(region).toHaveTextContent("Fecha · Concepto · Cargo · Abono");
    expect(within(region).getByRole("status")).toHaveTextContent("Vista previa de 3 de 3 · Ahorros");
    const rows = within(region).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("Devolución del mercado");
    expect(rows[0]).toHaveTextContent("+7,62 €");
    expect(rows[1]).toHaveTextContent("Fila 3 · 2 de enero de 2026");
    expect(rows[1]).toHaveTextContent("-41,80 €");
    expect(rows[2]).toHaveTextContent("Farmacia");
    for (const key of ["review.eu.dateOrder", "review.eu.split", "review.eu.fees"] as const) {
      expect(region).toHaveTextContent(t(key));
    }
    expect(region).not.toHaveTextContent(t("review.eu.noCurrency"));

    const save = button("Enviar a revisión");
    expect(save).toBeDisabled();
    expect(check()).not.toBeChecked();
    submit();
    fireEvent.click(check());
    expect(save).toBeEnabled();
    expect(transport).toHaveBeenCalledOnce();
    save.focus();
    act(() => { submit(); submit(); });
    expectPendingButton(save);
    fireEvent.click(button("Cerrar carga CSV"));
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1][0]).toBe("/api/imports/upload/");
    expect(Object.fromEntries(body(1))).toEqual({file, account: "2", template: "es-v1", confirmed: "true"});
    expect(body(1).get("file")).toBe(file);
    await act(async () => upload.resolve(Response.json({ok: true, batch: {id: 42}}, {status: 201})));
    expect(screen.getByRole("status")).toHaveTextContent(t("review.csvUploaded"));
    expect(screen.getByLabelText("Archivo CSV")).toHaveFocus();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(transport).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent.click(button("Cerrar carga CSV")); });
    reopen();
    expect(screen.getByRole("combobox", {name: "Perfil"})).toHaveValue("17");
    expect(button("Subir CSV")).toBeDisabled();
  });

  it("shows German headers in English without a stored profile and redacts signs and amounts in private mode", async () => {
    setLocale("en", {persist: false});
    const {rerender} = await open({...catalog, profiles: [], default_profile_id: null});
    fireEvent.click(button("Detect European format"));
    choose(new File(["Buchungstag;Verwendungszweck;Betrag\n29.12.2025;Gehalt;1.234,56"], "de.csv"));
    await preview({...sample, template: "de-v1", row_count: 1, ambiguous_dates: false, split_amounts: false, fees: false,
      currency_column: false, rows: [{row: 2, date: "2025-12-29", description: "Gehalt", amount_cents: 123456}]});
    const region = screen.getByRole("region", {name: t("review.eu.de")});
    expect(region).toHaveTextContent("Buchungstag · Verwendungszweck · Betrag");
    expect(region).toHaveTextContent("December 29, 2025");
    expect(region).toHaveTextContent("+€1,234.56");
    expect(region).toHaveTextContent(t("review.eu.noCurrency"));
    expect(region).not.toHaveTextContent(t("review.eu.fees"));
    expect(region).not.toHaveTextContent(t("review.eu.dateOrder"));
    expect(region).not.toHaveTextContent(t("review.eu.split"));
    rerender(view(true));
    expect(within(region).getByLabelText("Hidden amount")).toBeVisible();
    expect(region.innerHTML).not.toMatch(/1,234|123456|\+€/);
    expect(transport).toHaveBeenCalledOnce();
  });

  it("discards a late response even when the replacement file has the same name", async () => {
    await open();
    fireEvent.click(button("Detectar formato europeo"));
    choose(statement());
    const late = deferred<Response>();
    transport.mockReturnValueOnce(late.promise);
    submit();
    const replacement = new File(["Date;Libellé;Montant\n30/12/2025;Marché;-53,20"], "extracto.csv");
    choose(replacement);
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await preview({...sample, template: "fr-v1", split_amounts: false, row_count: 1,
      rows: [{row: 2, date: "2025-12-30", description: "Marché", amount_cents: -5320}]});
    fireEvent.click(check());
    await act(async () => late.resolve(Response.json(sample)));
    expect(screen.getByText("Date · Libellé · Montant")).toBeVisible();
    expect(screen.queryByText("Farmacia")).toBeNull();
    expect(check()).toBeChecked();
    expect(body(1).get("file")).toBe(replacement);
    choose(statement());
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(button("Ver vista previa")).toBeEnabled();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("requires a fresh confirmation after switching accounts, profiles, closing or leaving Review", async () => {
    const {rerender} = await open();
    const file = statement();
    choose(file);
    fireEvent.change(screen.getByRole("combobox", {name: "Perfil"}), {target: {value: "11"}});
    fireEvent.click(button("Detectar formato europeo"));
    await preview();
    fireEvent.click(check());
    fireEvent.change(screen.getByRole("combobox", {name: "Cuenta"}), {target: {value: "2"}});
    expect(screen.queryByText("Farmacia")).toBeNull();
    await preview();
    expect(check()).not.toBeChecked();
    fireEvent.click(check());
    fireEvent.click(button("Cerrar carga CSV"));
    reopen();
    expect(screen.queryByRole("checkbox")).toBeNull();
    await preview();
    fireEvent.click(check());
    rerender(view(false, false));
    rerender(view());
    expect(screen.queryByRole("checkbox")).toBeNull();
    await preview();
    fireEvent.click(check());
    fireEvent.click(button("Elegir otro perfil"));
    expect(screen.getByRole("combobox", {name: "Perfil"})).toHaveValue("11");
    fireEvent.change(screen.getByRole("combobox", {name: "Perfil"}), {target: {value: "17"}});
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(transport).toHaveBeenCalledTimes(4);
    transport.mockResolvedValueOnce(problem("currency", 9));
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent("Fila 9 · Cada importe debe estar en euros");
    expect(Object.fromEntries(body(4))).toEqual({file, account: "2", profile: "17"});
    expect(body(4).get("file")).toBe(file);
  });

  it("translates file and row errors and never falls back to a manual upload", async () => {
    await loadCatalog("fr");
    setLocale("fr", {persist: false});
    await open();
    fireEvent.click(button(t("review.eu.detect")));
    choose(statement());
    transport.mockResolvedValueOnce(problem("headers")).mockResolvedValueOnce(problem("date", 87));
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(t("review.eu.problem.headers"));
    submit();
    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent("Ligne 87 · Date incorrecte.");
    expect(error).not.toHaveTextContent("Private server detail");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(transport.mock.calls.map(([url]) => url)).toEqual(["/api/imports/preview/", "/api/imports/preview/"]);
    await preview();
    fireEvent.click(check());
    transport.mockResolvedValueOnce(problem("confirmation"));
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(t("review.eu.problem.confirmation"));
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(button(t("review.eu.preview"))).toBeEnabled();
  });

  it("cancels a pending check when closed and refuses incomplete or unknown results", async () => {
    await open();
    fireEvent.click(button("Detectar formato europeo"));
    choose(statement());
    const late = deferred<Response>();
    transport.mockReturnValueOnce(late.promise);
    submit();
    fireEvent.click(button("Cerrar carga CSV"));
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
    reopen();
    await act(async () => late.resolve(Response.json(sample)));
    expect(screen.queryByRole("checkbox")).toBeNull();
    for (const invalid of [{template: "other-v1"}, {rows: []}, {fees: undefined}, {rows: [{...sample.rows[0], date: "?"}]},
      {rows: [{...sample.rows[0], date: "2025-02-29"}]}, {rows: [{...sample.rows[0], date: "02/03/2025"}]}]) {
      transport.mockResolvedValueOnce(Response.json({...sample, ...invalid}));
      submit();
      expect(await screen.findByRole("alert")).toHaveTextContent(t("review.eu.previewError"));
      expect(screen.queryByRole("checkbox")).toBeNull();
    }
    expect(transport).toHaveBeenCalledTimes(7);
  });

  it("never shows more than three rows and drops a cancelled read error after switching to manual", async () => {
    await open();
    fireEvent.click(button("Detectar formato europeo"));
    choose(statement());
    const late = deferred<Response>();
    transport.mockReturnValueOnce(late.promise);
    submit();
    fireEvent.click(button("Elegir otro perfil"));
    await act(async () => late.reject(new TypeError("disconnected")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("Subir CSV")).toBeEnabled();
    fireEvent.click(button("Detectar formato europeo"));
    await preview({...sample, row_count: 21, rows: [...sample.rows, {...sample.rows[0], row: 5, description: "Cuarta fila"}]});
    expect(screen.getByRole("status")).toHaveTextContent("Vista previa de 3 de 21");
    expect(screen.queryByText("Cuarta fila")).toBeNull();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each(["success", "failure"])("keeps the next draft intact after a late batch read (%s)", async outcome => {
    await open();
    const batch = {id: 42, profile, account, filename: "anterior.csv", status: "pending", status_display: "Pendiente",
      created_at: "2026-01-01", pending_count: 0, row_count: 1};
    vi.mocked(importsApi.imports).mockResolvedValue({...catalog, batches: [batch]});
    const empty = {batch, count: 0, has_next: false, has_previous: false, page: 1, num_pages: 1, results: [], categories: []};
    const late = deferred<ImportRowsPayload>();
    vi.spyOn(importsApi, "importRows").mockResolvedValue(empty).mockReturnValueOnce(late.promise);
    transport.mockResolvedValueOnce(Response.json({ok: true, batch}, {status: 201}));
    choose(statement());
    submit();
    fireEvent.click(await screen.findByRole("button", {name: t("review.reviewBatch")}));
    expect(importsApi.importRows).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByRole("combobox", {name: "Cuenta"}), {target: {value: "2"}});
    fireEvent.click(button("Detectar formato europeo"));
    choose(statement());
    await preview();
    fireEvent.click(check());
    await act(async () => {
      if (outcome === "failure") late.reject(new TypeError("disconnected"));
      else late.resolve(empty);
    });
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.queryByText(t("review.csvSavedLoadError"))).toBeNull();
    expect(screen.getByRole("combobox", {name: "Cuenta"})).toHaveValue("2");
    expect(check()).toBeChecked();
    expect(button("Enviar a revisión")).toBeEnabled();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each(["network", "gateway", "missing receipt"])("refreshes batches and requires a new file after an uncertain upload (%s)", async failure => {
    await open();
    const reads = vi.mocked(importsApi.imports).mock.calls.length;
    choose(statement());
    if (failure === "gateway") {
      fireEvent.click(button("Detectar formato europeo"));
      await preview();
      fireEvent.click(check());
      transport.mockResolvedValueOnce(new Response("", {status: 502}));
    } else if (failure === "network") transport.mockRejectedValueOnce(new TypeError("disconnected"));
    else transport.mockResolvedValueOnce(Response.json({ok: true, batch: {}}));
    const before = dataLifetime();
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(t("review.csvUploadUncertain"));
    expect(before.aborted).toBe(true);
    expect(importsApi.imports).toHaveBeenCalledTimes(reads + 1);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(button(failure === "gateway" ? "Ver vista previa" : "Subir CSV")).toBeDisabled();
    submit();
    expect(transport.mock.calls.filter(([url]) => url === "/api/imports/upload/")).toHaveLength(1);
  });

  it("keeps both paths disabled when no account can receive the batch", async () => {
    await open({...catalog, accounts: []});
    choose(statement());
    expect(button("Subir CSV")).toBeDisabled();
    submit();
    fireEvent.click(button("Detectar formato europeo"));
    expect(button("Ver vista previa")).toBeDisabled();
    submit();
    expect(screen.getByText(t("review.noActiveAccountsImport"))).toBeVisible();
    expect(transport).not.toHaveBeenCalled();
  });
});
