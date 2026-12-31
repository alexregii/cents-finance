import {act, fireEvent, render, renderHook, screen, waitFor, within} from "@testing-library/react";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {reviewApi} from "../features/review/api";
import {ReviewView} from "../features/review/ReviewView";
import type {BankReviewPayload} from "../features/review/types";
import {useReviewData} from "../features/review/useReviewData";
import {SettingsView} from "../features/settings/SettingsView";
import {settingsApi} from "../features/settings/api";
import {ApiError} from "../shared/api/client";
import {importsApi} from "../shared/api/imports";
import {discardPayload, readCachedGet, savePayload} from "../shared/api/offline";
import {loadCatalog} from "../shared/i18n/catalog";
import {setLocale} from "../shared/i18n/locale";
import {clearRuleDrafts} from "../shared/lib/categoryRuleDraftHandoff";
import {navigateRoute} from "../shared/lib/navigation";
import type {CategoryRuleMatch} from "../shared/model/categories";
import type {ImportBatch, ImportRowsPayload} from "../shared/model/imports";
import {deferred} from "../test-fixtures/async";
import {createAccountAndCategory} from "../test-fixtures/catalog";

const {account, category} = createAccountAndCategory();
const other = {...category, id: 3, name: "Ocio", display_name: "Ocio"};
const categories = [category, other];
const rule: CategoryRuleMatch = {
  id: 7, description: "Mercado", kind: "expense", category, priority: 1, match_mode: "starts_with",
  account_id: account.id, amount_min: 7.18, amount_max: 50.39,
};
const versions = {bank: "b".repeat(64), csv: "c".repeat(64)};
const policy = {warnings: [], can_select: true, editable_category: true, requires_category: true,
  can_link_transfer: false, can_choose_refund: false};
const common = {
  id: 41, description: "Mercado del barrio", amount: 24.56, kind: "expense" as const, category: null,
  possible_duplicate: false, status: "pending", comparison: null, review: policy,
  category_suggestion: {source: "rule" as const, rule_id: rule.id},
};
const bank: BankReviewPayload = {
  categories, refund_candidates: [], rows: [{...common, booking_date: "2026-03-15", currency: "EUR", fee_transaction_id: null,
    bank_account: {id: 44, display_name: "Banco local", account}, possible_transfer: false, prediction: null, suggested_category: null,
    category_rule_matches: [{...rule, review_version: versions.bank}]}],
};
const batch: ImportBatch = {id: 61, filename: "compras.csv", account, profile: null, status: "review", status_display: "",
  created_at: "2026-03-16", pending_count: 1, row_count: 1};
const catalog = {batches: [batch], accounts: [account], profiles: [], default_profile_id: null};
const csv: ImportRowsPayload = {
  categories, batch, count: 1, page: 1, num_pages: 1, has_next: false, has_previous: false,
  results: [{...common, description: "Mercado semanal", date: "2026-03-14", row_number: 2, batch_id: batch.id,
    status_display: "", transaction_id: null, review: {...policy, requires_category: false},
    category_rule_matches: [{...rule, review_version: versions.csv}]}],
};
const sources = ["bank", "csv"] as const;
const connection = {id: 1, bank_name: "Banco local", bank_country: "ES", status: "linked", status_display: "",
  sync_status: "syncing", sync_status_display: "", sync_started_at: "", sync_started_at_display: "", last_synced_at: "",
  last_synced_at_display: "", last_error: "", authorized_until: "", accounts: [account]};
type Source = typeof sources[number];
const applied = {ok: true, result: {total: 1, application_id: 23}};
const endpoint = "/api/category-rules/7/review/";
const undo = "/api/category-rules/7/undo/23/";
const accept = {name: "Aceptar categoría"};
const card = (source: Source) => within(document.querySelector<HTMLElement>(`[data-review-item="${source}:41"]`)!);
const ready = async () => waitFor(() => expect(screen.getAllByRole("button", accept)).toHaveLength(2));
const writes = () => vi.mocked(fetch).mock.calls.map(([url, init]) => ({
  url, method: init?.method, body: init?.body && JSON.parse(String(init.body)),
}));

beforeEach(() => {
  clearRuleDrafts();
  vi.spyOn(reviewApi, "bankReview").mockResolvedValue(bank);
  vi.spyOn(importsApi, "imports").mockResolvedValue(catalog);
  vi.spyOn(importsApi, "importRows").mockResolvedValue(csv);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

function openSettings(query: URLSearchParams) {
  navigateRoute({tab: "settings", search: query});
  vi.spyOn(settingsApi, "categoryRules").mockResolvedValue({rules: []});
  vi.spyOn(settingsApi, "categoryRuleConflicts").mockResolvedValue({conflicts: []});
  vi.spyOn(settingsApi, "categoryRuleApplications").mockResolvedValue({applications: [], next_offset: null});
  render(<SettingsView categories={categories} accounts={[account]} />);
}

it.each([
  ["es", "exact", "Mercado del barrio", "Aceptar categoría", /coincide con tu regla «Mercado del barrio». Todas las cuentas/],
  ["en", "contains", "del", "Accept category", /looks for “del” in the description. All accounts/],
  ["fr", "starts_with", "Mercado", "Accepter la catégorie", /commence par «\sMercado\s». Tous les comptes/],
  ["de", "ends_with", "barrio", "Kategorie übernehmen", /mit „barrio“ endet. Alle Konten/],
] as const)("explains the %s match and scope without displaying nonexistent limits", async (locale, match_mode, description, name, reason) => {
  await loadCatalog(locale);
  setLocale(locale, {persist: false});
  const match = {...rule, match_mode, description, account_id: null, amount_min: null, amount_max: null, review_version: versions.bank};
  vi.mocked(reviewApi.bankReview).mockResolvedValue({...bank, rows: [{...bank.rows[0], category_rule_matches: [match]}]});
  render(<ReviewView connections={[]} />);
  await screen.findAllByRole("button", {name});
  expect(card("bank").getByRole("group", {name: /Comida/})).toHaveAccessibleDescription(reason);
  expect(writes()).toEqual([]);
});

it("offers neither queue a suggestion for invalid versions or a warning that arrives on refresh", async () => {
  const invalid = {category_rule_matches: [{...rule, review_version: "old"}]};
  vi.mocked(reviewApi.bankReview).mockResolvedValueOnce({...bank, rows: [{...bank.rows[0], ...invalid}]});
  vi.mocked(importsApi.importRows).mockResolvedValueOnce({...csv, results: [{...csv.results[0], ...invalid}]});
  const view = (isActive: boolean) => <ReviewView connections={[]} isActive={isActive} />;
  const {rerender} = render(view(true));
  await screen.findByText("Mercado semanal");
  expect(screen.queryByRole("button", accept)).toBeNull();
  rerender(view(false));
  rerender(view(true));
  await ready();
  const triggers = screen.getAllByRole("button", accept);
  const warning = {possible_duplicate: true, review: {...policy, can_select: false, warnings: ["possible-duplicate"] as const}};
  vi.mocked(reviewApi.bankReview).mockResolvedValueOnce({...bank, rows: [{...bank.rows[0], ...warning}]});
  vi.mocked(importsApi.importRows).mockResolvedValueOnce({...csv, results: [{...csv.results[0], ...warning}]});
  rerender(view(false));
  await act(async () => rerender(view(true)));
  expect(screen.queryByRole("button", accept)).toBeNull();
  expect(screen.getAllByRole("button", {name: /Posible duplicado/})).toHaveLength(2);
  for (const trigger of triggers) fireEvent.click(trigger);
  expect(writes()).toEqual([]);
});

it("never displays a different CSV page or its ordinary import actions", async () => {
  vi.mocked(importsApi.importRows).mockResolvedValue({...csv, page: 2, num_pages: 2});
  render(<ReviewView connections={[]} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo cargar el lote CSV. Los recuentos solo incluyen el banco.");
  expect(screen.queryByText("Mercado semanal")).toBeNull();
  expect(screen.queryByRole("button", {name: "Importar"})).toBeNull();
  expect(screen.queryByRole("button", accept)).toBeNull();
  expect(writes()).toEqual([]);
});

it("withholds both sources' suggestions during synchronization", async () => {
  const {rerender} = render(<ReviewView connections={[connection]} />);
  await screen.findByText("Mercado semanal");
  expect(screen.queryByRole("button", accept)).toBeNull();
  rerender(<ReviewView connections={[{...connection, sync_status: "idle"}]} />);
  await ready();
  expect(writes()).toEqual([]);
});

it.each(sources)("applies only the displayed %s version once, then undoes the receipt without booking", async (source) => {
  const pending = deferred<Response>();
  vi.mocked(fetch).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json({ok: true, partial: false}));
  render(<ReviewView connections={[]} privateAmounts />);
  await ready();
  const row = card(source);
  const offer = row.getByRole("group", {name: "Categoría sugerida · Comida"});
  expect(offer).toHaveAccessibleDescription("Tu regla coincide porque el concepto empieza por «Mercado». El importe cumple los límites de la regla. Solo esta cuenta");
  expect(document.body).not.toHaveTextContent(/24[,.]56|7[,.]18|50[,.]39/);
  expect(card("bank").getByRole("button", {name: "Importar movimiento"})).toBeDisabled();
  expect(card("csv").getByRole("button", {name: "Importar"})).toBeEnabled();
  const trigger = row.getByRole("button", accept);
  fireEvent.click(trigger);
  fireEvent.click(trigger);
  expect(screen.queryByRole("button", accept)).toBeNull();
  expect(screen.getByText("Aplicando…")).toHaveFocus();
  expect(writes()).toEqual([{url: endpoint, method: "POST",
    body: {rows: [{source, id: 41, version: versions[source], suggestion: true}]}}]);
  if (source === "csv") vi.mocked(importsApi.importRows).mockResolvedValueOnce({...csv, results: [{...csv.results[0], category, category_suggestion: null}]});
  else vi.mocked(reviewApi.bankReview).mockResolvedValueOnce({...bank, rows: [{...bank.rows[0], category, category_suggestion: null}]});
  await act(async () => pending.resolve(Response.json(applied)));
  const receipt = within(screen.getByRole("dialog", {name: "Resultado"}));
  expect(receipt.getByText(/La operación sigue pendiente/)).toHaveFocus();
  expect(row.getByRole("button", {name: "Categoría: Comida"})).toBeVisible();
  fireEvent.click(receipt.getByRole("button", {name: "Deshacer"}));
  expect(await receipt.findByText(/recuperado las categorías/)).toHaveFocus();
  expect(receipt.queryByRole("button", {name: "Deshacer"})).toBeNull();
  expect(writes()).toHaveLength(2);
  expect(writes()[1]).toEqual({url: undo, method: "POST", body: undefined});
  fireEvent.click(receipt.getByRole("button", {name: "Listo"}));
  expect(row.getByRole("button", {name: /Más detalles/})).toHaveFocus();
  expect(row.getByRole("button", accept)).toBeEnabled();
});

it.each(sources)("changes the %s draft by keyboard and prepares a separate exact rule for this account", async (source) => {
  const navigate = vi.fn();
  const review = render(<ReviewView connections={[]} navigateToSettings={navigate} />);
  await ready();
  const row = card(source);
  const change = {name: "Cambiar categoría"};
  fireEvent.click(row.getByRole("button", change));
  const input = row.getByRole("combobox");
  expect(input).toHaveFocus();
  expect(row.queryByRole("button", accept)).toBeNull();
  fireEvent.keyDown(input, {key: "Escape"});
  expect(row.getByRole("button", change)).toHaveFocus();
  fireEvent.click(row.getByRole("button", change));
  const search = row.getByRole("combobox");
  fireEvent.change(search, {target: {value: "Ocio"}});
  fireEvent.keyDown(search, {key: "Enter"});
  expect(row.getByRole("button", {name: "Categoría: Ocio"})).toHaveFocus();
  expect(row.queryByRole("button", accept)).toBeNull();
  expect(review.container.querySelector("[data-unsaved-draft]")).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();
  fireEvent.click(row.getByRole("button", {name: /Más detalles/}));
  expect(row.queryByRole("checkbox")).toBeNull();
  fireEvent.click(row.getByRole("button", {name: "Crear regla"}));
  const [query] = navigate.mock.calls[0];
  expect(query.toString()).toBe("focus=new-rule");
  review.unmount();
  openSettings(query);
  const editor = within(await screen.findByRole("dialog", {name: "Nueva regla"}));
  await waitFor(() => expect(editor.getByLabelText("Texto a reconocer")).toHaveValue(source === "bank" ? common.description : csv.results[0].description));
  expect(editor.getByLabelText("Aplicar en")).toHaveValue(String(account.id));
  expect(editor.getByLabelText("Coincidencia")).toHaveValue("exact");
  expect(editor.getByLabelText("Tipo")).toHaveValue("expense");
  expect(editor.getByLabelText("Categoría")).toHaveValue(String(other.id));
  expect(writes()).toEqual([]);
});

it.each(sources)("dismisses only this %s version locally, including across a refresh with identical evidence", async (source) => {
  const view = (isActive: boolean) => <ReviewView connections={[]} isActive={isActive} />;
  const {rerender, container} = render(view(true));
  await ready();
  const row = card(source);
  const otherSource = source === "bank" ? "csv" : "bank";
  fireEvent.click(row.getByRole("button", {name: "Descartar sugerencia"}));
  expect(row.getByRole("status")).toHaveTextContent("La operación sigue pendiente.");
  expect(row.getByRole("button", {name: "Elegir categoría"})).toHaveFocus();
  expect(row.queryByRole("button", accept)).toBeNull();
  expect(card(otherSource).getByRole("button", accept)).toBeVisible();
  expect(container.querySelector("[data-unsaved-draft]")).toBeNull();
  expect(reviewApi.bankReview).toHaveBeenCalledOnce();
  expect(importsApi.importRows).toHaveBeenCalledOnce();
  rerender(view(false));
  await act(async () => rerender(view(true)));
  expect(row.queryByRole("button", accept)).toBeNull();
  expect(writes()).toEqual([]);

  const version = "d".repeat(64);
  const next = {category_rule_matches: [{...rule, category: other, account_id: null, review_version: version}]};
  if (source === "csv") vi.mocked(importsApi.importRows).mockResolvedValue({...csv, results: [{...csv.results[0], ...next}]});
  else vi.mocked(reviewApi.bankReview).mockResolvedValue({...bank, rows: [{...bank.rows[0], ...next}]});
  rerender(view(false));
  await act(async () => rerender(view(true)));
  expect(row.getByRole("group", {name: "Categoría sugerida · Ocio"})).toHaveTextContent("Todas las cuentas");
  expect(writes()).toEqual([]);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(applied));
  await act(async () => fireEvent.click(row.getByRole("button", accept)));
  expect(writes()).toEqual([{url: endpoint, method: "POST", body: {rows: [{source, id: 41, version, suggestion: true}]}}]);
});

it.each(sources)("rechecks a %s conflict and never reapplies a replacement version on its own", async (source) => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({error: "Conflicto"}, {status: 409}));
  render(<ReviewView connections={[]} />);
  await ready();
  const staleButton = card(source).getByRole("button", accept);
  const update = {category_rule_matches: [{...rule, category: other, review_version: "e".repeat(64)}]};
  if (source === "csv") vi.mocked(importsApi.importRows).mockResolvedValue({...csv, results: [{...csv.results[0], ...update}]});
  else vi.mocked(reviewApi.bankReview).mockResolvedValue({...bank, rows: [{...bank.rows[0], ...update}]});
  fireEvent.click(staleButton);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("La lista ha cambiado o está sin actualizar.");
  expect(alert).toHaveFocus();
  expect(screen.queryByRole("button", {name: "Deshacer"})).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "Listo"}));
  expect(card(source).getByRole("group", {name: "Categoría sugerida · Ocio"})).toBeVisible();
  fireEvent.click(staleButton);
  expect(writes()).toHaveLength(1);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(applied));
  await act(async () => fireEvent.click(card(source).getByRole("button", accept)));
  expect(writes()[1].body).toEqual({rows: [{source, id: 41, version: "e".repeat(64), suggestion: true}]});
});

it("returns focus to the queue when the conflicting operation is gone", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({error: "Conflicto"}, {status: 409}));
  render(<ReviewView connections={[]} />);
  await ready();
  vi.mocked(reviewApi.bankReview).mockResolvedValueOnce({...bank, rows: []});
  fireEvent.click(card("bank").getByRole("button", accept));
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", {name: "Listo"}));
  await waitFor(() => expect(document.getElementById("review-workspace")).toHaveFocus());
  expect(writes()).toHaveLength(1);
});

it("does not reopen an old receipt after leaving during acceptance", async () => {
  const pending = deferred<Response>();
  vi.mocked(fetch).mockReturnValueOnce(pending.promise);
  const view = (isActive: boolean) => <ReviewView connections={[]} isActive={isActive} />;
  const {rerender} = render(view(true));
  await ready();
  fireEvent.click(card("bank").getByRole("button", accept));
  expect(screen.getByRole("dialog")).toBeVisible();
  rerender(view(false));
  vi.mocked(reviewApi.bankReview).mockResolvedValueOnce({...bank, rows: [{...bank.rows[0], category, category_suggestion: null}]});
  await act(async () => pending.resolve(Response.json(applied)));
  rerender(view(true));
  await screen.findByRole("button", {name: "Categoría: Comida"});
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(writes()).toHaveLength(1);
});

it.each(sources)("preserves another %s draft when rereading the row after acceptance", async (source) => {
  const second = {id: 42, description: "Mercado nocturno", category_suggestion: null};
  if (source === "bank") vi.mocked(reviewApi.bankReview).mockResolvedValue({...bank, rows: [bank.rows[0], {...bank.rows[0], ...second}]});
  else vi.mocked(importsApi.importRows).mockResolvedValue({...csv, results: [csv.results[0], {...csv.results[0], ...second}]});
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(applied));
  const view = render(<ReviewView connections={[]} />);
  await ready();
  const draft = within(document.querySelector<HTMLElement>(`[data-review-item="${source}:42"]`)!);
  fireEvent.click(draft.getByRole("button", {name: "Elegir categoría"}));
  fireEvent.click(draft.getByRole("option", {name: "Ocio"}));
  fireEvent.click(card(source).getByRole("button", accept));
  await screen.findByRole("button", {name: "Deshacer"});
  expect(draft.getByRole("button", {name: "Categoría: Ocio"})).toBeVisible();
  expect(view.container.querySelector("[data-unsaved-draft]")).toBeTruthy();
  expect(writes()[0].body).toEqual({rows: [{source, id: 41, version: versions[source], suggestion: true}]});
});

it("keeps the original undo id on retry without exposing the server error", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(applied))
    .mockResolvedValueOnce(Response.json({error: "24,56 EUR"}, {status: 503}))
    .mockResolvedValueOnce(Response.json({ok: true, partial: false}));
  render(<ReviewView privateAmounts connections={[]} />);
  await ready();
  fireEvent.click(card("csv").getByRole("button", accept));
  fireEvent.click(await screen.findByRole("button", {name: "Deshacer"}));
  const message = await screen.findByRole("alert");
  expect(message).toHaveTextContent("No se pudo completar el cambio.");
  expect(document.body).not.toHaveTextContent(/24[,.]56/);
  fireEvent.click(screen.getByRole("button", {name: "Deshacer"}));
  await screen.findByText(/recuperado las categorías/);
  expect(writes().map(({url}) => url)).toEqual([endpoint, undo, undo]);
});

it.each([
  {result: {application_id: 0, total: 1}},
  {result: {application_id: 23, total: 2}},
  {partial: false},
])("never offers a misleading undo or success for an inconsistent receipt %j", async (receipt) => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ok: true, ...receipt}));
  render(<ReviewView connections={[]} />);
  await ready();
  fireEvent.click(card("bank").getByRole("button", accept));
  expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo completar el cambio.");
  expect(screen.queryByRole("button", {name: "Deshacer"})).toBeNull();
  expect(screen.getByRole("button", {name: "Ver historial de reglas"})).toBeEnabled();
  expect(writes()).toHaveLength(1);
});

it("keeps a later edit on partial undo and sends only a static history destination to Settings", async () => {
  const navigate = vi.fn();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(applied)).mockResolvedValueOnce(Response.json({ok: true, partial: true}));
  const view = render(<ReviewView connections={[]} navigateToSettings={navigate} />);
  await ready();
  vi.mocked(reviewApi.bankReview)
    .mockResolvedValueOnce({...bank, rows: [{...bank.rows[0], category, category_suggestion: null}]})
    .mockResolvedValueOnce({...bank, rows: [{...bank.rows[0], category: other, category_suggestion: null}]});
  fireEvent.click(card("bank").getByRole("button", accept));
  fireEvent.click(await screen.findByRole("button", {name: "Deshacer"}));
  expect(await screen.findByText(/La operación cambió después/)).toHaveFocus();
  expect(card("bank").getByRole("button", {name: "Categoría: Ocio"})).toBeVisible();
  expect(screen.queryByRole("button", {name: "Deshacer"})).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "Ver historial de reglas"}));
  const [query] = navigate.mock.calls[0];
  expect(query.toString()).toBe("focus=rules&settings_section=rule-history");
  view.unmount();
  openSettings(query);
  const history = await screen.findByRole("region", {name: "Historial de aplicaciones"});
  expect(history).toHaveFocus();
  expect(writes().map(({url}) => url)).toEqual([endpoint, undo]);
});

it.each(sources)("does not offer %s rules on an offline copy, during a new read or after a failed read", async (source) => {
  const path = source === "csv" ? "/api/imports/61/rows/?page=1&status=pending" : "/api/bank-review/";
  savePayload(path, source === "csv" ? csv : bank);
  const read = deferred<never>();
  if (source === "csv") vi.mocked(importsApi.importRows)
    .mockResolvedValueOnce(readCachedGet<ImportRowsPayload>(path)!.payload).mockReturnValueOnce(read.promise);
  else vi.mocked(reviewApi.bankReview)
    .mockResolvedValueOnce(readCachedGet<BankReviewPayload>(path)!.payload).mockReturnValueOnce(read.promise);
  discardPayload(path);
  const view = (isActive: boolean) => <ReviewView connections={[]} isActive={isActive} />;
  const {rerender} = render(view(true));
  await screen.findByText("Actualizar categorías");
  expect(card(source).queryByRole("button", accept)).toBeNull();
  rerender(view(false));
  rerender(view(true));
  expect(screen.queryByRole("button", accept)).toBeNull();
  await act(async () => read.reject(new Error("Sin respuesta")));
  expect(screen.queryByRole("button", accept)).toBeNull();
  fireEvent.click(await screen.findByRole("button", {name: "Reintentar"}));
  await ready();
  expect(writes()).toEqual([]);
});

it.each(sources)("keeps %s undo available even when reading the applied category fails", async (source) => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(applied)).mockResolvedValueOnce(Response.json({ok: true, partial: false}));
  render(<ReviewView connections={[]} />);
  await ready();
  if (source === "bank") vi.mocked(reviewApi.bankReview).mockRejectedValueOnce(new Error("Offline"));
  else vi.mocked(importsApi.importRows).mockRejectedValueOnce(new Error("Offline"));
  fireEvent.click(card(source).getByRole("button", accept));
  const result = within(screen.getByRole("dialog"));
  expect(await result.findByRole("alert")).toHaveTextContent("No se pudieron comprobar las categorías.");
  expect(screen.queryByRole("button", accept)).toBeNull();
  fireEvent.click(result.getByRole("button", {name: "Deshacer"}));
  expect(await result.findByText(/recuperado las categorías/)).toBeVisible();
  expect(writes().map(({url}) => url)).toEqual([endpoint, undo]);
});

it("keeps the explicit rule picker available without preselecting a proposed destination or adding the suggestion flag", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(applied));
  render(<ReviewView connections={[]} />);
  await ready();
  fireEvent.click(screen.getByRole("button", {name: "Reglas"}));
  fireEvent.click(screen.getByRole("button", {name: /Mercado.*Comida/}));
  const sheet = within(screen.getByRole("dialog"));
  const [first, second] = sheet.getAllByRole("checkbox");
  expect(first).not.toBeChecked();
  expect(second).not.toBeChecked();
  expect(sheet.getByRole("button", {name: "Selecciona las operaciones"})).toBeDisabled();
  fireEvent.click(sheet.getByRole("checkbox", {name: /Mercado semanal/}));
  fireEvent.click(sheet.getByRole("button", {name: "Aplicar a 1 pendiente"}));
  await sheet.findByText(/La operación sigue pendiente/);
  expect(writes()).toEqual([{url: endpoint, method: "POST", body: {rows: [{source: "csv", id: 41, version: versions.csv}]}}]);
});

it("rejects a stale, unreferenced or multi-row suggestion even at the write boundary", async () => {
  const {result} = renderHook(() => useReviewData([]));
  await waitFor(() => expect(result.current.rows).toBe(csv));
  const row = {source: "bank", id: 41, version: versions.bank, suggestion: true} as const;
  const otherRow = {...row, source: "csv", version: versions.csv} as const;
  for (const [id, rows] of [[7, [row, otherRow]], [7, [{...row, version: versions.csv}]], [9, [row]],
    [7, [{...otherRow, id: 999}]]] as const) {
    expect(result.current.changeRule(id, [...rows])).toBeUndefined();
  }
  expect(writes()).toEqual([]);
});

it.each(sources)("does not send the proposed category in the normal %s confirmation", async (source) => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ok: true, removed: [41]}));
  render(<ReviewView connections={[]} />);
  await ready();
  const row = card(source);
  if (source === "bank") {
    const confirm = row.getByRole("button", {name: "Importar movimiento"});
    expect(confirm).toBeDisabled();
    fireEvent.click(row.getByRole("button", {name: "Cambiar categoría"}));
    fireEvent.click(row.getByRole("option", {name: "Ocio"}));
    await act(async () => fireEvent.click(confirm));
    expect(writes()).toEqual([{url: "/api/bank-review/41/confirm/", method: "POST",
      body: {category: other.id, refund_for: "", remember_category: false}}]);
  } else {
    await act(async () => fireEvent.click(row.getByRole("button", {name: "Importar"})));
    expect(writes()).toEqual([{url: "/api/import-rows/41/confirm/", method: "POST",
      body: {category: "", new_category: "", new_subcategory: ""}}]);
  }
});

it.each(sources)("keeps %s safe import independent of suggestions, even with an agreeing bank prediction", async (source) => {
  const predicted = {...bank.rows[0], suggested_category: category,
    prediction: {category, confidence: 1, reason: "Histórica", status: "suggested"}};
  const unrelated = {...bank.rows[0], id: 42, description: "Otra compra", category: other, category_suggestion: null};
  vi.mocked(reviewApi.bankReview).mockResolvedValue({...bank, rows: [predicted, unrelated]});
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ok: true, removed: [], failed: []}));
  render(<ReviewView connections={[]} />);
  await ready();
  expect(card("bank").getByRole("button", {name: "Importar movimiento"})).toBeDisabled();
  fireEvent.click(screen.getByRole("button", {name: "Ver por origen"}));
  expect(screen.queryByRole("button", accept)).toBeNull();
  const name = source === "bank" ? "Importar 1 del banco" : "Importar 1 del CSV";
  await act(async () => fireEvent.click(screen.getByRole("button", {name})));
  expect(writes()).toEqual([source === "bank" ?
    {url: "/api/bank-review/bulk/", method: "POST", body: {action: "import_safe", rows: [42]}} :
    {url: "/api/imports/61/confirm/", method: "POST", body: {expected_count: 1}}]);
});

it("hides suggestions in selection mode and leaves the CSV category empty on explicit bulk import", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ok: true, removed: [41], failed: []}));
  render(<ReviewView connections={[]} />);
  await ready();
  const prior = card("csv").getByRole("button", accept);
  fireEvent.click(screen.getByRole("button", {name: "Más opciones de revisión"}));
  fireEvent.click(screen.getByRole("button", {name: "Seleccionar"}));
  fireEvent.click(prior);
  expect(screen.queryByRole("button", accept)).toBeNull();
  expect(screen.queryByText(/Categoría sugerida/)).toBeNull();
  expect(card("bank").queryByRole("checkbox")).toBeNull();
  const csvBox = card("csv").getByRole("checkbox");
  expect(csvBox).not.toBeChecked();
  fireEvent.click(csvBox);
  fireEvent.click(screen.getByRole("button", {name: "Acciones"}));
  await act(async () => fireEvent.click(screen.getByRole("button", {name: "Importar filas seleccionadas"})));
  expect(writes()).toEqual([{url: "/api/imports/61/bulk/", method: "POST",
    body: {action: "confirm", rows: [41], categories: {"41": ""}}}]);
});

it("rechecks the CSV page after the last bank poll reveals a duplicate", async () => {
  const refresh = vi.fn(async () => undefined);
  vi.useFakeTimers();
  try {
    const {result, rerender} = renderHook((status) => useReviewData([{...connection, sync_status: status}], true, refresh),
      {initialProps: "syncing"});
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(result.current.rows).toBe(csv);
    const queued = deferred<ImportRowsPayload>();
    vi.mocked(importsApi.importRows).mockReturnValueOnce(queued.promise);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    rerender("idle");
    expect(refresh).toHaveBeenCalledOnce();
    expect(result.current.canSuggest("csv", 41)).toBe(false);
    const changed = {...csv.results[0], possible_duplicate: true, category_suggestion: null};
    await act(async () => queued.resolve({...csv, results: [changed]}));
    expect(result.current.rows?.results).toEqual([changed]);
    expect(writes()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps old bank suggestions locked when the CSV page disappears before the last bank poll resolves", async () => {
  vi.useFakeTimers();
  try {
    const {result, rerender} = renderHook((status) => useReviewData([{...connection, sync_status: status}], true, async () => {}),
      {initialProps: "syncing"});
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(result.current.rows).toBe(csv);
    const pending = deferred<BankReviewPayload>();
    vi.mocked(reviewApi.bankReview).mockReturnValueOnce(pending.promise);
    vi.mocked(importsApi.importRows).mockRejectedValueOnce(new ApiError("Gone", 404));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    rerender("idle");
    expect(reviewApi.bankReview).toHaveBeenCalledTimes(2);
    expect(result.current.canSuggest("bank", 41)).toBe(false);
    expect(result.current.canSuggest("csv", 41)).toBe(false);
    await act(async () => pending.resolve(bank));
    expect(result.current.canSuggest("bank", 41)).toBe(true);
    expect(result.current.canSuggest("csv", 41)).toBe(false);
    expect(writes()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["wrong batch", {...csv, batch: {...batch, id: 62}, results: [{...csv.results[0], batch_id: 62}]}],
  ["wrong page", {...csv, page: 2, num_pages: 2}],
  ["row from another batch", {...csv, results: [{...csv.results[0], batch_id: 62}]}],
] satisfies [string, ImportRowsPayload][])("rejects an inconsistent CSV response before displaying or confirming it (%s)", async (_, payload) => {
  vi.mocked(importsApi.importRows).mockResolvedValueOnce(payload);
  const {result} = renderHook(() => useReviewData([]));
  await waitFor(() => expect(result.current.query?.batchId).toBe(batch.id));
  await waitFor(() => expect(result.current.csvRowsPending).toBe(false));
  expect(result.current.rows).toBeNull();
  expect(result.current.error).toBe("No se pudo cargar el lote CSV.");
  const request = {source: "csv", batchId: batch.id, bulk: {action: "import_safe"}} as const;
  await act(async () => expect(await result.current.submit(request, vi.fn())).toBe(false));
  expect(writes()).toHaveLength(0);
  await act(async () => result.current.reload());
  expect(result.current.rows).toBe(csv);
  expect(result.current.error).toBe("");
});

it("uses the last available CSV page when the server clamps an empty page", async () => {
  const {result} = renderHook(() => useReviewData([]));
  await waitFor(() => expect(result.current.rows).toBe(csv));
  const last = {...csv, page: 2, num_pages: 2, has_previous: true, results: [{...csv.results[0], id: 101}]};
  vi.mocked(importsApi.importRows).mockResolvedValueOnce(last);
  await act(async () => result.current.selectCsvBatch(batch.id, "pending", 2));
  expect(result.current.query?.page).toBe(2);
  // Another tab cleared page two. The server now returns its last page.
  await act(async () => result.current.reload());
  expect(result.current.rows).toBe(csv);
  expect(result.current.query).toEqual({batchId: batch.id, page: 1, filter: "pending"});
  expect(result.current.canSuggest("csv", 41)).toBe(true);
});

it.each(sources)("revalidates both queues when a rule disappears during %s acceptance", async (source) => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({error: "Conflicto"}, {status: 409}));
  render(<ReviewView connections={[]} />);
  await ready();
  const removed = {category_rule_matches: [], category_suggestion: null};
  vi.mocked(reviewApi.bankReview).mockResolvedValueOnce({...bank, rows: [{...bank.rows[0], ...removed}]});
  vi.mocked(importsApi.importRows).mockResolvedValueOnce({...csv, results: [{...csv.results[0], ...removed}]});
  fireEvent.click(card(source).getByRole("button", accept));
  await screen.findByRole("alert");
  await act(async () => fireEvent.click(screen.getByRole("button", {name: "Listo"})));
  expect(screen.queryAllByRole("button", accept)).toHaveLength(0);
  expect(writes()).toHaveLength(1);
});

it("keeps the newer CSV decision after closing a receipt, leaving and returning during a delayed read", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(applied));
  const view = (isActive: boolean) => <ReviewView connections={[]} isActive={isActive} />;
  const {rerender} = render(view(true));
  await ready();
  const delayed = deferred<ImportRowsPayload>();
  vi.mocked(importsApi.importRows).mockReturnValueOnce(delayed.promise);
  await act(async () => fireEvent.click(card("csv").getByRole("button", accept)));
  fireEvent.click(screen.getByRole("button", {name: "Listo"}));
  expect(card("csv").queryByRole("button", accept)).toBeNull();
  rerender(view(false));
  vi.mocked(importsApi.importRows).mockResolvedValueOnce({...csv, results: [{...csv.results[0], category: other, category_suggestion: null}]});
  await act(async () => rerender(view(true)));
  const choice = {name: "Categoría: Ocio"};
  expect(card("csv").getByRole("button", choice)).toBeVisible();
  await act(async () => delayed.resolve(csv));
  expect(card("csv").getByRole("button", choice)).toBeVisible();
  expect(card("csv").queryByRole("button", accept)).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(writes()).toHaveLength(1);
});

it.each(sources)("exposes the %s receipt and undo before a slow reread and ignores the earlier response", async (source) => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(applied)).mockResolvedValueOnce(Response.json({ok: true, partial: false}));
  render(<ReviewView connections={[]} />);
  await ready();
  const delayedBank = deferred<BankReviewPayload>();
  const delayedCsv = deferred<ImportRowsPayload>();
  if (source === "bank") vi.mocked(reviewApi.bankReview).mockReturnValueOnce(delayedBank.promise);
  else vi.mocked(importsApi.importRows).mockReturnValueOnce(delayedCsv.promise);
  await act(async () => fireEvent.click(card(source).getByRole("button", accept)));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByRole("button", {name: "Listo"})).toBeEnabled();
  await act(async () => fireEvent.click(dialog.getByRole("button", {name: "Deshacer"})));
  expect(dialog.getByRole("status")).toHaveTextContent(/recuperado las categorías/);
  fireEvent.click(dialog.getByRole("button", {name: "Listo"}));
  await act(async () => {
    delayedBank.resolve({...bank, rows: [{...bank.rows[0], category}]});
    delayedCsv.resolve({...csv, results: [{...csv.results[0], category}]});
  });
  await ready();
  expect(writes().map(({url}) => url)).toEqual([endpoint, undo]);
});
