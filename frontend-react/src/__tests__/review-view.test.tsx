import {deferred, expectPendingButton} from "../test-fixtures/async";
import {createAccountAndCategory} from "../test-fixtures/catalog";
import {savePayload, discardPayload} from "../shared/api/offline";
import {setLocale} from "../shared/i18n/locale";
import {submitReview} from "../features/review/submitReview";
import {act, fireEvent, render, renderHook, screen, waitFor, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {settingsApi} from "../features/settings/api";
import {ReviewView} from "../features/review/ReviewView";
import {useReviewData} from "../features/review/useReviewData";
import {toPreparedCsvReview} from "../features/review/adapters/csvReviewAdapter";
import {ApiError, readCachedGet} from "../shared/api/client";
import {rememberRuleForReview} from "../shared/lib/reviewRuleHandoff";
import type {Connection} from "../shared/model/accounts";
import type {ImportPayload, ImportRowsPayload} from "../shared/model/imports";
import type {Transaction} from "../shared/model/transactions";
import type {BankReviewPayload} from "../features/review/types";

const apiMock = vi.hoisted(() => ({
  applyReviewRule: vi.fn(),
  undoCategoryRule: vi.fn(),
  bankReview: vi.fn(),
  bankReviewAction: vi.fn(),
  bankReviewBulk: vi.fn(),
  bankTransferOptions: vi.fn(),
  confirmImportBatch: vi.fn(),
  previewSafeBatch: vi.fn(),
  deleteImportBatch: vi.fn(),
  importBulk: vi.fn(),
  importRowAction: vi.fn(),
  importRows: vi.fn(),
  imports: vi.fn(),
  syncBank: vi.fn(),
  uploadImport: vi.fn(),
}));

vi.mock("../shared/api/categoryRules", () => ({undoCategoryRule: apiMock.undoCategoryRule}));
vi.mock("../features/review/api", () => ({reviewApi: apiMock}));
vi.mock("../shared/api/banking", () => ({bankingApi: apiMock}));
vi.mock("../shared/api/imports", async (original) => ({
  ...await original<typeof import("../shared/api/imports")>(),
  importsApi: apiMock,
}));

Object.defineProperty(window, "scrollTo", {value: vi.fn(), writable: true});

const {account, category} = createAccountAndCategory();

const emptyBank: BankReviewPayload = {rows: [], unlinked_transfers: [], categories: [category], refund_candidates: []};

const bankPayload: BankReviewPayload = {
  rows: [{
    id: 41,
    bank_account: {id: 9, display_name: "Principal", account},
    booking_date: "2026-07-10",
    description: "Compra bancaria",
    amount: 24.5,
    kind: "expense",
    currency: "EUR",
    category: null,
    suggested_category: category,
    prediction: null,
    possible_duplicate: false,
    possible_transfer: true,
    fee_transaction_id: null,
    status: "pending",
  }],
  unlinked_transfers: [],
  categories: [category],
  refund_candidates: [],
};

const refundCandidate: Transaction = {
  id: 77,
  kind: "expense",
  kind_display: "Gasto",
  amount: 24.5,
  signed_amount: -24.5,
  date: "2026-07-08",
  description: "Compra anterior",
  notes: "",
  account,
  category,
  source: "manual",
  source_display: "Manual",
  refund_for_id: null,
  is_refund: false,
  is_transfer: false,
  tags: [],
  attachments: [],
};

const emptyImports: ImportPayload = {
  profiles: [],
  default_profile_id: 0,
  batches: [],
  accounts: [account],
};

const csvImports: ImportPayload = {
  profiles: [],
  default_profile_id: 0,
  accounts: [account],
  batches: [{
    id: 61,
    filename: "movimientos.csv",
    account,
    profile: null,
    status: "review",
    status_display: "En revisión",
    created_at: "2026-07-11T10:00:00Z",
    pending_count: 1,
    row_count: 1,
  }],
};

const csvRows: ImportRowsPayload = {
  batch: csvImports.batches[0],
  count: 1,
  page: 1,
  num_pages: 1,
  has_next: false,
  has_previous: false,
  categories: [category],
  results: [{
    id: 71,
    batch_id: 61,
    row_number: 2,
    date: "2026-07-09",
    description: "Compra CSV",
    amount: 15,
    kind: "expense",
    category: null,
    possible_duplicate: false,
    status: "pending",
    status_display: "Pendiente",
    transaction_id: null,
  }],
};

const connection = (id: number): Connection => ({
  id,
  bank_name: `Banco ${id}`,
  bank_country: "ES",
  status: "linked",
  status_display: "Conectado",
  sync_status: "idle",
  sync_status_display: "Preparado",
  sync_started_at: "",
  sync_started_at_display: "",
  last_synced_at: "",
  last_synced_at_display: "",
  last_error: "",
  authorized_until: "",
  accounts: [account],
});

function finishExit(card: HTMLElement) {
  const event = new Event("transitionend", {bubbles: true});
  Object.defineProperty(event, "propertyName", {value: "grid-template-rows"});
  fireEvent(card, event);
}

function chooseOcio(card: HTMLElement, name = "Elegir categoría") {
  fireEvent.click(within(card).getByRole("button", {name}));
  const input = within(card).getByRole("combobox", {name: "Categoría"});
  fireEvent.change(input, {target: {value: "Ocio"}});
  fireEvent.keyDown(input, {key: "Enter"});
}

function reviewAction(name: string) {
  fireEvent.click(screen.getByRole("button", {name: "Más opciones de revisión"}));
  fireEvent.click(within(screen.getByRole("dialog", {name: "Revisión"})).getByRole("button", {name}));
}

function closeSheet() {
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name: "Cerrar"}));
}

function showOrigin(name: "Todos" | "Banco" | "CSV") {
  fireEvent.click(screen.getByRole("button", {name: "Más opciones de revisión"}));
  fireEvent.click(within(screen.getByRole("group", {name: "Origen"})).getByRole("button", {name}));
}

async function openSelectionActions() {
  const title = {name: "Acciones de selección"};
    const trigger = screen.getByRole("button", {name: "Acciones"});
    trigger.focus();
    fireEvent.click(trigger);
  return screen.findByRole("dialog", title);
}

async function confirmSafe(source: "csv" | "bank") {
  const name = source === "csv" ? /^Importar \d+ del CSV$/ : /^Importar \d+ del banco$/;
  if (!screen.queryByRole("dialog")) fireEvent.click(screen.getByRole("button", {name: "Más opciones de revisión"}));
  const open = await screen.findByRole("button", {name: "Confirmar movimientos sin avisos"});
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  const button = await screen.findByRole("button", {name});
  await act(async () => { fireEvent.click(button); });
  return button;
}

function offlineReview<T>(path: string, payload: T): T {
  savePayload(path, payload);
  const cached = readCachedGet<T>(path)!.payload;
  discardPayload(path);
  return cached;
}

function resetReviewApi() {
  vi.clearAllMocks();
  apiMock.bankReview.mockReset().mockResolvedValue(emptyBank);
  apiMock.imports.mockReset().mockResolvedValue(emptyImports);
  apiMock.bankTransferOptions.mockReset().mockResolvedValue({ok: true, candidates: []});
  apiMock.bankReviewAction.mockReset().mockResolvedValue({ok: true, message: "", removed: []});
  apiMock.bankReviewBulk.mockReset().mockResolvedValue({ok: true, message: "", removed: [], failed: []});
  apiMock.importRowAction.mockReset().mockResolvedValue({ok: true, message: ""});
  apiMock.importBulk.mockReset().mockResolvedValue({ok: true, message: "", removed: [], failed: []});
  apiMock.previewSafeBatch.mockReset().mockResolvedValue({batch: {id: 61, pending_count: 2}, safe_count: 2});
  apiMock.confirmImportBatch.mockReset().mockResolvedValue({ok: true, message: "Lote confirmado", imported: 1});
  apiMock.deleteImportBatch.mockReset().mockResolvedValue({ok: true, message: "Lote eliminado"});
  apiMock.importRows.mockReset().mockResolvedValue(csvRows);
  apiMock.syncBank.mockReset().mockResolvedValue({ok: true});
  apiMock.uploadImport.mockReset().mockResolvedValue({ok: true, batch: csvImports.batches[0]});
}

describe("ReviewView", () => {
  const profile = {
    id: 17,
    name: "Perfil de pruebas",
    delimiter: ",",
    date_format: "%Y-%m-%d",
    date_column: "date",
    description_column: "description",
    amount_column: "amount",
    category_column: "category",
    subcategory_column: "subcategory",
  };
  const initialImports = {...emptyImports, profiles: [profile], default_profile_id: profile.id};
  const uploadedBatch = {...csvImports.batches[0], id: 92, filename: "nuevo.csv", profile};
  const ocio = {...category, id: 3, name: "Ocio", display_name: "Ocio", sort_order: 2};
  const secondRow = {...csvRows.results[0], id: 72, row_number: 3, description: "Segunda compra CSV"};
  const skippedTransfer = {...bankPayload.rows[0], status: "skipped", possible_transfer: true};
  const manualPair = {
    candidate_type: "transfer_group" as const,
    candidate_id: "existing-pair",
    source: "existing_pair" as const,
    outgoing: {bank_transaction_id: null, transaction_id: 801, account: {id: account.id, name: account.name}, booking_date: "2026-07-10", description: "Traspaso manual", amount: 24.5},
    incoming: {bank_transaction_id: null, transaction_id: 802, account: {id: 10, name: "Cuenta ahorro"}, booking_date: "2026-07-11", description: "Traspaso manual", amount: 24.5},
    transfer_amount: 24.5,
    fee_amount: 0,
    requires_fee_confirmation: false,
    days_apart: 1,
  };
  const incomeCategory = {...category, kind: "income" as const};
  const incomeRow = {...bankPayload.rows[0], kind: "income" as const, category: incomeCategory, suggested_category: incomeCategory, possible_transfer: false};
  const preparedPayload = {...bankPayload, rows: [{...bankPayload.rows[0], possible_transfer: false}]};
  const csvRowsWithOptions = {...csvRows, categories: [category, ocio]};
  const twoPendingRows = {...csvRowsWithOptions, batch: {...csvRows.batch, pending_count: 2, row_count: 2},
    count: 2, results: [csvRows.results[0], secondRow]};

  afterEach(() => {vi.restoreAllMocks();});

  beforeEach(resetReviewApi);

  it("keeps ambiguous CSV paths out of automatic decisions and lets the user choose by history", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    const twins = [8, 9].map((id) => ({...category, id, name: "Comida", display_name: "Comida", transaction_count: id === 8 ? 12 : 1}));
    apiMock.importRows.mockResolvedValue({...csvRows, categories: [ocio, ...twins], results: [
      {...csvRows.results[0], category_choice: {parent: "Comida", child: "", ids: [8, 9]}},
    ]});
    render(<ReviewView connections={[]} />);
    const card = within((await screen.findByText("Compra CSV")).closest<HTMLElement>("[data-review-item]")!);
    fireEvent.click(screen.getByRole("button", {name: "Con aviso 1"}));
    expect(card.getByText(/Varias categorías coinciden con «Comida»/)).toBeVisible();
    expect(card.getByRole("button", {name: "Importar"})).toBeDisabled();
    fireEvent.click(card.getByRole("button", {name: "Elegir categoría"}));
    const input = card.getByRole("combobox");
    expect(card.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "#8 · Comida · 12 movimientos", "#9 · Comida · 1 movimiento", "Ocio",
    ]);
    fireEvent.keyDown(input, {key: "ArrowDown"});
    fireEvent.keyDown(input, {key: "ArrowDown"});
    fireEvent.keyDown(input, {key: "Enter"});
    expect(card.getByText("#9 · Comida")).toBeVisible();
    expect(card.queryByText(/Varias categorías/)).not.toBeInTheDocument();
    fireEvent.click(card.getByRole("button", {name: "Importar"}));
    await waitFor(() => expect(apiMock.importRowAction).toHaveBeenCalledWith(71, {
      action: "confirm", input: {category: "9", new_category: "", new_subcategory: ""},
    }));
  });

  it.each(["csv", "bank"])("keeps a cached %s queue read-only until its categories are live", async (source) => {
    const csv = source === "csv";
    const bank = {...preparedPayload, rows: [{...preparedPayload.rows[0], category, comparison: null}]};
    const rows = {...csvRows, results: [{...csvRows.results[0], category, comparison: null}]};
    const path = "/api/imports/61/rows/?page=1&status=pending";
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csv ? offlineReview(path, rows) : rows).mockResolvedValue(rows);
    apiMock.bankReview.mockResolvedValueOnce(csv ? bank : offlineReview("/api/bank-review/", bank)).mockResolvedValue(bank);
    render(<ReviewView connections={[]} />);
    const action = await screen.findByRole("button", {name: csv ? "Importar" : "Importar movimiento"});
    const current = await screen.findByRole("button", {name: csv ? "Importar movimiento" : "Importar"});
    expect(current).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(action);
    expect(apiMock.importRowAction).not.toHaveBeenCalled();
    expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
    expect(action).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("region", {name: "Confirmación rápida"})).toHaveTextContent("1 movimiento listo");
    fireEvent.click(await screen.findByRole("button", {name: "Actualizar categorías"}));
    await waitFor(() => expect(action).not.toHaveAttribute("aria-disabled", "true"));
    expect(screen.getByRole("region", {name: "Confirmación rápida"})).toHaveTextContent("2 movimientos listos");
  });

  describe("rules applied only to the current pending rows", () => {
    const rule = {id: 7, description: "Compra local", category, priority: 1, match_mode: "contains" as const,
      kind: "expense" as const, amount_min: null, amount_max: null, account_id: null};
    const bankMatch = {...preparedPayload, rows: [{...preparedPayload.rows[0], comparison: null, category_rule_matches: [{...rule, review_version: "b".repeat(64)}]}]};
    const csvMatch = {...csvRowsWithOptions, results: [{...csvRows.results[0], comparison: null, category_rule_matches: [{...rule, review_version: "c".repeat(64)}]}]};
    const open = async () => {
      fireEvent.click(screen.getByRole("button", {name: "Reglas"}));
      const button = await screen.findByRole("button", {name: /Compra local/});
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      return within(screen.getByRole("dialog"));
    };

    beforeEach(() => {
      rememberRuleForReview(rule);
      apiMock.bankReview.mockResolvedValue(bankMatch);
      apiMock.importRows.mockResolvedValue(csvMatch);
      apiMock.imports.mockResolvedValue(csvImports);
      apiMock.applyReviewRule.mockReset().mockResolvedValue({result: {application_id: 17, total: 1}});
      apiMock.undoCategoryRule.mockReset().mockResolvedValue({partial: false});
    });

    const linkedRule = "http://localhost/?tab=review&focus=review-rules&rule=7";

    it.each(["bank", "catalog", "page"])("waits for a live %s refresh on a second visit, even with cached rows", async (source) => {
      if (source === "catalog") apiMock.imports.mockResolvedValueOnce({...csvImports, batches: []});
      const view = (isActive: boolean) => <ReviewView connections={[]} routeKey={linkedRule} isActive={isActive} />;
      const {rerender} = render(view(true));
      await screen.findByRole("checkbox", {name: /Compra bancaria/});
      rerender(view(false));
      const read = source === "bank" ? apiMock.bankReview : source === "catalog" ? apiMock.imports : apiMock.importRows;
      read.mockRejectedValueOnce(new Error("Sin respuesta"));
      await act(async () => rerender(view(true)));
      expect(apiMock.bankReview).toHaveBeenCalledTimes(2);
      const retry = screen.getByRole("button", {name: "Actualizar revisión"});
      expect(screen.queryByRole("checkbox")).toBeNull();
      apiMock.bankReview.mockResolvedValue({...bankMatch, rows: [{...bankMatch.rows[0], category_rule_matches: [
        ...bankMatch.rows[0].category_rule_matches, {...rule, id: 8, category: ocio, review_version: "d".repeat(64)},
      ]}]});
      fireEvent.click(retry);
      expect(await screen.findByRole("checkbox", {name: /Compra bancaria/})).not.toBeChecked();
      expect(screen.getByRole("checkbox", {name: /Compra CSV/})).toBeChecked();
      expect(apiMock.applyReviewRule).not.toHaveBeenCalled();
      expect(apiMock.bankReview).toHaveBeenLastCalledWith(expect.objectContaining({cache: "reload"}));
      expect(apiMock.imports).toHaveBeenLastCalledWith(expect.objectContaining({cache: "reload"}));
      expect(apiMock.importRows.mock.lastCall?.[2]).toMatchObject({cache: "reload"});
    });

    it("opens the new match without marking it if the rule changed after the preview", async () => {
      const updated = {...rule, category: ocio, review_version: "f".repeat(64)};
      apiMock.bankReview.mockResolvedValue({...bankMatch, rows: [{...bankMatch.rows[0], category_rule_matches: [updated]}]});
      apiMock.imports.mockResolvedValue({...csvImports, batches: []});
      render(<ReviewView connections={[]} routeKey={linkedRule} />);
      expect(await screen.findByRole("checkbox", {name: /Compra bancaria/})).not.toBeChecked();
      const sheet = within(screen.getByRole("dialog"));
      expect(sheet.getByText(/Compra local · Ocio/)).toBeVisible();
      expect(sheet.getByText(/La regla ha cambiado/)).toBeVisible();
      expect(sheet.getByRole("button", {name: "Selecciona las operaciones"})).toBeDisabled();
      expect(apiMock.applyReviewRule).not.toHaveBeenCalled();
    });

    it("also requires explicit selection for different conditions or a link without its original preview", async () => {
      for (const previous of [{...rule, amount_min: 5}, {...rule, id: 8}]) {
        rememberRuleForReview(previous);
        const {unmount} = render(<ReviewView connections={[]} routeKey={linkedRule} />);
        const bank = await screen.findByRole("checkbox", {name: /Compra bancaria/});
        expect(bank).not.toBeChecked();
        expect(screen.getByRole("checkbox", {name: /Compra CSV/})).not.toBeChecked();
        fireEvent.click(bank);
        expect(screen.getByRole("button", {name: "Aplicar a 1 pendiente"})).toBeEnabled();
        unmount();
      }
      expect(apiMock.applyReviewRule).not.toHaveBeenCalled();
    });

    it("does not mark rows in a replacement batch even if both files have the same name", async () => {
      const view = (isActive: boolean) => <ReviewView connections={[]} routeKey={linkedRule} isActive={isActive} />;
      const {rerender} = render(view(true));
      expect(await screen.findByRole("checkbox", {name: /Compra CSV/})).toBeChecked();
      rerender(view(false));
      const other = {...csvImports.batches[0], id: 64};
      apiMock.imports.mockResolvedValueOnce({...csvImports, batches: [other]});
      apiMock.importRows.mockRejectedValueOnce(new ApiError("Lote eliminado", 404)).mockResolvedValueOnce({
        ...csvMatch, batch: other, results: [{...csvMatch.results[0], id: 94, batch_id: other.id}],
      });
      rerender(view(true));
      const csv = await screen.findByRole("checkbox", {name: /Compra CSV/});
      expect(csv).not.toBeChecked();
      expect(within(screen.getByRole("dialog")).getByText(/lote 64/)).toBeVisible();
      expect(screen.getByRole("checkbox", {name: /Compra bancaria/})).toBeChecked();
      fireEvent.click(csv);
      expect(screen.getByRole("button", {name: "Aplicar a 2 pendientes"})).toBeEnabled();
      expect(apiMock.applyReviewRule).not.toHaveBeenCalled();
    });

    it("clears the linked rule when navigating within Review with the sheet still open", async () => {
      const {rerender} = render(<ReviewView connections={[]} routeKey={linkedRule} />);
      await screen.findByRole("checkbox", {name: /Compra bancaria/});
      rerender(<ReviewView connections={[]} routeKey="http://localhost/?tab=review&focus=bank-review" />);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(screen.getByRole("button", {name: "Reglas"}));
      expect(screen.queryByRole("checkbox")).toBeNull();
      expect(screen.getByRole("button", {name: /Compra local/})).toBeVisible();
    });

    it("opens a linked rule after both sources load, keeps flagged rows unchecked and does not apply on entry", async () => {
      let finish!: (data: typeof csvMatch) => void;
      apiMock.importRows.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
      apiMock.bankReview.mockResolvedValue({...bankMatch, rows: [{...bankMatch.rows[0], possible_transfer: true}]});
      render(<ReviewView connections={[]} routeKey="http://localhost/?tab=review&focus=review-rules&rule=7" />);
      await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledOnce());
      const sheet = within(screen.getByRole("dialog"));
      expect(sheet.queryByRole("checkbox")).toBeNull();
      await act(async () => finish(csvMatch));
      expect(await sheet.findByRole("button", {name: "Aplicar a 1 pendiente"})).toBeEnabled();
      expect(sheet.getByRole("checkbox", {name: /Compra CSV/})).toBeChecked();
      expect(sheet.getByRole("checkbox", {name: /Compra bancaria/})).not.toBeChecked();
      expect(apiMock.applyReviewRule).not.toHaveBeenCalled();
      fireEvent.click(sheet.getByRole("button", {name: "Reglas"}));
      expect(sheet.getByRole("button", {name: /Compra local/})).toBeEnabled();
      expect(sheet.queryByRole("checkbox")).toBeNull();
    });

    it("keeps a missing rule separate from other matches and handles repeat visits to the same rule", async () => {
      const view = (id: number, active = true) => <ReviewView connections={[]} routeKey={`http://localhost/?tab=review&focus=review-rules&rule=${id}`} isActive={active} />;
      const {rerender} = render(view(71));
      await waitFor(() => expect(screen.getByText(/La regla elegida no coincide/)).toBeVisible());
      fireEvent.click(screen.getByRole("button", {name: "Ver todas las coincidencias"}));
      expect(screen.getByRole("button", {name: /Compra local/})).toBeEnabled();
      rerender(view(7));
      expect(await screen.findByRole("button", {name: "Aplicar a 2 pendientes"})).toBeEnabled();
      rerender(view(7, false));
      expect(screen.queryByRole("dialog")).toBeNull();
      rerender(view(7));
      expect(await screen.findByRole("button", {name: "Aplicar a 2 pendientes"})).toBeEnabled();
      expect(apiMock.applyReviewRule).not.toHaveBeenCalled();
    });

    it("retries a failed CSV read before selecting the rule from Settings", async () => {
      apiMock.importRows.mockRejectedValueOnce(new Error("No disponible"));
      render(<ReviewView connections={[]} routeKey="http://localhost/?tab=review&focus=review-rules&rule=7" />);
      const retry = await screen.findByRole("button", {name: "Actualizar revisión"});
      expect(screen.queryByRole("button", {name: /Aplicar a/})).toBeNull();
      fireEvent.click(retry);
      expect(await screen.findByRole("button", {name: "Aplicar a 2 pendientes"})).toBeEnabled();
      expect(apiMock.applyReviewRule).not.toHaveBeenCalled();
    });

    it("opens the remaining CSV when the last visited batch disappeared during a rule handoff", async () => {
      const current = {...csvImports.batches[0], id: 64, filename: "nuevo.csv"};
      const {result} = renderHook(() => useReviewData([], true, undefined, undefined, linkedRule));
      await waitFor(() => expect(result.current.rows?.batch.id).toBe(61));
      apiMock.imports.mockResolvedValueOnce({...csvImports, batches: [current]});
      apiMock.importRows.mockRejectedValueOnce(new ApiError("Lote eliminado", 404)).mockResolvedValueOnce({
        ...csvMatch, batch: current, results: [{...csvMatch.results[0], batch_id: current.id}],
      });
      act(() => result.current.reload());
      await waitFor(() => expect(result.current.rows?.batch.id).toBe(64));
      expect(apiMock.importRows).toHaveBeenLastCalledWith(64, expect.any(URLSearchParams), expect.objectContaining({cache: "reload"}));
      expect(result.current.csvRowsPending).toBe(false);
      expect(result.current.error).toBe("");
      expect(apiMock.applyReviewRule).not.toHaveBeenCalled();
    });

    it("locks both queues until rule changes are read back", async () => {
      const {result} = renderHook(() => useReviewData([]));
      await waitFor(() => expect(result.current.rows).toEqual(csvMatch));
      let finish!: (rows: ImportRowsPayload) => void;
      apiMock.importRows.mockReturnValueOnce(new Promise((resolve) => {finish = resolve;}));
      await act(async () => {
        void result.current.changeRule(7, [
          {source: "bank", id: 41, version: "b".repeat(64)}, {source: "csv", id: 71, version: "c".repeat(64)},
        ]);
      });
      expect(apiMock.importRows).toHaveBeenCalledTimes(2);
      expect(apiMock.bankReview).toHaveBeenCalledTimes(2);
      expect(result.current.bankActions).toContain("batch");
      expect(result.current.csvActions).toContain("batch");
      await act(async () => finish(csvMatch));
      expect(result.current.bankActions).not.toContain("batch");
      expect(result.current.csvActions).not.toContain("batch");
    });

    it("applies the rule once including an explicitly selected flagged row", async () => {
      apiMock.bankReview.mockResolvedValue({...bankMatch, rows: [{...bankMatch.rows[0], possible_transfer: true}]});
      let finish!: () => void;
      apiMock.applyReviewRule.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({result: {application_id: 17, total: 2}});
      }));
      render(<ReviewView connections={[]} privateAmounts />);
      await screen.findByText("Compra CSV");
      const sheet = await open();
      expect(sheet.getByRole("checkbox", {name: /Compra CSV/})).toBeChecked();
      const bank = sheet.getByRole("checkbox", {name: /Compra bancaria/});
      expect(bank).not.toBeChecked();
      expect(screen.getByRole("dialog")).not.toHaveTextContent(/24[,.]50|15[,.]00/);
      fireEvent.click(bank);
      const apply = sheet.getByRole("button", {name: "Aplicar a 2 pendientes"});
      fireEvent.click(apply);
      fireEvent.click(apply);
      await waitFor(() => expect(apiMock.applyReviewRule).toHaveBeenCalledOnce());
      expect(apiMock.applyReviewRule.mock.calls[0][1]).toHaveLength(2);
      expect(apiMock.applyReviewRule).toHaveBeenCalledWith(7, expect.arrayContaining([
        {source: "csv", id: 71, version: "c".repeat(64)}, {source: "bank", id: 41, version: "b".repeat(64)},
      ]));
      finish();
      expect(await screen.findByText(/Siguen pendientes/)).toBeVisible();
      fireEvent.click(screen.getByRole("button", {name: "Deshacer"}));
      expect(await screen.findByText(/recuperado las categorías/)).toBeVisible();
      expect(apiMock.undoCategoryRule).toHaveBeenCalledWith(7, 17);
      expect(apiMock.importRows).toHaveBeenCalledTimes(3);
      expect(apiMock.bankReview).toHaveBeenCalledTimes(3);
      expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
      expect(apiMock.importRowAction).not.toHaveBeenCalled();
    });

    it("keeps local drafts out of the request and disables decisions if the new category could not be read", async () => {
      render(<ReviewView connections={[]} />);
      const csv = within((await screen.findByText("Compra CSV")).closest<HTMLElement>("[data-review-item]")!);
      fireEvent.click(csv.getByRole("button", {name: "Elegir categoría"}));
      fireEvent.click(await csv.findByRole("option", {name: "Ocio"}));
      const sheet = await open();
      expect(sheet.getByRole("checkbox", {name: /Compra CSV/})).toBeDisabled();
      expect(sheet.getByText("Se conserva tu borrador")).toBeVisible();
      apiMock.bankReview.mockRejectedValueOnce(new Error("Sin conexión"));
      fireEvent.click(sheet.getByRole("button", {name: "Aplicar a 1 pendiente"}));
      fireEvent.click(await screen.findByRole("button", {name: "Listo"}));
      expect(apiMock.applyReviewRule).toHaveBeenCalledWith(7, [{source: "bank", id: 41, version: "b".repeat(64)}]);
      expect(csv.getByRole("button", {name: /Ocio/})).toBeVisible();
      fireEvent.click(screen.getByRole("button", {name: "Reglas"}));
      expect(await screen.findByRole("button", {name: "Actualizar revisión"})).toBeEnabled();
      expect(screen.getByRole("button", {name: /Compra local/})).toBeDisabled();
    });

    it("discards the selection on conflict and refreshes the matches before retrying", async () => {
      apiMock.applyReviewRule.mockRejectedValueOnce(new ApiError("La regla o los pendientes han cambiado.", 409));
      render(<ReviewView connections={[]} />);
      await screen.findByText("Compra CSV");
      const sheet = await open();
      apiMock.bankReview.mockResolvedValue({...bankMatch, rows: []});
      fireEvent.click(sheet.getByRole("button", {name: "Aplicar a 2 pendientes"}));
      expect(await sheet.findByRole("alert")).toHaveTextContent("La regla o los pendientes han cambiado.");
      await waitFor(() => expect(sheet.getByRole("button", {name: /Compra local/})).toHaveTextContent("1 coincidencia"));
      expect(sheet.queryByRole("button", {name: /Aplicar a/})).toBeNull();
      expect(apiMock.applyReviewRule).toHaveBeenCalledOnce();
    });

    it("waits for a pending undo from Settings before revalidating either queue, even on a lost response", async () => {
      const view = (active: boolean) => <ReviewView connections={[]} isActive={active} />;
      const {rerender} = render(view(true));
      await screen.findByText("Compra CSV");
      const bank = screen.getByRole("button", {name: "Importar movimiento"});
      const csv = screen.getByRole("button", {name: "Importar"});
      rerender(view(false));
      const {undoCategoryRule} = await vi.importActual<typeof import("../shared/api/categoryRules")>("../shared/api/categoryRules");
      let loseResponse!: (error: Error) => void;
      vi.spyOn(globalThis, "fetch").mockReturnValueOnce(new Promise((_, reject) => {loseResponse = reject;}));
      const undo = undoCategoryRule(7, 18);
      apiMock.bankReview.mockRejectedValueOnce(new Error("Banco sin actualizar"));
      apiMock.importRows.mockRejectedValueOnce(new Error("CSV sin actualizar"));
      rerender(view(true));
      try {
        expect(bank).toHaveAttribute("aria-disabled", "true");
        expect(csv).toHaveAttribute("aria-disabled", "true");
        expect(apiMock.bankReview).toHaveBeenCalledOnce();
        expect(apiMock.importRows).toHaveBeenCalledOnce();
      } finally {
        await act(async () => {
          loseResponse(new Error("Respuesta perdida"));
          await expect(undo).rejects.toThrow("Respuesta perdida");
        });
      }
      const retry = await screen.findByRole("button", {name: "Reintentar"});
      expect(bank).toHaveAttribute("aria-disabled", "true");
      expect(csv).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(bank);
      fireEvent.click(csv);
      expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
      expect(apiMock.importRowAction).not.toHaveBeenCalled();
      fireEvent.click(retry);
      await waitFor(() => {
        expect(bank).not.toHaveAttribute("aria-disabled", "true");
        expect(csv).not.toHaveAttribute("aria-disabled", "true");
      });
    });

    it("keeps a failed CSV refresh recoverable after a successful rule on the bank queue", async () => {
      render(<ReviewView connections={[]} />);
      await screen.findByText("Compra CSV");
      const applyTo = async (origin: "CSV" | "Banco") => {
        showOrigin(origin);
        const sheet = await open();
        fireEvent.click(sheet.getByRole("button", {name: "Aplicar a 1 pendiente"}));
        fireEvent.click(await screen.findByRole("button", {name: "Listo"}));
      };
      apiMock.importRows.mockRejectedValueOnce(new Error("CSV sin actualizar"));
      await applyTo("CSV");
      expect(screen.getByRole("button", {name: "Importar"})).toHaveAttribute("aria-disabled", "true");
      await applyTo("Banco");
      expect(screen.getByRole("button", {name: "Importar movimiento"})).not.toHaveAttribute("aria-disabled", "true");
      showOrigin("Todos");
      expect(screen.getByRole("button", {name: "Importar"})).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("button", {name: "Actualizar categorías"})).toBeEnabled();
      fireEvent.click(screen.getByRole("button", {name: "Reglas"}));
      fireEvent.click(await screen.findByRole("button", {name: "Actualizar revisión"}));
      await waitFor(() => expect(screen.getByRole("button", {name: /Compra local/})).toBeEnabled());
      fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
      expect(screen.getByRole("button", {name: "Importar"})).not.toHaveAttribute("aria-disabled", "true");
    });

    it("blocks cached rows after a rule changed in Settings until each source has been refreshed", async () => {
      const view = (active: boolean) => <ReviewView connections={[]} isActive={active} />;
      const {rerender} = render(view(true));
      await screen.findByText("Compra CSV");
      const bank = screen.getByRole("button", {name: "Importar movimiento"});
      const csv = screen.getByRole("button", {name: "Importar"});
      rerender(view(false));
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({result: {application_id: 18, total: 2}}));
      await settingsApi.applyCategoryRule(7, "e".repeat(64));
      let failRead!: (error: Error) => void;
      apiMock.bankReview.mockReturnValueOnce(new Promise((_, reject) => {failRead = reject;}));
      apiMock.importRows.mockRejectedValueOnce(new Error("CSV sin actualizar"));
      rerender(view(true));
      expect(bank).toHaveAttribute("aria-disabled", "true");
      expect(screen.queryByText("Actualizar categorías")).toBeNull();
      failRead(new Error("Banco sin actualizar"));
      const retry = await screen.findByRole("button", {name: "Reintentar"});
      expect(bank).toHaveAttribute("aria-disabled", "true");
      expect(csv).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(bank);
      fireEvent.click(csv);
      expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
      expect(apiMock.importRowAction).not.toHaveBeenCalled();
      apiMock.importRows.mockRejectedValueOnce(new Error("CSV sin actualizar"));
      fireEvent.click(retry);
      await waitFor(() => expect(bank).not.toHaveAttribute("aria-disabled", "true"));
      await screen.findByText("CSV sin actualizar");
      expect(csv).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
      await waitFor(() => expect(csv).not.toHaveAttribute("aria-disabled", "true"));
    });

    it.each(["conflicto", "respuesta perdida", "deshacer"])("bloquea categorías sin verificar tras %s y un fallo de lectura", async (failure) => {
      render(<ReviewView connections={[]} />);
      await screen.findByText("Compra CSV");
      const sheet = await open();
      if (failure === "deshacer") {
        fireEvent.click(sheet.getByRole("button", {name: "Aplicar a 2 pendientes"}));
        await sheet.findByRole("button", {name: "Deshacer"});
        apiMock.undoCategoryRule.mockRejectedValueOnce(new Error("Sin respuesta"));
      } else {
        apiMock.applyReviewRule.mockRejectedValueOnce(failure === "conflicto" ? new ApiError("Volver a comprobar", 409) : new Error("Sin respuesta"));
      }
      apiMock.bankReview.mockRejectedValueOnce(new Error("Sin red"));
      apiMock.importRows.mockRejectedValueOnce(new Error("Sin red"));
      fireEvent.click(sheet.getByRole("button", {name: failure === "deshacer" ? "Deshacer" : "Aplicar a 2 pendientes"}));
      await sheet.findByText(failure === "conflicto" ? "Volver a comprobar" : "Sin respuesta");
      fireEvent.click(sheet.getByRole("button", {name: "Cerrar"}));
      const bank = screen.getByRole("button", {name: "Importar movimiento"});
      const csv = screen.getByRole("button", {name: "Importar"});
      expect(bank).toHaveAttribute("aria-disabled", "true");
      expect(csv).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(bank);
      fireEvent.click(csv);
      expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
      expect(apiMock.importRowAction).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
      await waitFor(() => {
        expect(bank).not.toHaveAttribute("aria-disabled", "true");
        expect(csv).not.toHaveAttribute("aria-disabled", "true");
      });
    });

    it("respects the visible source and keeps older matches read-only", async () => {
      apiMock.importRows.mockResolvedValue({...csvMatch, results: [{...csvMatch.results[0], category_rule_matches: [rule]}]});
      render(<ReviewView connections={[]} />);
      await screen.findByText("Compra CSV");
      showOrigin("CSV");
      const sheet = await open();
      expect(sheet.queryByRole("checkbox", {name: /Compra bancaria/})).toBeNull();
      expect(sheet.getByRole("checkbox", {name: /Compra CSV/})).toBeDisabled();
      expect(sheet.queryByRole("button", {name: /Aplicar a/})).toBeNull();
      expect(sheet.getByText("Requiere revisión individual")).toBeVisible();
    });
  });


  it("refreshes the account and overview snapshot after a confirmation even if the user left Revisión", async () => {
    apiMock.bankReview.mockResolvedValue(preparedPayload);
    const refresh = vi.fn().mockResolvedValue(undefined);
    let resolve!: () => void;
    apiMock.bankReviewAction.mockImplementationOnce(() => new Promise((done) => {
      resolve = () => done({ok: true, removed: [41]});
    }));
    const view = (isActive: boolean) => <ReviewView connections={[]} refreshConnections={refresh} isActive={isActive} />;
    const {rerender} = render(view(true));
    fireEvent.click(await screen.findByRole("button", {name: "Importar movimiento"}));
    expect(refresh).not.toHaveBeenCalled();
    rerender(view(false));
    await act(async () => resolve());
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(apiMock.bankReview).toHaveBeenCalledTimes(1);
  });

  describe("isolation between simultaneous review actions", () => {
    it.each(["retry", "cancel"])("keeps a confirmed CSV row out of a failed or cancelled page change (%s)", async (mode) => {
    const first = {...csvRows, results: [...csvRows.results, secondRow], count: 3, num_pages: 2, has_next: true};
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("GET de confirmación"))
      .mockImplementationOnce(() => mode === "retry" ? Promise.reject(new Error("GET de página")) : new Promise(() => {}));
    apiMock.importRowAction.mockResolvedValue({ok: true, removed: [71]});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(first));
    const skip = () => result.current.submit({source: "csv", sourceId: 71, kind: "skip"}, vi.fn());
    await act(async () => {await skip();});
    await act(async () => result.current.selectCsvBatch(61, "pending", 2));
    if (mode === "cancel") await act(async () => result.current.selectCsvBatch(61));
    expect(result.current.csvRowsPending).toBe(false);
    expect(result.current.rows?.results).toEqual([secondRow]);
    await act(async () => {await skip();});
    expect(apiMock.importRowAction).toHaveBeenCalledOnce();
  });

  it.each(["write", "bank"])("keeps an error after returning to the same batch (%s)", async (failure) => {
    const other = {...csvRows.batch, id: 62};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [csvRows.batch, other]});
    apiMock.importRows.mockImplementation(async (id: number) => id === 62 ? {...csvRows, batch: other, results: []} : csvRows);
    let finish!: () => void;
    apiMock.importRowAction.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => failure === "write" ? reject(new Error("No se guardó 71")) : resolve({ok: true, removed: [71]});
    }));
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(csvRows));
    let pending!: Promise<boolean>;
    act(() => {pending = result.current.submit({source: "csv", sourceId: 71, kind: "skip"}, vi.fn());});
    await act(async () => result.current.selectCsvBatch(62));
    await act(async () => result.current.selectCsvBatch(61));
    apiMock.bankReview.mockRejectedValueOnce(new Error("No se pudo actualizar Banco"));
    await act(async () => {finish(); await pending;});
    expect(result.current.query?.batchId).toBe(61);
    const message = result.current.error || result.current.csvActionFeedback?.message;
    expect(message).toContain(failure === "write" ? "No se guardó 71" : "No se pudo actualizar Banco");
  });

  it("retires a linked transfer even when its confirmation read is superseded and the next one fails", async () => {
    const before = {...preparedPayload, rows: [{...preparedPayload.rows[0], id: 42}], unlinked_transfers: [skippedTransfer]};
    let finish!: () => void;
    apiMock.bankReview.mockResolvedValueOnce(before)
      .mockImplementationOnce(() => new Promise((resolve) => {finish = () => resolve(before);}))
      .mockRejectedValueOnce(new Error("No hay lectura bancaria"));
    apiMock.bankReviewAction.mockResolvedValueOnce({ok: true, removed: [skippedTransfer.id]})
      .mockResolvedValueOnce({ok: true, removed: [42]});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.bank).toEqual(before));
    let previous!: Promise<boolean>;
    await act(async () => {
      previous = result.current.submit({source: "bank", sourceId: skippedTransfer.id, kind: "transfer", input: {
        candidate_id: manualPair.candidate_id, candidate_type: "transfer_group", confirm_fee: false,
      }}, vi.fn());
    });
    expect(apiMock.bankReview).toHaveBeenCalledTimes(2);
    await act(async () => {await result.current.submit({source: "bank", sourceId: 42, kind: "skip"}, vi.fn());});
    await act(async () => {finish(); await previous;});
    expect(result.current.bank?.unlinked_transfers).toEqual([]);
    expect(result.current.bank?.rows).toEqual([]);
    expect(result.current.bankActionFeedback?.message).toContain("No hay lectura bancaria");
  });

  it("defers requests and motion for a CSV write settled while hidden until a fresh visit", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockResolvedValueOnce({...csvRows, results: [], count: 0});
    let finish!: () => void;
    apiMock.importRowAction.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ok: true, removed: [71]});
    }));
    const {result, rerender} = renderHook((active) => useReviewData([], active), {initialProps: true});
    await waitFor(() => expect(result.current.rows).toEqual(csvRows));
    let pending!: Promise<boolean>;
    const exit = vi.fn();
    act(() => {pending = result.current.submit({source: "csv", sourceId: 71, kind: "skip"}, exit);});
    rerender(false);
    await act(async () => {finish(); await pending;});
    expect(apiMock.imports).toHaveBeenCalledOnce();
    expect(apiMock.bankReview).toHaveBeenCalledOnce();
    expect(apiMock.importRows).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    expect(result.current.rows?.results).toEqual([]);
    rerender(true);
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledTimes(2));
    expect(result.current.rows?.results).toEqual([]);
    expect(apiMock.importRowAction).toHaveBeenCalledOnce();
  });

  it("records the category actually sent when the edit and submit share an event", async () => {
    const row = {...csvRows.results[0], category};
    const first = {...csvRowsWithOptions, results: [row]};
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(first).mockRejectedValue(new Error("No disponible"));
    apiMock.importRowAction.mockResolvedValue({ok: true, removed: []});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(first));
    const prepared = toPreparedCsvReview(row, first.batch)!;
    await act(async () => {
      result.current.editDraft(prepared, {category: String(ocio.id)});
      await result.current.submit({
        source: "csv", sourceId: 71, kind: "category", input: {category: ocio.id, new_category: "", new_subcategory: ""},
      }, vi.fn());
    });
    act(() => result.current.editDraft(prepared, {category: String(category.id)}));
    await act(async () => {await result.current.submit({source: "csv", batchId: 61, bulk: {action: "import_safe"}}, vi.fn());});
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
    expect(result.current.csvDrafts[71]?.draft.category).toBe(String(category.id));
  });

  it("offers a read-only retry when the batch catalog loaded but CSV rows failed", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockRejectedValueOnce(new Error("Lectura incompleta")).mockResolvedValue(csvRows);
    render(<ReviewView connections={[]} />);
    await screen.findByText("Lectura incompleta");
    expect(screen.queryByText("Todo revisado.")).toBeNull();
    expect(screen.getByRole("group", {name: "Filtrar revisión"})).not.toHaveTextContent("0");
    fireEvent.click(screen.getByRole("button", {name: "Con aviso"}));
    expect(screen.queryByText("Sin avisos.")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Lectura incompleta")).not.toBeInTheDocument();
    expect(apiMock.importRowAction).not.toHaveBeenCalled();
  });

  it("only reports an empty review after the selected CSV page has answered", async () => {
    const page = deferred<ImportRowsPayload>();
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockReturnValueOnce(page.promise);
    render(<ReviewView connections={[]} />);
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalled());
    const filters = screen.getByRole("group", {name: "Filtrar revisión"});
    expect(filters).not.toHaveTextContent("0");
    expect(screen.queryByText("Todo revisado.")).toBeNull();
    page.resolve({...csvRows, count: 0, results: []});
    expect(await screen.findByText("Todo revisado.")).toBeVisible();
    expect(within(filters).getByRole("button", {name: "Pendientes 0"})).toBeVisible();
  });

  it("announces both unavailable queues together when the CSV page fails last", async () => {
    const page = deferred<ImportRowsPayload>();
    apiMock.bankReview.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockReturnValueOnce(page.promise);
    render(<ReviewView connections={[]} />);
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).toBeNull();
    page.reject(new TypeError("Load failed"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/banco ni del CSV/);
    expect(screen.queryByText("Todo revisado.")).toBeNull();
  });

  it("only a successful independent read can put a confirmed row back in the queue", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockResolvedValueOnce(csvRows)
      .mockRejectedValueOnce(new Error("Reintento fallido")).mockResolvedValueOnce(csvRows);
    apiMock.importRowAction.mockResolvedValue({ok: true, removed: [71]});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(csvRows));
    await act(async () => {await result.current.submit({source: "csv", sourceId: 71, kind: "skip"}, vi.fn());});
    expect(result.current.rows?.results).toEqual([]);
    await act(async () => result.current.reload());
    expect(result.current.error).toContain("Reintento fallido");
    expect(result.current.rows?.results).toEqual([]);
    await act(async () => result.current.reload());
    expect(result.current.rows).toEqual(csvRows);
    expect(result.current.error).toBe("");
    expect(apiMock.importRowAction).toHaveBeenCalledOnce();
  });

  it.each(["write", "refresh"] as const)("retains a failed %s even when another CSV row saves in parallel", async (failure) => {
      const both = {...csvRows, results: [...csvRows.results, secondRow]};
      apiMock.imports.mockResolvedValue(csvImports);
      apiMock.importRows.mockResolvedValue(both);
      let finish!: () => void;
      apiMock.importRowAction.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => failure === "write" ? reject(new Error("Falló la fila 71")) : resolve({ok: true, removed: []});
      })).mockResolvedValueOnce({ok: true, message: "Guardada la segunda fila"});
      const {result} = renderHook(() => useReviewData([]));
      await waitFor(() => expect(result.current.rows).toEqual(both));
      const save = (sourceId: number) => result.current.submit({
        source: "csv", sourceId, kind: "category", input: {category: "3", new_category: "", new_subcategory: ""},
      }, vi.fn());
      let first!: Promise<boolean>;
      act(() => {first = save(71);});
      await act(async () => {await save(72);});
      if (failure === "refresh") apiMock.importRows.mockRejectedValueOnce(new Error("Falló la fila 71"));
      await act(async () => {finish(); await first;});
      expect(result.current.csvActionFeedback).toMatchObject({kind: "error", message: expect.stringContaining("Falló la fila 71")});
      expect(apiMock.importRowAction).toHaveBeenCalledTimes(2);
    });

    it("keeps the confirmed category as the baseline if refresh fails and the user reverts it", async () => {
      const row = {...csvRows.results[0], category};
      const first = {...csvRowsWithOptions, results: [row]};
      apiMock.imports.mockResolvedValue(csvImports);
      apiMock.importRows.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("No disponible"));
      const {result} = renderHook(() => useReviewData([]));
      await waitFor(() => expect(result.current.rows).toEqual(first));
      const prepared = toPreparedCsvReview(row, first.batch)!;
      act(() => result.current.editDraft(prepared, {category: String(ocio.id)}));
      await act(async () => {await result.current.submit({
        source: "csv", sourceId: 71, kind: "category", input: {category: String(ocio.id), new_category: "", new_subcategory: ""},
      }, vi.fn());});
      expect(result.current.csvActionFeedback?.message).toContain("No disponible");
      act(() => result.current.editDraft(prepared, {category: String(category.id)}));
      await act(async () => {await result.current.submit({source: "csv", batchId: 61, bulk: {action: "import_safe"}}, vi.fn());});
      expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
      expect(result.current.csvDrafts[71]?.draft.category).toBe(String(category.id));
      act(() => result.current.editDraft(prepared, {category: String(ocio.id)}));
      await act(async () => {await result.current.submit({source: "csv", batchId: 61, bulk: {action: "import_safe"}}, vi.fn());});
      expect(apiMock.confirmImportBatch).toHaveBeenCalledOnce();
    });

    it("never confirms saved bank values over a local change, but accepts explicit selected categories", async () => {
      apiMock.bankReview.mockResolvedValue({...preparedPayload, categories: [category, ocio]});
      render(<ReviewView connections={[]} />);
      const card = (await screen.findByText("Compra bancaria")).closest("article")!;
      fireEvent.click(within(card).getByRole("button", {name: /Categoría:|Elegir categoría/}));
      const categoryInput = within(card).getByRole("combobox", {name: "Categoría"});
      fireEvent.change(categoryInput, {target: {value: "Ocio"}});
      fireEvent.keyDown(categoryInput, {key: "Enter"});
      await confirmSafe("bank");
      expect(apiMock.bankReviewBulk).not.toHaveBeenCalled();
      expect(await screen.findByRole("alert")).toHaveTextContent(/cambios sin guardar/i);
      closeSheet();
      reviewAction("Seleccionar");
      fireEvent.click(within(card).getByRole("checkbox", {name: "Seleccionar Compra bancaria"}));
      fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Importar movimientos seleccionados"}));
      await waitFor(() => expect(apiMock.bankReviewBulk).toHaveBeenCalledWith({action: "confirm", rows: [41], categories: {41: "3"}}));
    });

    async function openBankOnlySelection() {
      apiMock.bankReview.mockResolvedValue(preparedPayload);
      apiMock.imports.mockResolvedValue(csvImports);
      render(<ReviewView connections={[]} />);
      await screen.findByText("Compra CSV");
      showOrigin("Banco");
      expect(screen.queryByText("Compra CSV")).not.toBeInTheDocument();
      reviewAction("Seleccionar");
      fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Compra bancaria"}));
      return openSelectionActions();
    }

    it("only submits the bank selection when CSV rows are hidden", async () => {
      const actions = await openBankOnlySelection();
      await act(async () => {
        fireEvent.click(within(actions).getByRole("button", {name: "Importar movimientos seleccionados"}));
      });
      expect(apiMock.bankReviewBulk).toHaveBeenCalledExactlyOnceWith({action: "confirm", rows: [41], categories: {41: "2"}});
      expect(apiMock.importBulk).not.toHaveBeenCalled();
      expect(apiMock.importRowAction).not.toHaveBeenCalled();
      expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
    });

    it("excludes hidden CSV actions and clears both selections on cancel", async () => {
      const actions = await openBankOnlySelection();
      expect(within(actions).getByRole("button", {name: "Importar movimientos seleccionados"})).toBeEnabled();
      expect(within(actions).queryByRole("button", {name: "Importar filas seleccionadas"})).not.toBeInTheDocument();
      closeSheet();
      fireEvent.click(screen.getByRole("button", {name: "Cancelar selección"}));
      showOrigin("Todos");
      reviewAction("Seleccionar");
      expect(screen.getByRole("checkbox", {name: "Seleccionar Compra CSV"})).not.toBeChecked();
      expect(screen.getByRole("checkbox", {name: "Seleccionar Compra bancaria"})).not.toBeChecked();
    });

    it("updates batch counts without erasing a newer page after a late import and failed row refresh", async () => {
      const second = {...csvRows, page: 2, num_pages: 2, has_previous: true, results: [secondRow]};
      const after = {...csvImports, batches: [{...csvRows.batch, pending_count: 0}]};
      apiMock.imports.mockResolvedValueOnce(csvImports).mockResolvedValue(after);
      apiMock.importRows.mockResolvedValueOnce(csvRows).mockResolvedValueOnce(second).mockRejectedValue(new Error("Error de lectura"));
      let finish!: () => void;
      apiMock.importRowAction.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ok: true, removed: [71]});
      }));
      const {result} = renderHook(() => useReviewData([]));
      await waitFor(() => expect(result.current.rows).toEqual(csvRows));
      let previous!: Promise<boolean>;
      const exit = vi.fn();
      act(() => {previous = result.current.submit({source: "csv", sourceId: 71, kind: "skip"}, exit);});
      await act(async () => result.current.selectCsvBatch(61, "all", 2));
      expect(result.current.rows).toEqual(second);
      await act(async () => {finish(); await previous;});
      expect(result.current.rows).toEqual(second);
      expect(result.current.imports).toEqual(after);
      expect(result.current.query).toMatchObject({filter: "all", page: 2});
      expect(result.current.csvRowsPending).toBe(false);
      expect(result.current.error).toContain("Error de lectura");
      expect(exit).not.toHaveBeenCalled();
    });

    it("cancels a suspended CSV page and resumes its intent when the tab becomes active", async () => {
      const first = {...csvRows, num_pages: 2, has_next: true};
      const second = {...first, page: 2, has_next: false, has_previous: true, results: [secondRow]};
      apiMock.imports.mockResolvedValue(csvImports);
      let stale!: (data: ImportRowsPayload) => void;
      apiMock.importRows.mockResolvedValueOnce(first)
        .mockImplementationOnce(() => new Promise((resolve) => {stale = resolve;})).mockResolvedValue(second);
      const {result, rerender} = renderHook((active) => useReviewData([], active), {initialProps: true});
      await waitFor(() => expect(result.current.rows).toEqual(first));
      act(() => result.current.selectCsvBatch(61, "pending", 2));
      const signal: AbortSignal = apiMock.importRows.mock.calls[1][2].signal;
      rerender(false);
      expect(signal.aborted).toBe(true);
      rerender(true);
      await waitFor(() => expect(result.current.rows).toEqual(second));
      const [batch, params] = apiMock.importRows.mock.calls[2];
      expect(batch).toBe(61);
      expect(params.get("page")).toBe("2");
      expect(params.get("status")).toBe("pending");
      await act(async () => stale(first));
      expect(result.current.query?.page).toBe(2);
      expect(result.current.rows).toEqual(second);
      expect(result.current.csvRowsPending).toBe(false);
      expect(apiMock.importRows).toHaveBeenCalledTimes(3);
    });
  });

  describe("independent queue refresh", () => {
    it("does not offer an already imported row again when revisiting its batch and both reads fail", async () => {
      const prepared = {...csvRows, results: [...csvRows.results, secondRow]};
      const away = {...csvRows, batch: {...csvRows.batch, id: 62}, results: []};
      let finish!: () => void;
      apiMock.imports.mockResolvedValue(csvImports);
      apiMock.importRows.mockResolvedValueOnce(prepared).mockResolvedValueOnce(away).mockResolvedValueOnce(prepared);
      apiMock.importRowAction.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ok: true, removed: [71]});
      }));
      const {result} = renderHook(() => useReviewData([]));
      await waitFor(() => expect(result.current.rows).toEqual(prepared));
      let previous!: Promise<boolean>;
      const confirm = () => result.current.submit({
        source: "csv", sourceId: 71, kind: "confirm", input: {category: "3", new_category: "", new_subcategory: ""},
      }, vi.fn());
      act(() => {previous = confirm();});
      await act(async () => result.current.selectCsvBatch(62));
      await act(async () => result.current.selectCsvBatch(61));
      apiMock.imports.mockRejectedValue(new Error("Sin conexión"));
      apiMock.importRows.mockRejectedValue(new Error("Sin conexión"));
      await act(async () => {finish(); await previous;});
      expect(result.current.rows?.results).toEqual([secondRow]);
      expect(result.current.error).toContain("Sin conexión");
      await act(async () => {await confirm();});
      expect(apiMock.importRowAction).toHaveBeenCalledOnce();
    });

    it("keeps a second validation failure visible when both rows fail", async () => {
      const both = {...csvRows, results: [...csvRows.results, secondRow]};
      apiMock.imports.mockResolvedValue(csvImports);
      apiMock.importRows.mockResolvedValue(both);
      apiMock.importRowAction.mockRejectedValueOnce(new Error("Errónea 71")).mockRejectedValueOnce(new Error("Errónea 72"));
      const {result} = renderHook(() => useReviewData([]));
      await waitFor(() => expect(result.current.rows).toEqual(both));
      await act(async () => {await Promise.all([71, 72].map((sourceId) =>
        result.current.submit({kind: "skip", source: "csv", sourceId}, vi.fn())));});
      expect(result.current.csvActionFeedback?.message).toContain("Errónea 71");
      expect(result.current.csvActionFeedback?.message).toContain("Errónea 72");
    });

    it("leaves a hidden transfer panel without moving focus into the visible page", async () => {
      apiMock.bankReview.mockResolvedValue(bankPayload);
      apiMock.bankTransferOptions.mockResolvedValue({ok: true, candidates: [manualPair]});
      const screenFor = (active: boolean) => <><main id="main-content" tabIndex={-1} /><div inert={!active}>
        <ReviewView connections={[]} isActive={active} />
      </div></>;
      const {rerender} = render(screenFor(true));
      fireEvent.click(await screen.findByRole("button", {name: /^Más detalles de Compra bancaria/}));
      fireEvent.click(await screen.findByRole("button", {name: "Vincular traspaso"}));
      fireEvent.click(await screen.findByRole("button", {name: "Cancelar"}));
      rerender(screenFor(false));
      (document.activeElement as HTMLElement)?.blur();
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(screen.getByRole("main")).not.toHaveFocus();
      expect(document.activeElement?.closest("[inert]")).toBeFalsy();
    });

    it("keeps CSV usable and offers a read-only retry if the bank GET fails", async () => {
      apiMock.bankReview.mockRejectedValueOnce(new Error("Banco no disponible"));
      apiMock.imports.mockResolvedValue(csvImports);
      render(<ReviewView connections={[]} />);
      expect(await screen.findByRole("alert")).toHaveTextContent("Banco no disponible");

      await screen.findByText("Compra CSV");
      fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
      await waitFor(() => expect(apiMock.bankReview).toHaveBeenCalledTimes(2));
      expect(apiMock.importRowAction).not.toHaveBeenCalled();
      expect(screen.getByText("Compra CSV")).toBeInTheDocument();
    });

    it("keeps a reversal even if an intermediate sync reads the old row during a save", async () => {
      const row = {...csvRows.results[0], category};
      const first = {...csvRowsWithOptions, results: [row]};
      let finish!: () => void;
      apiMock.imports.mockResolvedValue(csvImports);
      apiMock.importRows.mockResolvedValue(first);
      apiMock.importRowAction.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ok: true, removed: []});
      }));
      const {result} = renderHook(() => useReviewData([]));
      await waitFor(() => expect(result.current.rows).toEqual(first));
      const prepared = toPreparedCsvReview(row, first.batch)!;
      act(() => result.current.editDraft(prepared, {category: String(ocio.id)}));
      let saving!: Promise<boolean>;
      act(() => {saving = result.current.submit({
        source: "csv", sourceId: 71, kind: "category", input: {category: String(ocio.id), new_category: "", new_subcategory: ""},
      }, vi.fn());});
      act(() => result.current.editDraft(prepared, {category: String(category.id)}));
      await act(async () => {await result.current.syncBankConnection(1);});
      expect(result.current.csvDrafts[71]?.draft.category).toBe(String(category.id));
      apiMock.importRows.mockResolvedValue({...first, results: [{...row, category: ocio}]});
      await act(async () => {finish(); await saving;});
      expect(result.current.csvDrafts[71]?.draft.category).toBe(String(category.id));
      await act(async () => {await result.current.submit({source: "csv", batchId: 61, bulk: {action: "import_safe"}}, vi.fn());});
      expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
    });

    it("requires individual review when the selection cannot carry the local refund", async () => {
      apiMock.bankReview.mockResolvedValue({...bankPayload, categories: [incomeCategory], refund_candidates: [refundCandidate], rows: [incomeRow]});
      render(<ReviewView connections={[]} />);
      const card = (await screen.findByText("Compra bancaria")).closest("article")!;
      fireEvent.click(within(card).getByRole("button", {name: /^Más detalles/}));
      fireEvent.change(within(card).getByLabelText("Reembolso de gasto"), {target: {value: "77"}});
      fireEvent.click(within(card).getByRole("button", {name: /^Cerrar detalles/}));
      reviewAction("Seleccionar");
      fireEvent.click(within(card).getByRole("checkbox", {name: "Seleccionar Compra bancaria"}));
      fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Importar movimientos seleccionados"}));
      expect(apiMock.bankReviewBulk).not.toHaveBeenCalled();
      expect(await screen.findByRole("alert")).toHaveTextContent("revisión individual");
    });
  });

  async function openCsvDeletion() {
    reviewAction("Lotes CSV");
    await screen.findByRole("group", {name: "Filtrar filas CSV"});
    const remove = await screen.findByRole("button", {name: "Eliminar lote CSV movimientos.csv"});
    await waitFor(() => expect(remove).toBeEnabled());
    fireEvent.click(remove);
  }

  it("dismisses a CSV confirmation on exit and keeps keyboard control with the destination", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    const page = (active: boolean) => <>
      <button>Destino</button><button>Inicio</button>
      <div inert={!active}><ReviewView connections={[]} isActive={active} /></div>
    </>;
    const {rerender} = render(page(true));
    await openCsvDeletion();
    expect(screen.getByRole("dialog", {name: /Eliminar el lote CSV/})).toBeInTheDocument();
    const destination = screen.getByRole("button", {name: "Destino"});
    destination.focus();
    await act(async () => rerender(page(false)));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fireEvent.keyDown(document, {key: "Escape"})).toBe(true);
    expect(destination).toHaveFocus();
    await act(async () => rerender(page(true)));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(apiMock.deleteImportBatch).not.toHaveBeenCalled();
  });

  it("clears the first deletion error when a retry finishes after leaving Review", async () => {
    let finish!: () => void;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.deleteImportBatch.mockRejectedValueOnce(new Error("Lote bloqueado."))
      .mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => {
          apiMock.imports.mockResolvedValue({...csvImports, batches: []});
          resolve({ok: true, message: "Lote eliminado"});
        };
      }));
    const page = (active: boolean) => <ReviewView connections={[]} isActive={active} />;
    const {rerender} = render(page(true));
    await openCsvDeletion();
    const submit = screen.getByRole("button", {name: "Eliminar lote"});
    fireEvent.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("Lote bloqueado.");
    fireEvent.click(submit);
    rerender(page(false));
    await act(async () => finish());
    await act(async () => rerender(page(true)));
    expect(apiMock.deleteImportBatch).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Lote bloqueado.")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    reviewAction("Lotes CSV");
    expect(await screen.findByText("No hay lotes CSV en revisión.")).toBeVisible();
    expect(screen.queryByRole("button", {name: "Eliminar lote CSV movimientos.csv"})).toBeNull();
  });

  it("keeps a failed CSV deletion visible when its dialog has already closed on exit", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    let fail!: (reason: Error) => void;
    apiMock.deleteImportBatch.mockReturnValueOnce(new Promise((_, reject) => {fail = reject;}));
    const {rerender} = render(<ReviewView connections={[]} />);
    await openCsvDeletion();
    fireEvent.click(screen.getByRole("button", {name: "Eliminar lote"}));
    rerender(<ReviewView isActive={false} connections={[]} />);
    await act(async () => fail(new Error("Lote bloqueado.")));
    await act(async () => rerender(<ReviewView connections={[]} />));
    expect(screen.getByRole("alert")).toHaveTextContent("Lote bloqueado.");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(apiMock.deleteImportBatch).toHaveBeenCalledOnce();
  });

  it.each(["Más opciones de revisión", /Más detalles de Compra bancaria/])("does not capture Escape from a hidden %s menu", async (label) => {
    apiMock.bankReview.mockResolvedValue(bankPayload);
    const view = (active: boolean) => <ReviewView connections={[]} isActive={active} />;
    const {rerender} = render(view(true));
    await screen.findByText("Compra bancaria");
    const trigger = screen.getByRole("button", {name: label});
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    rerender(view(false));
    expect(fireEvent.keyDown(document, {key: "Escape"})).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).not.toBeVisible();
  });

  it("counts pending rows and warnings only from the visible queues", async () => {
    apiMock.bankReview.mockResolvedValue(bankPayload);
    apiMock.imports.mockResolvedValue(csvImports);
    render(<ReviewView connections={[]} />);
    await screen.findByText("Compra CSV");
    await screen.findByText("Compra bancaria");
    for (const [source, pending, warnings] of [["Banco", 1, 1], ["CSV", 1, 0], ["Todos", 2, 1]] as const) {
      showOrigin(source);
      const filters = within(screen.getByRole("group", {name: "Filtrar revisión"}));
      expect(filters.getByRole("button", {name: `Pendientes ${pending}`})).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(filters.getByRole("button", {name: `Con aviso ${warnings}`}));
      expect(screen.queryAllByRole("article")).toHaveLength(warnings);
    }
    expect(apiMock.importRows).toHaveBeenCalledOnce();
    expect(apiMock.bankReview).toHaveBeenCalledOnce();
  });

  it("keeps the original order and focus when toggling the warning filter", async () => {
    apiMock.bankReview.mockResolvedValue(bankPayload);
    apiMock.imports.mockResolvedValue(csvImports);
    render(<ReviewView connections={[]} />);
    await screen.findByText("Compra CSV");
    const filters = screen.getByRole("group", {name: "Filtrar revisión"});
    const warnings = within(filters).getByRole("button", {name: "Con aviso 1"});
    const all = within(filters).getByRole("button", {name: "Pendientes 2"});
    const first = screen.getAllByRole("article")[0];
    expect(first).toHaveTextContent("Compra bancaria");
    warnings.focus();
    fireEvent.click(warnings);
    expect(screen.getAllByRole("article")).toEqual([first]);
    expect(screen.queryByText("Compra CSV")).not.toBeInTheDocument();
    expect(warnings).toHaveAttribute("aria-pressed", "true");
    expect(warnings).toHaveFocus();
    fireEvent.click(all);
    expect(screen.getAllByRole("article")[0]).toBe(first);
    expect(screen.getAllByRole("article")[1]).toHaveTextContent("Compra CSV");
    expect(apiMock.importRows).toHaveBeenCalledOnce();
  });

  it("refreshes the visible batch and catalog after uploading a matching CSV without opening it", async () => {
    const first = {...initialImports, batches: csvImports.batches};
    const comparison = {source: "csv" as const, signed_amount: -15, date: "2026-07-09", description: "Copia del segundo lote"};
    apiMock.imports.mockResolvedValueOnce(first).mockResolvedValue({...first, batches: [uploadedBatch, ...first.batches]});
    apiMock.importRows.mockResolvedValueOnce(csvRows)
      .mockResolvedValue({...csvRows, results: [{...csvRows.results[0], possible_duplicate: true, comparison}]});
    apiMock.uploadImport.mockResolvedValue({ok: true, batch: uploadedBatch});
    render(<ReviewView connections={[]} />);
    await screen.findByText("Compra CSV");
    reviewAction("Importar CSV");
    fireEvent.change(await screen.findByLabelText("Archivo CSV"), {target: {files: [new File(["date,amount"], "nuevo.csv", {type: "text/csv"})]}});
    fireEvent.submit(screen.getByRole("button", {name: "Subir CSV"}).closest("form")!);
    await screen.findByRole("button", {name: "Revisar lote"});
    fireEvent.click(screen.getByRole("button", {name: "Cerrar carga CSV"}));
    fireEvent.click(await screen.findByRole("button", {name: /Posible duplicado Comparar/}));
    expect(screen.getByText("Copia del segundo lote")).toBeVisible();
    expect(screen.getByRole("button", {name: /Cambiar lote.*movimientos.csv/})).toBeVisible();
    expect(apiMock.importRows.mock.calls.map(([batch]) => batch)).toEqual([61, 61]);
    expect(apiMock.importRowAction).not.toHaveBeenCalled();
  });

  it("refreshes the bank comparison immediately when uploading a CSV without opening its pending batch", async () => {
    const row = {...bankPayload.rows[0], possible_transfer: false, category};
    const comparison = {source: "csv" as const, signed_amount: -24.5, date: row.booking_date, description: "Copia del extracto"};
    apiMock.imports.mockResolvedValue(initialImports);
    apiMock.bankReview.mockResolvedValueOnce({...emptyBank, rows: [row]})
      .mockResolvedValue({...emptyBank, rows: [{...row, comparison, possible_duplicate: true}]});
    render(<ReviewView connections={[]} />);
    await screen.findByRole("button", {name: "Importar movimiento"});
    reviewAction("Importar CSV");
    fireEvent.change(await screen.findByLabelText("Archivo CSV"), {target: {files: [new File(["date,amount"], "banco.csv", {type: "text/csv"})]}});
    fireEvent.submit(screen.getByRole("button", {name: "Subir CSV"}).closest("form")!);
    await waitFor(() => expect(apiMock.bankReview).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", {name: "Revisar lote"})).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar carga CSV"}));
    fireEvent.click(await screen.findByRole("button", {name: /Posible duplicado Comparar/}));
    expect(screen.getByText("Copia del extracto")).toBeVisible();
    expect(apiMock.bankReview).toHaveBeenCalledTimes(2);
    expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
  });

  it("hides the removed CSV match and its decision buttons until bank comparisons are current again", async () => {
    const row = {...bankPayload.rows[0], possible_transfer: false, category};
    const comparison = {source: "csv" as const, signed_amount: -24.5, date: row.booking_date, description: "Coincidencia anterior"};
    apiMock.imports.mockResolvedValueOnce(csvImports).mockResolvedValue(emptyImports);
    apiMock.bankReview.mockResolvedValueOnce({...emptyBank, rows: [{...row, comparison, possible_duplicate: true}]})
      .mockRejectedValueOnce(new Error("No se pudo leer Banco"))
      .mockResolvedValue({...emptyBank, rows: [row]});
    render(<ReviewView connections={[]} />);
    fireEvent.click(await screen.findByRole("button", {name: /Posible duplicado Comparar/}));
    expect(screen.getByText("Pendiente en CSV")).toBeVisible();
    reviewAction("Lotes CSV");
    fireEvent.click(await screen.findByRole("button", {name: "Eliminar lote CSV movimientos.csv"}));
    fireEvent.click(screen.getByRole("button", {name: "Eliminar lote"}));
    const retry = await screen.findByRole("button", {name: "Volver a comprobar"});
    expect(screen.queryByText("Coincidencia anterior")).toBeNull();
    expect(screen.queryByRole("button", {name: "Importar movimiento igualmente"})).toBeNull();
    expect(screen.queryByRole("button", {name: "Omitir esta fila"})).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole("button", {name: "Importar movimiento"})).toBeEnabled();
    expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
    expect(apiMock.bankReview).toHaveBeenCalledTimes(3);
  });

  it("rechecks a CSV match after its bank counterpart is booked and blocks a second import while reading", async () => {
    const match = {source: "bank" as const, signed_amount: -15, date: "2026-07-09", description: "Pago"};
    const duplicate = {...csvRows.results[0], possible_duplicate: true, comparison: match};
    apiMock.imports.mockResolvedValue(csvImports);
    let resolve!: (value: ImportRowsPayload) => void;
    apiMock.importRows.mockResolvedValueOnce({...csvRows, results: [duplicate]})
      .mockReturnValueOnce(new Promise((done) => {resolve = done;}));
    apiMock.bankReview.mockResolvedValueOnce(preparedPayload);
    apiMock.bankReviewAction.mockResolvedValue({ok: true, removed: [41]});
    render(<ReviewView connections={[]} />);
    fireEvent.click(await screen.findByRole("button", {name: /Posible duplicado Comparar/}));
    expect(screen.getByText("Pendiente en banco")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Importar movimiento"}));
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Pendiente en banco")).toBeNull();
    expect(screen.queryByRole("button", {name: "Importar igualmente"})).toBeNull();
    expect(apiMock.imports).toHaveBeenCalledOnce();
    await act(async () => resolve({...csvRows, results: [{...duplicate, comparison: {...match, source: "ledger"}}]}));
    expect(screen.getByText("Ya registrado")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Importar igualmente"})).toBeEnabled();
  });

  it("does not keep totals for a processed row if the follow-up read failed", async () => {
    apiMock.bankReview.mockResolvedValueOnce({...preparedPayload, summary: {net: -24.5, warnings: 0, suggestions: 1}})
      .mockRejectedValueOnce(new Error("Banco no disponible"));
    apiMock.bankReviewAction.mockResolvedValue({ok: true, removed: [41]});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.bank?.summary?.net).toBe(-24.5));
    await act(async () => {await result.current.submit({source: "bank", sourceId: 41, kind: "skip"}, vi.fn());});
    expect(result.current.bank?.rows).toEqual([]);
    expect(result.current.bank?.summary).toBeUndefined();
    expect(result.current.bankActionFeedback?.message).toContain("Banco no disponible");
  });

  it("uses the actual duplicate match and masks both amounts in private mode", async () => {
    const duplicate = {...csvRows.results[0], possible_duplicate: true,
      comparison: {source: "ledger" as const, signed_amount: -15, date: "2026-07-08", description: "Compra del día anterior"}};
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue({...csvRows, results: [duplicate]});
    const {rerender} = render(<ReviewView connections={[]} />);
    await screen.findByText("Compra CSV");
    expect(screen.queryByText("Compra del día anterior")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: /Posible duplicado Comparar/}));
    expect(screen.getByText("Ya registrado")).toBeInTheDocument();
    expect(screen.getByText("Compra del día anterior")).toBeInTheDocument();
    expect(screen.queryByLabelText("Nueva categoría")).toBeNull();
    expect(screen.queryByRole("button", {name: "Guardar categoría"})).toBeNull();
    expect(screen.getAllByText(/15,00/)).toHaveLength(2);
    expect(apiMock.importRowAction).not.toHaveBeenCalled();
    rerender(<ReviewView connections={[]} privateAmounts />);
    expect(screen.getByRole("article")).not.toHaveTextContent("15,00");
    expect(screen.getAllByText("••••••")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", {name: /^Más detalles de Compra CSV/}));
    expect(screen.queryByLabelText("Nueva categoría")).toBeNull();
    expect(screen.queryByRole("button", {name: "Guardar categoría"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Nueva categoría"}));
    fireEvent.change(screen.getByLabelText("Nueva categoría"), {target: {value: "Borrador"}});
    expect(screen.queryByRole("button", {name: "Omitir esta fila"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
    expect(screen.queryByLabelText("Nueva categoría")).toBeNull();
    expect(apiMock.importRowAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Omitir esta fila"}));
    await waitFor(() => expect(apiMock.importRowAction).toHaveBeenCalledWith(71, {action: "skip", input: {}}));
  });

  it("opens the bank queue from a deep link", async () => {
    render(<ReviewView connections={[]} routeKey="http://localhost/?tab=review&focus=bank-review" />);
    const bankTarget = await screen.findByRole("region", {name: "Cola bancaria"});
    await waitFor(() => expect(bankTarget).toHaveFocus());
    expect(screen.getByRole("button", {name: /Banco Eliminar filtro/})).toBeInTheDocument();
  });

  it("opens CSV review from a deep link", async () => {
    render(<ReviewView connections={[]} routeKey="http://localhost/?tab=review&focus=csv-review" />);
    const csvTarget = document.getElementById("review-workspace");
    await waitFor(() => expect(csvTarget).toHaveFocus());
    expect(screen.getByRole("button", {name: /CSV Eliminar filtro/})).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Cerrar carga CSV"})).not.toBeInTheDocument();
  });

  it("focuses the CSV workspace immediately and leaves the next control alone when metadata arrives", async () => {
    let finish!: () => void;
    apiMock.imports.mockImplementation(() => new Promise((resolve) => {finish = () => resolve(csvImports);}));
    render(<ReviewView connections={[]} routeKey="https://example.test/?tab=review&focus=csv-review" />);
    const section = screen.getByRole("region", {name: "Importaciones CSV"});
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(section).toHaveFocus();
    const disclosure = screen.getByRole("button", {name: "Más opciones de revisión"});
    disclosure.focus();
    await act(async () => finish());
    await screen.findByText("Compra CSV");
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(disclosure).toHaveFocus();
  });

  it("uses the requested pending batch only once and keeps the later choice through bank sync", async () => {
    const next = {...csvRows.batch, id: 62, filename: "solicitado.csv"};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [csvRows.batch, next]});
    apiMock.importRows.mockImplementation(async (id: number) => id === 61 ? csvRows
      : {...csvRows, batch: next, results: [{...secondRow, batch_id: next.id}]});
    render(<ReviewView connections={[connection(1)]} routeKey="https://example.test/?tab=review&focus=csv-review&batch=62" />);
    await screen.findByText("Segunda compra CSV");
    reviewAction("Lotes CSV");
    fireEvent.click(screen.getByRole("button", {name: /^movimientos\.csv/}));
    await screen.findByText("Compra CSV");
    reviewAction("Sincronizar banco");
    fireEvent.click(screen.getByRole("button", {name: "Sincronizar Banco 1"}));
    await waitFor(() => expect(apiMock.imports).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledTimes(3));
    expect(apiMock.importRows.mock.calls.map(([id]) => id)).toEqual([62, 61, 61]);
    expect(screen.getByText("Compra CSV")).toBeInTheDocument();
  });

  it("waits for the first pending duplicate and focuses its controls once", async () => {
    const duplicate = {...preparedPayload.rows[0], possible_duplicate: true};
    const ignored = {...duplicate, id: 40, status: "skipped", description: "Ya omitido"};
    apiMock.bankReview.mockResolvedValueOnce({...preparedPayload, rows: [ignored, duplicate]})
      .mockResolvedValue({...preparedPayload, rows: [ignored, {...duplicate}]});
    render(<ReviewView connections={[connection(1)]} routeKey="https://example.test/?tab=review&focus=bank-duplicate" />);
    const card = (await screen.findByText("Compra bancaria")).closest("article")!;
    await waitFor(() => expect(card.contains(document.activeElement)).toBe(true));
    reviewAction("Sincronizar banco");
    const sync = screen.getByRole("button", {name: "Sincronizar Banco 1"});
    fireEvent.click(sync);
    await waitFor(() => expect(apiMock.bankReview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(sync).not.toHaveAttribute("aria-busy", "true"));
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(sync).toHaveFocus();
  });

  it("opens both queues for pending review", async () => {
    render(<ReviewView connections={[]} routeKey="http://localhost/?tab=review&focus=review-attention" />);
    const workspaceTarget = document.getElementById("review-workspace");
    await waitFor(() => expect(workspaceTarget).toHaveFocus());
    expect(workspaceTarget).toHaveAccessibleName("Movimientos por revisar");
  });

  it("clears mixed selections when opening the queue from Accounts", async () => {
    const preparedBankRow = {...bankPayload.rows[0], possible_transfer: false, category};
    const preparedCsvRows = {...csvRows, results: [{...csvRows.results[0], category}]};
    apiMock.bankReview.mockResolvedValue({...bankPayload, rows: [preparedBankRow]});
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue(preparedCsvRows);
    const view = render(<ReviewView connections={[]} routeKey="http://localhost/?tab=review" />);
    const bankCard = (await screen.findByText("Compra bancaria")).closest('[data-review-item="bank:41"]') as HTMLElement;

    const csvCard = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    reviewAction("Seleccionar");
    fireEvent.click(within(bankCard).getByRole("checkbox", {name: "Seleccionar Compra bancaria"}));
    fireEvent.click(within(csvCard).getByRole("checkbox", {name: "Seleccionar Compra CSV"}));
    expect(screen.getByText("2 elegidos")).toBeInTheDocument();
    view.rerender(<ReviewView connections={[]} routeKey="http://localhost/?tab=review&focus=review-attention" />);
    await waitFor(() => expect(document.getElementById("review-workspace")).toHaveFocus());
    expect(screen.getByText("Compra bancaria")).toBeInTheDocument();
    expect(screen.getByText("Compra CSV")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Más opciones de revisión"})).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", {name: "Acciones"})).not.toBeInTheDocument();
    reviewAction("Seleccionar");
    expect(within(bankCard).getByRole("checkbox", {name: "Seleccionar Compra bancaria"})).not.toBeChecked();
    expect(within(csvCard).getByRole("checkbox", {name: "Seleccionar Compra CSV"})).not.toBeChecked();
    expect(apiMock.bankReviewBulk).not.toHaveBeenCalled();
    expect(apiMock.importBulk).not.toHaveBeenCalled();
  });

  it("leaves focus alone while the review tab is inactive", async () => {
    render(<ReviewView connections={[]} isActive={false} routeKey="http://localhost/?tab=review&focus=review-attention" />);
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(screen.queryByRole("button", {name: "Más opciones de revisión"})).not.toBeInTheDocument();
    expect(document.getElementById("review-workspace")).not.toHaveFocus();
  });

  it("uploads a CSV batch and opens its rows", async () => {
    const latestImports = {...initialImports, batches: [uploadedBatch]};
    const latestRows = {
      ...csvRows,
      batch: uploadedBatch,
      results: [{...csvRows.results[0], id: 93, batch_id: uploadedBatch.id, description: "Nueva compra CSV"}],
    };
    let currentImports = initialImports;
    apiMock.imports.mockImplementation(() => Promise.resolve(currentImports));
    apiMock.importRows.mockResolvedValue(latestRows);
    let finishUpload!: () => void;
    apiMock.uploadImport.mockImplementationOnce(() => new Promise((resolve) => {
      finishUpload = () => { currentImports = latestImports; resolve({ok: true, batch: uploadedBatch}); };
    }));
    render(<ReviewView connections={[]} />);
    reviewAction("Importar CSV");
    const fileInput = await screen.findByLabelText("Archivo CSV") as HTMLInputElement;
    fireEvent.change(fileInput, {target: {files: [new File(["date,description,amount"], "nuevo.csv", {type: "text/csv"})]}});
    const submit = screen.getByRole("button", {name: "Subir CSV"});
    submit.focus();
    fireEvent.submit(submit.closest("form")!);
    await waitFor(() => expect(apiMock.uploadImport).toHaveBeenCalledOnce());
    expectPendingButton(submit);
    fireEvent.click(submit);
    expect(apiMock.uploadImport).toHaveBeenCalledOnce();
    finishUpload();
    expect(await screen.findByRole("status")).toHaveTextContent("El lote está pendiente y todavía no se ha importado.");
    await waitFor(() => expect(fileInput).toHaveFocus());
    expect(apiMock.importRows).not.toHaveBeenCalled();
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Revisar lote"}));
    expect(await screen.findByText("Nueva compra CSV")).toBeInTheDocument();
    expect(apiMock.importRows).toHaveBeenCalledWith(uploadedBatch.id, expect.any(URLSearchParams), {signal: expect.any(AbortSignal)});
    expect(apiMock.uploadImport).toHaveBeenCalledOnce();
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
  });

  it("uses the chosen account and default CSV profile after closing and reopening the upload form", async () => {
    const other = {...account, id: 700, name: "Otra cuenta"};
    apiMock.imports.mockResolvedValue({
      ...initialImports, accounts: [account, other], profiles: [{...profile, id: 11, name: "Primer perfil"}, profile],
    });
    const routeKey = "https://example.test/?tab=review&focus=csv-import";
    render(<ReviewView connections={[]} routeKey={routeKey} />);
    const file = await screen.findByLabelText("Archivo CSV");
    await waitFor(() => expect(file).toHaveFocus());
    expect(screen.getByRole("combobox", {name: "Perfil"})).toHaveValue(String(profile.id));
    fireEvent.change(screen.getByRole("combobox", {name: "Cuenta"}), {target: {value: "700"}});
    fireEvent.change(file, {target: {files: [new File(["date,amount"], "origen.csv", {type: "text/csv"})]}});
    fireEvent.click(screen.getByRole("button", {name: "Cerrar carga CSV"}));
    reviewAction("Importar CSV");
    expect(file).toHaveFocus();
    fireEvent.submit(file.closest("form")!);
    await screen.findByText(/CSV cargado a revisión/);
    const [data] = apiMock.uploadImport.mock.calls[0];
    expect(data.get("account")).toBe("700");
    expect(data.get("profile")).toBe(String(profile.id));
    expect(data.get("file").name).toBe("origen.csv");
    expect(apiMock.uploadImport).toHaveBeenCalledTimes(1);
  });

  it("keeps a CSV file but requires new choices if its account or profile disappears", async () => {
    const other = {...account, id: 700, name: "Otra cuenta"};
    const custom = {...profile, id: 53, name: "Otro perfil"};
    const pending = deferred<ImportPayload>();
    apiMock.imports.mockResolvedValueOnce({...initialImports, accounts: [account, other], profiles: [profile, custom]})
      .mockReturnValueOnce(pending.promise);
    const view = (isActive: boolean) => <ReviewView connections={[]} isActive={isActive} navigateToSettings={vi.fn()} />;
    const {rerender} = render(view(true));
    reviewAction("Importar CSV");
    const file = await screen.findByLabelText<HTMLInputElement>("Archivo CSV");
    const destination = screen.getByRole("combobox", {name: "Cuenta"});
    const format = screen.getByRole("combobox", {name: "Perfil"});
    fireEvent.change(destination, {target: {value: "700"}});
    fireEvent.change(format, {target: {value: "53"}});
    const selected = new File(["datos"], "origen.csv", {type: "text/csv"});
    fireEvent.change(file, {target: {files: [selected]}});
    fireEvent.click(screen.getByRole("button", {name: "Gestionar perfiles CSV"}));
    rerender(view(false));
    apiMock.bankReview.mockRejectedValueOnce(new Error("Banco no disponible"));
    await act(async () => rerender(view(true)));
    const submit = screen.getByRole("button", {name: "Subir CSV"});
    expect(submit).toBeDisabled();
    expect(screen.getByRole("button", {name: "Ver vista previa"})).toBeDisabled();
    fireEvent.submit(file.form!);
    await act(async () => pending.resolve(initialImports));
    expect(destination).toHaveValue("");
    expect(destination).toHaveAccessibleDescription(/La cuenta elegida ya no está disponible/);
    expect(format).toHaveValue("");
    expect(format).toHaveAccessibleDescription(/El perfil elegido ya no está disponible/);
    expect(submit).toBeDisabled();
    fireEvent.change(destination, {target: {value: String(account.id)}});
    fireEvent.submit(file.form!);
    expect(apiMock.uploadImport).not.toHaveBeenCalled();
    fireEvent.change(format, {target: {value: String(profile.id)}});
    expect(submit).toBeEnabled();
    expect(file.files?.[0]).toBe(selected);
    fireEvent.submit(file.form!);
    await waitFor(() => expect(apiMock.uploadImport).toHaveBeenCalledOnce());
    const [data] = apiMock.uploadImport.mock.calls[0];
    expect(data.get("account")).toBe(String(account.id));
    expect(data.get("profile")).toBe(String(profile.id));
    expect(data.get("file").name).toBe("origen.csv");
  });

  it.each(["error", "saved copy"])("holds the original CSV defaults through a catalog %s and retry", async (failure) => {
    const updated = {...initialImports, accounts: [{...account, id: 700}, account],
      profiles: [{...profile, id: 53}, profile], default_profile_id: 53};
    apiMock.imports.mockResolvedValueOnce(initialImports);
    if (failure === "error") apiMock.imports.mockRejectedValueOnce(new Error("No disponible"));
    else apiMock.imports.mockResolvedValueOnce(offlineReview("/api/imports/", updated));
    apiMock.imports.mockResolvedValue(updated);
    const view = (isActive: boolean) => <ReviewView connections={[]} isActive={isActive} navigateToSettings={vi.fn()} />;
    const {rerender} = render(view(true));
    reviewAction("Importar CSV");
    const file = await screen.findByLabelText<HTMLInputElement>("Archivo CSV");
    fireEvent.change(file, {target: {files: [new File(["datos"], "anterior.csv")]}});
    fireEvent.click(screen.getByRole("button", {name: "Gestionar perfiles CSV"}));
    rerender(view(false));
    await act(async () => rerender(view(true)));
    const dialog = within(screen.getByRole("dialog", {name: "Importar CSV"}));
    expect(dialog.getByRole("alert")).toHaveTextContent("No se pudieron comprobar las cuentas y los perfiles CSV.");
    expect(dialog.getByRole("button", {name: "Subir CSV"})).toBeDisabled();
    fireEvent.submit(file.form!);
    expect(apiMock.uploadImport).not.toHaveBeenCalled();
    const retry = dialog.getByRole("button", {name: "Volver a cargar"});
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(dialog.getByRole("button", {name: "Subir CSV"})).toBeEnabled());
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(file).toHaveFocus();
    expect(file.files?.[0].name).toBe("anterior.csv");
    expect(dialog.getByRole("combobox", {name: "Cuenta"})).toHaveValue(String(account.id));
    expect(dialog.getByRole("combobox", {name: "Perfil"})).toHaveValue(String(profile.id));
    expect(apiMock.uploadImport).not.toHaveBeenCalled();
  });

  it("ignores a late batch response after a CSV upload", async () => {
    const olderBatch = csvImports.batches[0];
    const twoBatchImports = {...csvImports, profiles: [profile], default_profile_id: profile.id, batches: [olderBatch, uploadedBatch]};
    const olderRows = {...csvRows, results: [{...csvRows.results[0], description: "Lote anterior pendiente"}]};
    const uploadedRows = {...csvRows, batch: uploadedBatch, results: [{...csvRows.results[0], id: 93, batch_id: uploadedBatch.id, description: "Lote recién cargado"}]};
    let finishOlderRead!: (payload: ImportRowsPayload) => void;
    apiMock.imports.mockResolvedValue(twoBatchImports);
    apiMock.importRows.mockImplementation((batchId: number) => batchId === olderBatch.id
      ? new Promise((resolve) => {finishOlderRead = resolve;})
      : Promise.resolve(uploadedRows));
    apiMock.uploadImport.mockResolvedValue({ok: true, batch: uploadedBatch});
    render(<ReviewView connections={[]} />);
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledWith(olderBatch.id, expect.any(URLSearchParams), {signal: expect.any(AbortSignal)}));
    reviewAction("Importar CSV");
    const file2 = await screen.findByLabelText("Archivo CSV") as HTMLInputElement;
    fireEvent.change(file2, {target: {files: [new File(["datos"], "nuevo.csv", {type: "text/csv"})]}});
    fireEvent.submit(file2.closest("form")!);
    fireEvent.click(await screen.findByRole("button", {name: "Revisar lote"}));
    expect(await screen.findByText("Lote recién cargado")).toBeInTheDocument();
    await act(async () => {finishOlderRead(olderRows);});
    expect(screen.getByText("Lote recién cargado")).toBeInTheDocument();
    expect(screen.queryByText("Lote anterior pendiente")).not.toBeInTheDocument();
    expect(apiMock.uploadImport).toHaveBeenCalledOnce();
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
  });

  it("recovers the visible batch when the uploaded rows cannot load", async () => {
    const visibleBatch = csvImports.batches[0];
    const baseImports = {...csvImports, profiles: [profile], default_profile_id: profile.id, batches: [visibleBatch]};
    const updatedImports = {...baseImports, batches: [visibleBatch, uploadedBatch]};
    const staleVisibleRows = {...csvRows, batch: visibleBatch, results: [{...csvRows.results[0], description: "Lote A obsoleto"}]};
    const refreshedRows = {...staleVisibleRows, results: [{...csvRows.results[0], description: "Lote A tras refrescar"}]};
    let currentBatchImports = baseImports;
    let finishInitialRows!: (payload: ImportRowsPayload) => void;
    let finishReplacementRows!: (payload: ImportRowsPayload) => void;
    let visibleBatchReads = 0;
    apiMock.imports.mockImplementation(() => Promise.resolve(currentBatchImports));
    apiMock.importRows.mockImplementation((batchId: number) => {
      if (batchId === uploadedBatch.id) return Promise.reject(new Error("No se pudo leer el lote nuevo."));
      visibleBatchReads += 1;
      if (visibleBatchReads === 1) return new Promise((resolve) => {finishInitialRows = resolve;});
      return new Promise((resolve) => {finishReplacementRows = resolve;});
    });
    apiMock.uploadImport.mockImplementationOnce(() => {
      currentBatchImports = updatedImports;
      return Promise.resolve({ok: true, batch: uploadedBatch});
    });
    render(<ReviewView connections={[]} />);
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledWith(visibleBatch.id, expect.any(URLSearchParams), {signal: expect.any(AbortSignal)}));
    reviewAction("Importar CSV");
    const input3 = await screen.findByLabelText("Archivo CSV") as HTMLInputElement;
    fireEvent.change(input3, {target: {files: [new File(["datos"], "nuevo.csv", {type: "text/csv"})]}});
    fireEvent.submit(input3.closest("form")!);
    expect(await within(screen.getByRole("dialog")).findByRole("status")).toHaveTextContent("El lote está pendiente y todavía no se ha importado.");
    expect(visibleBatchReads).toBe(1);
    fireEvent.click(screen.getByRole("button", {name: "Revisar lote"}));
    expect(await screen.findByText("El CSV se guardó, pero no se pudieron cargar sus filas.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar carga CSV"}));
    await waitFor(() => expect(visibleBatchReads).toBe(2));
    await act(async () => {finishInitialRows(staleVisibleRows);});
    expect(screen.queryByText("Lote A obsoleto")).not.toBeInTheDocument();
    await act(async () => {finishReplacementRows(refreshedRows);});
    expect(await screen.findByText("Lote A tras refrescar")).toBeInTheDocument();
    expect(apiMock.uploadImport).toHaveBeenCalledOnce();
    expect(apiMock.importRows).toHaveBeenCalledTimes(3);
    expect(apiMock.importRows.mock.calls.map(([batchId]) => batchId)).toEqual([visibleBatch.id, uploadedBatch.id, visibleBatch.id]);
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
  });

  it("loads the initial batch under StrictMode", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    render(<ReviewView connections={[]} />, {reactStrictMode: true});

    expect(await screen.findByText("Compra CSV")).toBeInTheDocument();
    expect(apiMock.importRows).toHaveBeenCalledOnce();
  });

  it("keeps one polling schedule across refreshes and discards a tick from a previous visit", async () => {
    const syncing = {...connection(10), sync_status: "syncing"};
    let finish!: () => void;
    const previous = vi.fn(async () => undefined);
    const refresh = vi.fn(() => new Promise<void>((resolve) => {finish = resolve;}));
    vi.useFakeTimers();
    try {
      const {rerender} = renderHook(({active, reload}) => useReviewData([{...syncing}], active, reload),
        {initialProps: {active: true, reload: previous as () => Promise<void>}});
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      rerender({active: true, reload: refresh});
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(previous).not.toHaveBeenCalled();
      expect(refresh).toHaveBeenCalledOnce();
      rerender({active: false, reload: refresh});
      await act(async () => vi.advanceTimersByTimeAsync(30000));
      expect(refresh).toHaveBeenCalledOnce();
      await act(async () => rerender({active: true, reload: previous}));
      const reads = apiMock.bankReview.mock.calls.length;
      await act(async () => finish());
      expect(apiMock.bankReview).toHaveBeenCalledTimes(reads);
      await act(async () => vi.advanceTimersByTimeAsync(10000));
      expect(previous).toHaveBeenCalledOnce();
      expect(apiMock.bankReview).toHaveBeenCalledTimes(reads + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a slow poll and reads the final bank result when syncing ends in the same visit", async () => {
    let finish!: () => void;
    const refresh = vi.fn(() => new Promise<void>((resolve) => {finish = resolve;}));
    vi.useFakeTimers();
    try {
      const {rerender} = renderHook((syncing: boolean) => useReviewData(
        [{...connection(10), sync_status: syncing ? "syncing" : "idle"}], true, refresh,
      ), {initialProps: true});
      await act(async () => vi.advanceTimersByTimeAsync(30000));
      expect(refresh).toHaveBeenCalledOnce();
      expect(apiMock.bankReview).toHaveBeenCalledOnce();
      rerender(false);
      await act(async () => finish());
      expect(apiMock.bankReview).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(20000));
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the original load error while the tab is inactive", async () => {
    apiMock.imports.mockRejectedValueOnce(new Error("Sin lotes disponibles"));
    const {result, rerender} = renderHook((active) => useReviewData([], active), {initialProps: true});
    await waitFor(() => expect(result.current.error).toContain("Sin lotes disponibles"));
    rerender(false);
    expect(apiMock.imports).toHaveBeenCalledOnce();
    expect(result.current.error).toContain("Sin lotes disponibles");
    rerender(true);
    await waitFor(() => expect(result.current.imports).toEqual(emptyImports));
  });

  it("rejects stale row actions and ignores a late page 2 after returning to page 1", async () => {
    const first = {...csvRows, num_pages: 2, has_next: true};
    const second = {...first, page: 2, has_next: false, has_previous: true, results: [secondRow]};
    let finish!: (value: ImportRowsPayload) => void;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue(first).mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(first));
    act(() => result.current.selectCsvBatch(61, "pending", 2));
    await act(async () => {
      await result.current.submit({source: "csv", sourceId: 71, kind: "skip"}, vi.fn());
    });
    expect(apiMock.importRowAction).not.toHaveBeenCalled();
    await act(async () => result.current.selectCsvBatch(61));
    expect(apiMock.importRows).toHaveBeenCalledTimes(2);
    expect(result.current.csvRowsPending).toBe(false);
    await act(async () => finish(second));
    expect(result.current.rows).toEqual(first);
    expect(result.current.query?.page).toBe(1);
  });

  it("allows going back to the displayed page while the next page is loading", async () => {
    const first = {...csvRows, num_pages: 2, has_next: true};
    let finish!: (value: ImportRowsPayload) => void;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    render(<ReviewView connections={[]} />);

    fireEvent.click(await screen.findByRole("button", {name: "Página siguiente CSV"}));
    const status = screen.getByText("Cargando página 2…");
    expect(status).toHaveAttribute("role", "status");
    expect(status.nextElementSibling).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", {name: "Importar"})).toHaveAttribute("aria-disabled", "true");
    const previous = screen.getByRole("button", {name: "Página anterior CSV"});
    expect(previous).toBeEnabled();
    fireEvent.click(previous);
    expect(screen.queryByText("Cargando página 2…")).not.toBeInTheDocument();
    await act(async () => finish({...first, results: [secondRow], page: 2}));
    expect(screen.getByText("Compra CSV")).toBeInTheDocument();
    expect(apiMock.importRows).toHaveBeenCalledTimes(2);
  });

  it("unlocks the batch after initial and cross-batch read failures", async () => {
    const batch = {...csvRows.batch, id: 62};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [csvRows.batch, batch]});
    apiMock.importRows.mockRejectedValueOnce(new Error("Lote 61")).mockResolvedValueOnce(csvRows)
      .mockRejectedValueOnce(new Error("Lote 62")).mockResolvedValueOnce({...csvRows, batch, results: []});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.error).toContain("Lote 61"));
    expect(result.current.csvRowsPending).toBe(false);
    await act(async () => result.current.selectCsvBatch(61));
    expect(result.current.rows).toEqual(csvRows);
    await act(async () => result.current.selectCsvBatch(62));
    expect(result.current.error).toContain("Lote 62");
    expect(result.current.rows).toBeNull();
    expect(result.current.csvRowsPending).toBe(false);
    await act(async () => result.current.selectCsvBatch(62));
    expect(result.current.rows?.batch.id).toBe(62);
  });

  it("keeps a second saved category when a read from before that save arrives late", async () => {
    const both = {...csvRows, count: 2, results: [csvRows.results[0], secondRow]};
    let finishFirst!: (payload: ImportRowsPayload) => void;
    let failSecond!: (error: Error) => void;
    apiMock.imports.mockResolvedValueOnce(csvImports).mockResolvedValueOnce(csvImports)
      .mockImplementationOnce(() => new Promise((_, reject) => {failSecond = reject;}));
    apiMock.importRows.mockResolvedValueOnce(both).mockImplementationOnce(() => new Promise((resolve) => {finishFirst = resolve;}));
    apiMock.importRowAction.mockResolvedValue({ok: true, removed: []});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(both));
    act(() => {
      for (const row of both.results) {
        result.current.editDraft(toPreparedCsvReview(row, both.batch)!, {new_category: "Viaje"});
      }
    });
    const request = {source: "csv", kind: "category", input: {category: "", new_category: "Viaje", new_subcategory: ""}} as const;
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    await act(async () => {first = result.current.submit({...request, sourceId: 71}, vi.fn());});
    await act(async () => {second = result.current.submit({...request, sourceId: 72}, vi.fn());});
    await act(async () => {finishFirst(both); await first;});
    await act(async () => {failSecond(new Error("No disponible")); await second;});
    expect(result.current.csvDrafts[72]?.draft.new_category).toBe("Viaje");
    expect(result.current.csvActionFeedback?.message).toContain("No disponible");
  });

  it("keeps a newer refresh error visible when the previous CSV refresh returns last", async () => {
    const both = {...csvRows, results: [csvRows.results[0], secondRow]};
    let finish!: (payload: ImportRowsPayload) => void;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(both).mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}))
      .mockRejectedValueOnce(new Error("No se pudo leer la segunda fila"));
    apiMock.importRowAction.mockResolvedValue({ok: true, message: "Guardada"});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(both));
    const input = {category: "3", new_category: "", new_subcategory: ""};
    let previous!: Promise<boolean>;
    await act(async () => {
      previous = result.current.submit({source: "csv", sourceId: 71, kind: "category", input}, vi.fn());
    });
    await act(async () => {
      await result.current.submit({source: "csv", sourceId: 72, kind: "category", input}, vi.fn());
    });
    expect(result.current.csvActionFeedback?.kind).toBe("error");
    await act(async () => {finish(both); await previous;});
    expect(result.current.csvActionFeedback?.message).toContain("No se pudo leer la segunda fila");
    expect(apiMock.importRowAction).toHaveBeenCalledTimes(2);
  });

  it("does not replace feedback or run exits in another CSV batch when an earlier write finishes", async () => {
    const next = {...csvRows, batch: {...csvRows.batch, id: 62}, results: [{...secondRow, batch_id: 62}]};
    let finish!: () => void;
    apiMock.imports.mockResolvedValue({...csvImports, batches: [csvRows.batch, next.batch]});
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockResolvedValue(next);
    apiMock.importRowAction.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ok: true, removed: [71], message: "Primera omitida"});
    })).mockResolvedValue({ok: true, removed: [], message: "Guardada en el segundo lote"});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(csvRows));
    const exit = vi.fn();
    let pending!: Promise<boolean>;
    act(() => {pending = result.current.submit({source: "csv", sourceId: 71, kind: "skip"}, exit);});
    await act(async () => result.current.selectCsvBatch(62));
    await act(async () => {
      await result.current.submit({
        source: "csv", sourceId: 72, kind: "category", input: {category: "3", new_category: "", new_subcategory: ""},
      }, vi.fn());
    });
    await act(async () => {finish(); await pending;});
    expect(exit).not.toHaveBeenCalled();
    expect(result.current.rows?.batch.id).toBe(62);
    expect(result.current.csvActionFeedback?.message).toBe("Guardada en el segundo lote");
  });

  it("refreshes the same batch after a late import even if the user left it and came back", async () => {
    const other = {...csvRows.batch, id: 62};
    let finish!: () => void;
    let imported = false;
    apiMock.imports.mockResolvedValue({...csvImports, batches: [csvRows.batch, other]});
    apiMock.importRows.mockImplementation(async (id: number) => id === 62
      ? {...csvRows, batch: other, results: []}
      : imported ? {...csvRows, results: [], count: 0} : csvRows);
    apiMock.importRowAction.mockImplementation(() => new Promise((resolve) => {
      finish = () => {imported = true; resolve({ok: true, removed: [71]});};
    }));
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(csvRows));
    const onRemoved = vi.fn();
    let pending!: Promise<boolean>;
    act(() => {pending = result.current.submit({
      source: "csv", sourceId: 71, kind: "confirm", input: {category: "3", new_category: "", new_subcategory: ""},
    }, onRemoved);});
    await act(async () => result.current.selectCsvBatch(62));
    await act(async () => result.current.selectCsvBatch(61));
    expect(result.current.rows?.results).toHaveLength(1);
    await act(async () => {finish(); await pending;});
    expect(result.current.query?.batchId).toBe(61);
    expect(apiMock.importRows.mock.lastCall?.[0]).toBe(61);
    expect(result.current.rows?.count).toBe(0);
    expect(result.current.rows?.results).toHaveLength(0);
    expect(onRemoved).not.toHaveBeenCalled();
    expect(result.current.csvActionFeedback).toBeNull();
    expect(apiMock.importRowAction).toHaveBeenCalledTimes(1);
  });

  it("drops a reverted CSV draft if the pending category write itself fails", async () => {
    const row = {...csvRows.results[0], category};
    const first = {...csvRowsWithOptions, results: [row]};
    let reject!: (reason: Error) => void;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue(first);
    apiMock.importRowAction.mockImplementation(() => new Promise((_, fail) => {reject = fail;}));
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(first));
    const prepared = toPreparedCsvReview(row, first.batch)!;
    act(() => result.current.editDraft(prepared, {category: String(ocio.id)}));
    let pending!: Promise<boolean>;
    act(() => {pending = result.current.submit({
      source: "csv", sourceId: row.id, kind: "category", input: {category: String(ocio.id), new_category: "", new_subcategory: ""},
    }, vi.fn());});
    act(() => result.current.editDraft(prepared, {category: String(category.id)}));
    await act(async () => {reject(new Error("Categoría rechazada")); await pending;});
    expect(result.current.csvActionFeedback?.message).toContain("Categoría rechazada");
    expect(result.current.csvDrafts[row.id]).toBeUndefined();
    await act(async () => {await result.current.submit({source: "csv", batchId: 61, bulk: {action: "import_safe"}}, vi.fn());});
    expect(apiMock.confirmImportBatch).toHaveBeenCalledWith(61, undefined);
  });

  it("keeps a deliberate return to the original category while a different category is being saved", async () => {
    const original = {...csvRows.results[0], category};
    const first = {...csvRowsWithOptions, results: [original]};
    let finish!: (payload: ImportRowsPayload) => void;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(first).mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(first));
    const prepared = toPreparedCsvReview(original, first.batch)!;
    act(() => result.current.editDraft(prepared, {category: String(ocio.id)}));
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = result.current.submit({
        source: "csv", sourceId: 71, kind: "category", input: {category: String(ocio.id), new_category: "", new_subcategory: ""},
      }, vi.fn());
    });
    act(() => result.current.editDraft(prepared, {category: String(category.id)}));
    await act(async () => {finish({...first, results: [{...original, category: ocio}]}); await pending;});
    expect(result.current.csvDrafts[71]?.draft.category).toBe(String(category.id));
    await act(async () => {await result.current.submit({source: "csv", batchId: 61, bulk: {action: "import_safe"}}, vi.fn());});
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
  });

  it("restores the displayed page after a failed change and allows retry", async () => {
    const first = {...csvRows, num_pages: 2, has_next: true};
    const second = {...first, page: 2, has_next: false, has_previous: true, results: [secondRow]};
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("Página no disponible")).mockResolvedValueOnce(second);
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(first));
    await act(async () => result.current.selectCsvBatch(61, "pending", 2));
    expect(result.current.error).toContain("Página no disponible");
    expect(result.current.query?.page).toBe(1);
    expect(result.current.rows).toEqual(first);
    expect(result.current.csvRowsPending).toBe(false);
    await act(async () => result.current.selectCsvBatch(61, "pending", 2));
    expect(result.current.rows).toEqual(second);
    expect(result.current.error).toBe("");
  });

  it("does not offer to delete a committed batch again after a metadata error", async () => {
    apiMock.imports.mockResolvedValueOnce(csvImports).mockRejectedValueOnce(new Error("Sin conexión"));
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(csvRows));
    await act(async () => {await result.current.deleteCsvBatch(61);});
    expect(result.current.imports?.batches).toEqual([]);
    expect(result.current.error).toContain("Se eliminó el lote");
    expect(result.current.query).toBeNull();
    expect(apiMock.deleteImportBatch).toHaveBeenCalledOnce();
  });

  it("drops drafts for committed removals even when the next read fails", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockRejectedValueOnce(new Error("Sin conexión"));
    apiMock.importRowAction.mockResolvedValue({ok: true, removed: [71]});
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(csvRows));
    const prepared = toPreparedCsvReview(csvRows.results[0], csvRows.batch)!;
    act(() => result.current.editDraft(prepared, {new_category: "Viaje"}));
    expect(result.current.csvDrafts[71]).toBeDefined();
    await act(async () => {
      await result.current.submit({source: "csv", sourceId: 71, kind: "skip"}, vi.fn());
    });
    expect(result.current.csvActionFeedback?.message).toContain("se completó");
    expect(result.current.csvDrafts[71]).toBeUndefined();
    await act(async () => {await result.current.submit({source: "csv", batchId: 61, bulk: {action: "import_safe"}}, vi.fn());});
    expect(apiMock.confirmImportBatch).toHaveBeenCalledOnce();
  });

  it("does not commit the same bank rows twice when bulk actions overlap", async () => {
    apiMock.bankReview.mockResolvedValue(bankPayload);
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.bank).toEqual(bankPayload));
    await act(async () => {
      const request = {action: "skip", rows: [41]} as const;
      await Promise.all([result.current.submit({source: "bank", bulk: request}, vi.fn()), result.current.submit({source: "bank", bulk: request}, vi.fn())]);
    });
    expect(apiMock.bankReviewBulk).toHaveBeenCalledOnce();
  });

  it("does not submit a CSV batch over an in-flight individual action", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    const {result} = renderHook(() => useReviewData([]));
    await waitFor(() => expect(result.current.rows).toEqual(csvRows));
    await act(async () => {
      await Promise.all([
        result.current.submit({source: "csv", sourceId: 71, kind: "skip"}, vi.fn()),
        result.current.submit({source: "csv", batchId: 61, bulk: {action: "import_safe"}}, vi.fn()),
        result.current.deleteCsvBatch(61),
      ]);
    });
    expect(apiMock.importRowAction).toHaveBeenCalledOnce();
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
    expect(apiMock.deleteImportBatch).not.toHaveBeenCalled();
  });

  it("does not request the active CSV batch twice while loading", async () => {
    let finishRows!: (payload: ImportRowsPayload) => void;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockImplementationOnce(() => new Promise((resolve) => {finishRows = resolve;}));
    render(<ReviewView connections={[]} />);
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledWith(csvImports.batches[0].id, expect.any(URLSearchParams), {signal: expect.any(AbortSignal)}));
    reviewAction("Lotes CSV");
    const activeBatch = document.querySelector<HTMLElement>(".batch-card.selected");
    expect(activeBatch).not.toBeNull();
    fireEvent.click(activeBatch!.querySelector<HTMLButtonElement>(".batch-select-button")!);
    await act(async () => finishRows(csvRows));
    expect(await screen.findByText(csvRows.results[0].description)).toBeInTheDocument();
    expect(apiMock.importRows).toHaveBeenCalledOnce();
  });

  it("returns to the file input when retrying a failed upload", async () => {
    apiMock.imports.mockResolvedValue(initialImports);
    apiMock.uploadImport.mockRejectedValueOnce(new ApiError("CSV no válido", 400)).mockResolvedValueOnce({ok: true, batch: csvImports.batches[0]});
    render(<ReviewView connections={[]} />);
    reviewAction("Importar CSV");
    const retryFile = await screen.findByLabelText("Archivo CSV") as HTMLInputElement;
    fireEvent.change(retryFile, {target: {files: [new File(["datos"], "pendiente.csv", {type: "text/csv"})]}});
    const retryForm = retryFile.closest("form")!;
    fireEvent.submit(retryForm);
    expect(await screen.findByRole("alert")).toHaveTextContent("CSV no válido");
    expect(retryFile.files?.[0]).toMatchObject({name: "pendiente.csv"});
    fireEvent.click(screen.getByRole("button", {name: "Cerrar carga CSV"}));
    expect(retryFile).not.toBeVisible();
    expect(retryFile).toBeInTheDocument();
    reviewAction("Importar CSV");
    await waitFor(() => expect(retryFile).toBeVisible());
    expect(retryFile.files?.[0]).toMatchObject({name: "pendiente.csv"});
    fireEvent.submit(retryForm);
    expect(await screen.findByRole("status")).toHaveTextContent("CSV cargado a revisión");
    expect(apiMock.uploadImport).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(retryFile).toHaveFocus());
  });

  it("resumes the upload draft on return from profiles and respects a later dismissal", async () => {
    const navigateToSettings = vi.fn();
    const view = (isActive: boolean) => <ReviewView connections={[]} isActive={isActive} navigateToSettings={navigateToSettings} />;
    const {rerender} = render(view(true));
    reviewAction("Importar CSV");
    const navFile = await screen.findByLabelText("Archivo CSV");
    fireEvent.change(navFile, {target: {files: [new File(["datos"], "pendiente.csv", {type: "text/csv"})]}});
    fireEvent.click(screen.getByRole("button", {name: "Ir a Ajustes › Importación"}));
    expect(navigateToSettings.mock.calls[0][0].toString()).toBe("settings_section=imports");
    rerender(view(false));
    await act(async () => rerender(view(true)));
    expect(await screen.findByRole("dialog", {name: "Importar CSV"})).toBeVisible();
    const currentFile = await screen.findByLabelText<HTMLInputElement>("Archivo CSV");
    expect(currentFile).toHaveFocus();
    expect(currentFile.files?.[0]).toMatchObject({name: "pendiente.csv"});
    expect(screen.getByText("pendiente.csv")).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar carga CSV"}));
    expect(screen.getByRole("button", {name: "Más opciones de revisión"})).toHaveFocus();
    rerender(view(false));
    await act(async () => rerender(view(true)));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(apiMock.uploadImport).not.toHaveBeenCalled();
  });

  it("keeps the review controls stable across queues", async () => {
    apiMock.bankReview.mockResolvedValue(bankPayload);
    apiMock.imports.mockResolvedValue(csvImports);
    render(<ReviewView connections={[connection(1)]} />);
    expect(screen.queryByRole("button", {name: "Filtros de revisión"})).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Más opciones de revisión"})).toHaveClass("ui-icon-button");
    await screen.findByText("Compra CSV");
    reviewAction("Sincronizar banco");
    expect(await screen.findByRole("button", {name: "Sincronizar Banco 1"})).toHaveClass("ui-icon-button", "ui-icon-button--subtle");
    closeSheet();
    reviewAction("Lotes CSV");
    expect(await screen.findByRole("button", {name: "Eliminar lote CSV movimientos.csv"})).toHaveClass("ui-icon-button", "ui-icon-button--subtle");
    closeSheet();
    const bankCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    fireEvent.click(within(bankCard).getByRole("button", {name: /Comprobar/}));
    expect(within(bankCard).getByRole("button", {name: "Vincular traspaso"})).toHaveClass("ui-button", "ui-button--primary");
    expect(bankCard.querySelector(".button, .icon-button, .text-button")).toBeNull();
  });

  it("restores focus on Escape and routes to the requested rule action", async () => {
    const navigateToSettings = vi.fn();
    render(<ReviewView connections={[]} navigateToSettings={navigateToSettings} />);
    const trigger = await screen.findByRole("button", {name: "Reglas"});
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("button", {name: "Nueva regla"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Gestionar reglas"})).toBeInTheDocument();
    fireEvent(screen.getByRole("dialog"), new Event("cancel", {cancelable: true}));
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", {name: "Nueva regla"}));
    expect(navigateToSettings.mock.calls[0][0].toString()).toBe("focus=new-rule");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", {name: "Gestionar reglas"}));
    expect(navigateToSettings.mock.calls[1][0].toString()).toBe("focus=rules");
  });

  it("retries both sources after a load error", async () => {
    apiMock.bankReview.mockRejectedValueOnce(new Error("Revisión no disponible"));
    render(<ReviewView connections={[]} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Revisión no disponible");
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByRole("region", {name: "Movimientos por revisar"})).toBeInTheDocument();
    expect(apiMock.bankReview).toHaveBeenCalledTimes(2);
    expect(apiMock.imports).toHaveBeenCalledTimes(2);
  });

  it("masks amounts in private mode", async () => {
    apiMock.bankReview.mockResolvedValue({...preparedPayload, summary: {net: -24.5, warnings: 0, suggestions: 1}});
    render(<ReviewView connections={[]} privateAmounts />);
    const privateCard = (await screen.findByText("Compra bancaria")).closest('[data-review-item="bank:41"]') as HTMLElement;
    const amount = within(privateCard).getByLabelText("Importe oculto");
    expect(amount).toHaveTextContent("••••••");
    expect(privateCard).not.toHaveTextContent("24,50");
    reviewAction("Sincronizar banco");
    const summary = screen.getByRole("dialog");
    expect(summary).toHaveTextContent("••••••");
    expect(summary).not.toHaveTextContent("24,50");
    expect(screen.getAllByLabelText("Importe oculto")).toHaveLength(1);
  });

  it("previews bank transfer linking and confirms fees", async () => {
    const incomingRow = {
      ...bankPayload.rows[0],
      id: 42,
      bank_account: {id: 10, display_name: "Ahorro", account: {...account, id: 10, name: "Cuenta ahorro"}},
      booking_date: "2026-07-11",
      description: "Abono traspaso",
      amount: 23.5,
      kind: "income" as const,
    };
    const candidate = {
      candidate_type: "bank_row" as const,
      candidate_id: "42",
      source: "bank" as const,
      outgoing: {bank_transaction_id: 41, transaction_id: null, account: {id: account.id, name: account.name}, booking_date: "2026-07-10", description: "Compra bancaria", amount: 24.5},
      incoming: {bank_transaction_id: 42, transaction_id: null, account: {id: 10, name: "Cuenta ahorro"}, booking_date: "2026-07-11", description: "Abono traspaso", amount: 23.5},
      transfer_amount: 23.5,
      fee_amount: 1,
      requires_fee_confirmation: true,
      days_apart: 1,
    };
    const secondCandidate = {
      ...candidate,
      candidate_id: "43",
      incoming: {...candidate.incoming, bank_transaction_id: 43, account: {id: 11, name: "Cuenta ahorro 2"}, description: "Otro abono", amount: 24.5},
      transfer_amount: 24.5,
      fee_amount: 0,
      requires_fee_confirmation: false,
    };
    apiMock.bankReview.mockResolvedValueOnce({...bankPayload, rows: [bankPayload.rows[0], incomingRow]}).mockResolvedValue({...bankPayload, rows: []});
    apiMock.bankTransferOptions.mockResolvedValue({ok: true, candidates: [candidate, secondCandidate]});
    apiMock.bankReviewAction.mockResolvedValue({ok: true, message: "Traspaso bancario enlazado.", removed: [41, 42]});
    render(<ReviewView connections={[]} />);

    const card = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]");
    expect(card).not.toBeNull();
    fireEvent.click(within(card as HTMLElement).getByRole("button", {name: /^Más detalles/}));
    const trigger = within(card as HTMLElement).getByRole("button", {name: "Vincular traspaso"});
    trigger.focus();
    fireEvent.click(trigger);
    expect(await screen.findByText("Vincular traspaso")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
    await waitFor(() => expect(trigger).toHaveFocus());
    fireEvent.click(trigger);
    expect(await screen.findByText("Vincular traspaso")).toBeInTheDocument();
    const candidateSelect = await screen.findByRole("combobox", {name: "Vincular con"});
    expect(candidateSelect).toHaveValue("");
    expect(screen.queryByRole("button", {name: "Confirmar traspaso y comisión"})).not.toBeInTheDocument();
    fireEvent.change(candidateSelect, {target: {value: "bank_row:42"}});
    expect(screen.getByText(/Sale de Cuenta diaria:/)).toBeInTheDocument();
    expect(screen.getByText(/Entra en Cuenta ahorro:/)).toBeInTheDocument();
    expect(apiMock.bankTransferOptions).toHaveBeenCalledWith(41, {signal: expect.any(AbortSignal)});
    fireEvent.click(screen.getByRole("checkbox", {name: /Confirmo que/}));
    fireEvent.click(screen.getByRole("button", {name: "Confirmar traspaso y comisión"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "transfer", {
      candidate_type: "bank_row", candidate_id: "42", confirm_fee: true,
    }));
    await waitFor(() => expect(apiMock.bankReview).toHaveBeenCalledTimes(2));
    expect(apiMock.bankReviewBulk).not.toHaveBeenCalledWith(expect.objectContaining({action: "transfer"}));
  });

  it("cancels a pending transfer search on exit and keeps a completed choice through the next visit", async () => {
    apiMock.bankReview.mockResolvedValue(bankPayload);
    const second = {...manualPair, candidate_id: "alternate"};
    apiMock.bankTransferOptions.mockReturnValueOnce(new Promise(() => undefined))
      .mockResolvedValue({ok: true, candidates: [manualPair, second]});
    const {rerender} = render(<ReviewView connections={[]} />);
    fireEvent.click(await screen.findByRole("button", {name: /^Más detalles de Compra bancaria/}));
    fireEvent.click(await screen.findByRole("button", {name: "Vincular traspaso"}));
    const [, options] = apiMock.bankTransferOptions.mock.calls[0];
    rerender(<ReviewView connections={[]} isActive={false} />);
    expect(options.signal.aborted).toBe(true);
    rerender(<ReviewView connections={[]} />);
    const candidate = await screen.findByRole("combobox", {name: "Vincular con"});
    fireEvent.change(candidate, {target: {value: "transfer_group:alternate"}});
    rerender(<ReviewView connections={[]} isActive={false} />);
    await act(async () => rerender(<ReviewView connections={[]} />));
    expect(apiMock.bankTransferOptions).toHaveBeenCalledTimes(2);
    expect(candidate).toHaveValue("transfer_group:alternate");
    expect(candidate).toBeInTheDocument();
  });

  it("retries transfer options and aborts their read when the panel closes", async () => {
    let finish!: (payload: {ok: true; candidates: typeof manualPair[]}) => void;
    apiMock.bankReview.mockResolvedValue(bankPayload);
    apiMock.bankTransferOptions.mockRejectedValueOnce(new Error("Banco ocupado"))
      .mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    render(<ReviewView connections={[]} />);
    fireEvent.click(await screen.findByRole("button", {name: /^Más detalles de Compra bancaria/}));
    const open = await screen.findByRole("button", {name: "Vincular traspaso"});
    open.focus();
    fireEvent.click(open);
    fireEvent.click(await screen.findByRole("button", {name: "Reintentar búsqueda"}));
    expect(await screen.findByText("Buscando coincidencias…")).toBeInTheDocument();
    const [, options] = apiMock.bankTransferOptions.mock.calls[1];
    expect(options.signal.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
    expect(options.signal.aborted).toBe(true);
    await act(async () => finish({ok: true, candidates: [manualPair]}));
    await waitFor(() => expect(open).toHaveFocus());
    expect(screen.queryByRole("heading", {name: "Vincular traspaso"})).not.toBeInTheDocument();
  });

  it("requires a fresh fee confirmation after hiding amounts in a transfer preview", async () => {
    apiMock.bankReview.mockResolvedValue(bankPayload);
    const candidate = {...manualPair, candidate_type: "bank_row", source: "bank", candidate_id: "42",
      requires_fee_confirmation: true, fee_amount: 1, transfer_amount: 23.5,
      incoming: {...manualPair.incoming, amount: 23.5}};
    apiMock.bankTransferOptions.mockResolvedValue({ok: true, candidates: [candidate]});
    const view = render(<ReviewView connections={[]} />);
    fireEvent.click(await screen.findByRole("button", {name: /^Más detalles de Compra bancaria/}));
    fireEvent.click(await screen.findByRole("button", {name: "Vincular traspaso"}));
    fireEvent.click(await screen.findByRole("checkbox", {name: /Confirmo que/}));
    const confirm = screen.getByRole("button", {name: "Confirmar traspaso y comisión"});
    expect(confirm).not.toHaveAttribute("aria-disabled");
    view.rerender(<ReviewView connections={[]} privateAmounts />);
    const preview = screen.getByRole("region", {name: "Vista previa del traspaso"});
    expect(preview).not.toHaveTextContent(/23,50|24,50|1,00/);
    expect(within(preview).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(confirm);
    expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
    view.rerender(<ReviewView connections={[]} />);
    expect(screen.getByRole("checkbox", {name: /Confirmo que/})).not.toBeChecked();
    expect(confirm).toHaveAttribute("aria-disabled", "true");
  });

  it("ignores cancelled transfer requests", async () => {
    const scheduledFrames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      scheduledFrames.push(callback);
      return scheduledFrames.length;
    });
    const otherOrigin = {
      ...bankPayload.rows[0],
      id: 42,
      bank_account: {id: 10, display_name: "Ahorro", account: {...account, id: 10, name: "Cuenta ahorro"}},
      description: "Otro cargo",
      amount: 12,
      possible_transfer: true,
    };
    const firstCand = {
      candidate_type: "bank_row" as const,
      candidate_id: "99",
      source: "bank" as const,
      outgoing: {bank_transaction_id: 41, transaction_id: null, account: {id: account.id, name: account.name}, booking_date: "2026-07-10", description: "Compra bancaria", amount: 24.5},
      incoming: {bank_transaction_id: 99, transaction_id: null, account: {id: 10, name: "Cuenta ahorro"}, booking_date: "2026-07-11", description: "Abono traspaso", amount: 24.5},
      transfer_amount: 24.5,
      fee_amount: 0,
      requires_fee_confirmation: false,
      days_apart: 1,
    };
    const secondCand = {
      ...firstCand,
      candidate_id: "100",
      outgoing: {...firstCand.outgoing, bank_transaction_id: 42, account: {id: 10, name: "Cuenta ahorro"}, description: "Otro cargo", amount: 12},
      incoming: {...firstCand.incoming, bank_transaction_id: 100, account: {id: 11, name: "Cuenta secundaria"}, amount: 12},
      transfer_amount: 12,
    };
    const initialPayload = {...bankPayload, rows: [bankPayload.rows[0], otherOrigin]};
    let finishFirstTransfer!: () => void;
    apiMock.bankReview.mockResolvedValueOnce(initialPayload).mockResolvedValue({...initialPayload, rows: [otherOrigin]});
    apiMock.bankTransferOptions.mockImplementation((id: number) => Promise.resolve({ok: true, candidates: id === 41 ? [firstCand] : [secondCand]}));
    apiMock.bankReviewAction.mockImplementationOnce(() => new Promise((resolve) => {
      finishFirstTransfer = () => resolve({ok: true, message: "Traspaso enlazado", removed: [41, 99]});
    }));
    render(<ReviewView connections={[]} />);

    const firstCard = (await screen.findByText("Compra bancaria")).closest('[data-review-item="bank:41"]') as HTMLElement;
    fireEvent.click(within(firstCard).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(firstCard).getByRole("button", {name: "Vincular traspaso"}));
    fireEvent.change(await screen.findByRole("combobox", {name: "Vincular con"}), {target: {value: "bank_row:99"}});
    fireEvent.click(screen.getByRole("button", {name: "Confirmar traspaso"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "transfer", {
      candidate_type: "bank_row", candidate_id: "99", confirm_fee: false,
    }));
    const pendingFrames = scheduledFrames.length;
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
    const closeFirstFrame = scheduledFrames[pendingFrames];
    expect(closeFirstFrame).toBeDefined();
    const secondCard = (await screen.findByText("Otro cargo")).closest('[data-review-item="bank:42"]') as HTMLElement;
    fireEvent.click(within(secondCard).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(secondCard).getByRole("button", {name: "Vincular traspaso"}));
    const secondPanel = await screen.findByRole("region", {name: "Vista previa del traspaso"});
    expect(secondPanel).toHaveTextContent(/Cuenta ahorro · 10\/07\/2026/);
    const secondSelect = await within(secondPanel).findByRole("combobox", {name: "Vincular con"});
    secondSelect.focus();
    act(() => closeFirstFrame(0));
    expect(secondSelect).toHaveFocus();
    await act(async () => { finishFirstTransfer(); });
    await waitFor(() => expect(apiMock.bankReview).toHaveBeenCalledTimes(2));
    expect(document.getElementById("bank-transfer-link-panel-42")).toBeInTheDocument();
    expect(secondSelect).toHaveFocus();
    expect(within(secondPanel).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("allows review of skipped transfers", async () => {
    apiMock.bankReview.mockResolvedValue({...emptyBank, unlinked_transfers: [skippedTransfer]});
    render(<ReviewView connections={[]} />);
    expect(await screen.findByRole("heading", {name: "Traspasos omitidos sin vincular"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Revisar traspaso"})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Revisar traspaso"}));
    expect(await screen.findByText("No hay apuntes ni traspasos compatibles en un plazo de 7 días.")).toBeInTheDocument();
    expect(apiMock.bankTransferOptions).toHaveBeenCalledWith(skippedTransfer.id, {signal: expect.any(AbortSignal)});
  });

  it("keeps the linked manual pair after a failed refresh", async () => {
    apiMock.bankReview.mockResolvedValueOnce({...emptyBank, unlinked_transfers: [skippedTransfer]}).mockRejectedValueOnce(new Error("GET falla"));
    apiMock.bankTransferOptions.mockResolvedValue({ok: true, candidates: [manualPair]});
    apiMock.bankReviewAction.mockResolvedValueOnce({ok: true, message: "", removed: [skippedTransfer.id]});
    render(<ReviewView connections={[]} />);
    await screen.findByRole("heading", {name: "Traspasos omitidos sin vincular"});
    fireEvent.click(screen.getByRole("button", {name: "Revisar traspaso"}));
    fireEvent.click(await screen.findByRole("button", {name: "Confirmar traspaso"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(skippedTransfer.id, "transfer", {
      candidate_type: manualPair.candidate_type,
      candidate_id: manualPair.candidate_id,
      confirm_fee: false,
    }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo actualizar la lista");
    expect(screen.queryByRole("heading", {name: "Traspasos omitidos sin vincular"})).not.toBeInTheDocument();
  });

  it("links a bank row to a manual pair with a UUID", async () => {
    const uuidManualPair = {...manualPair, candidate_id: "9e521990-b884-4b44-9ce7-6c939e1c6d3a"};
    apiMock.bankReview.mockResolvedValue(bankPayload);
    apiMock.bankTransferOptions.mockResolvedValue({ok: true, candidates: [uuidManualPair]});
    apiMock.bankReviewAction.mockResolvedValue({ok: true, message: "Origen bancario enlazado al traspaso existente.", removed: [41]});
    render(<ReviewView connections={[]} />);
    const manualCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    fireEvent.click(within(manualCard).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(manualCard).getByRole("button", {name: "Vincular traspaso"}));
    expect(await screen.findByText("Se vinculará el apunte bancario al traspaso existente sin duplicarlo.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Confirmar traspaso"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "transfer", {
      candidate_type: "transfer_group", candidate_id: uuidManualPair.candidate_id, confirm_fee: false,
    }));
  });

  it("keeps details and focus across visits without observing either card for resize", async () => {
    const observed = new Set<Element>();
    vi.stubGlobal("ResizeObserver", class {
      private targets = new Set<Element>();
      observe(element: Element) {this.targets.add(element); observed.add(element);}
      disconnect() {for (const target of this.targets) observed.delete(target);}
    });
    try {
      apiMock.bankReview.mockResolvedValue({...preparedPayload, rows: [
        preparedPayload.rows[0], {...preparedPayload.rows[0], id: 42, description: "Otro cargo"},
      ]});
      const page = (active: boolean) => <>
        <button>Destino</button>
        <div inert={!active}><ReviewView connections={[]} isActive={active} /></div>
      </>;
      const {rerender} = render(page(true));
      const idle = (await screen.findByText("Otro cargo")).closest("article")!;
      const card = screen.getByText("Compra bancaria").closest("article")!;
      const measuring = (row: Element) => [...observed].some((target) => row.contains(target));
      fireEvent.click(within(card).getByRole("button", {name: /^Más detalles/}));
      const rule = within(card).getByRole("button", {name: "Crear regla"});
      expect(measuring(idle)).toBe(false);
      expect(measuring(card)).toBe(false);
      const destination = screen.getByRole("button", {name: "Destino"});
      destination.focus();
      rerender(page(false));
      expect(measuring(idle)).toBe(false);
      expect(measuring(card)).toBe(false);
      expect(destination).toHaveFocus();
      await act(async () => rerender(page(true)));
      expect(measuring(idle)).toBe(false);
      expect(measuring(card)).toBe(false);
      expect(rule).toBeVisible();
      expect(destination).toHaveFocus();
      const close = within(card).getByRole("button", {expanded: true, name: /Cerrar/});
      fireEvent.click(close);
      expect(within(card).getByRole("button", {name: /^Más detalles/})).toHaveFocus();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("applies a suggested bank category", async () => {
    apiMock.bankReview.mockResolvedValue({...bankPayload, categories: [incomeCategory], rows: [{...incomeRow, category: null}]});
    render(<ReviewView connections={[]} />);
    const card = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    expect(within(card).getByRole("button", {name: "Categoría: Comida"})).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", {name: "Categoría: Comida"}));
    expect(within(card).getByRole("combobox", {name: "Categoría"})).toBeInTheDocument();
    expect(within(card).getByRole("option", {name: "Comida", selected: true})).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", {name: "Importar movimiento"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "confirm", {
      category: 2,
      refund_for: "",
      remember_category: false,
    }));
    fireEvent.click(within(card).getByRole("button", {name: /^Más detalles/}));
    expect(within(card).queryByRole("checkbox")).toBeNull();
  });

  it.each(["legacy", "cached"])("rechecks a bank alert before overriding a transfer warning (%s)", async (origin) => {
    const current = {...bankPayload, rows: [{...bankPayload.rows[0], category, comparison: null}]};
    const legacy = {...bankPayload, rows: [{...bankPayload.rows[0], category, comparison: undefined}]};
    apiMock.bankReview.mockResolvedValueOnce(origin === "legacy" ? legacy : offlineReview("/api/bank-review/", current))
      .mockResolvedValue(current);
    render(<ReviewView connections={[]} />);
    fireEvent.click(await screen.findByRole("button", {name: /Posible traspaso Comprobar/}));
    expect(screen.queryByRole("button", {name: "Importar movimiento igualmente"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Volver a comprobar"}));
    expect(await screen.findByRole("button", {name: "Importar movimiento igualmente"})).toBeEnabled();
    expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
  });

  it("requires transfer review before importing a bank row", async () => {
    apiMock.bankReview.mockResolvedValue(bankPayload);
    render(<ReviewView connections={[]} />);
    const blockedCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    expect(within(blockedCard).getByText(/Posible traspaso/)).toBeInTheDocument();
    expect(within(blockedCard).queryByRole("button", {name: "Importar movimiento"})).not.toBeInTheDocument();
    fireEvent.click(within(blockedCard).getByRole("button", {name: /Comprobar/}));
    expect(within(blockedCard).getByRole("button", {name: "Vincular traspaso"})).toBeEnabled();
    expect(apiMock.bankReviewAction).not.toHaveBeenCalled();
    expect(blockedCard.querySelector('[data-review-inline-field="category"] button')).not.toBeNull();
    expect(blockedCard.querySelector('[data-review-inline-field="date"] button')).toBeNull();
    expect(blockedCard.querySelector('[data-review-inline-field="kind"] button')).toBeNull();
    expect(blockedCard.querySelector('[data-review-inline-field="account"] button')).toBeNull();
    expect(blockedCard.querySelector('[data-review-inline-field="amount"] button')).toBeNull();
  });

  it("keeps the original card position and focus when choosing a category with the keyboard", async () => {
    apiMock.bankReview.mockResolvedValue({...preparedPayload, categories: [category, ocio]});
    render(<ReviewView connections={[]} />);
    const card = (await screen.findByText("Compra bancaria")).closest("article")!;
    const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => undefined);
    const top = (y: number) => new DOMRect(0, y, 320, 100);
    vi.spyOn(card, "getBoundingClientRect").mockReturnValueOnce(top(220)).mockReturnValueOnce(top(246))
      .mockReturnValueOnce(top(220)).mockReturnValueOnce(top(194));
    fireEvent.click(within(card).getByRole("button", {name: "Categoría: Comida"}));
    const input = within(card).getByRole("combobox", {name: "Categoría"});
    expect(input).toHaveFocus();
    expect(scroll).toHaveBeenLastCalledWith({top: 26, behavior: "instant"});
    fireEvent.change(input, {target: {value: "Ocio"}});
    fireEvent.keyDown(input, {key: "Enter"});
    await waitFor(() => expect(within(card).getByRole("button", {name: "Categoría: Ocio"})).toHaveFocus());
    expect(scroll).toHaveBeenLastCalledWith({top: -26, behavior: "instant"});
    fireEvent.click(within(card).getByRole("button", {name: /^Más detalles/}));
    expect(within(card).getByRole("region", {name: "Cambio desde la última sincronización"})).toBeVisible();
    expect(within(card).queryByRole("button", {name: "Ver cambios"})).toBeNull();
    expect(within(card).getByText("Comida").tagName).toBe("DEL");
  });

  it("shows field errors without offering to edit imported amounts or dates", async () => {
    const invalid = {...bankPayload.rows[0], amount: 0, booking_date: "", possible_transfer: false};
    apiMock.bankReview.mockResolvedValue({...bankPayload, rows: [invalid]});
    render(<ReviewView connections={[]} privateAmounts />);
    const card = (await screen.findByText("Compra bancaria")).closest("article")!;
    expect(within(card).getByText("Falta la fecha.")).toHaveAttribute("role", "alert");
    expect(within(card).getByText("El importe debe ser mayor que 0.")).toHaveAttribute("role", "alert");
    expect(within(card).getByLabelText("Importe oculto")).toHaveTextContent("••••••");
    expect(within(card).queryByRole("button", {name: /^(Importe|Fecha|Incorporar|Importar movimiento)/})).not.toBeInTheDocument();
  });

  it("links a refund without creating a rule", async () => {
    const duplicateIncome = {...incomeRow, possible_duplicate: true, comparison: null};
    apiMock.bankReview.mockResolvedValue({...bankPayload, categories: [incomeCategory], refund_candidates: [refundCandidate], rows: [duplicateIncome]});
    render(<ReviewView connections={[]} />);
    const forceCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    fireEvent.click(within(forceCard).getByRole("button", {name: /^Más detalles/}));
    fireEvent.change(within(forceCard).getByLabelText("Reembolso de gasto"), {target: {value: "77"}});
    fireEvent.click(within(forceCard).getByRole("button", {name: "Importar movimiento igualmente"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "force", {
      category: 2,
      refund_for: 77,
      remember_category: false,
    }));
  });

  it("recovers from a bank category error", async () => {
    apiMock.bankReview.mockResolvedValue({
      ...bankPayload,
      rows: [{...bankPayload.rows[0], suggested_category: null, possible_transfer: false}],
    });
    render(<ReviewView connections={[]} />);
    const errCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    const categoryTrigger = within(errCard).getByRole("button", {name: "Elegir categoría"});
    expect(within(errCard).getByRole("button", {name: "Importar movimiento"})).toBeDisabled();
    expect(within(errCard).queryByText("Selecciona una categoría.")).not.toBeInTheDocument();
    expect(within(errCard).getByText("Elige una categoría para importar el movimiento.")).toHaveClass("sr-only");
    expect(within(errCard).queryByRole("alert")).toBeNull();
    fireEvent.click(categoryTrigger);
    const categoryEditor = within(errCard).getByRole("combobox", {name: "Categoría"});
    expect(categoryEditor).toHaveFocus();
    expect(within(errCard).queryByText("Selecciona una categoría.")).not.toBeInTheDocument();
    fireEvent.keyDown(categoryEditor, {key: "Escape"});
    await waitFor(() => expect(within(errCard).getByRole("button", {name: "Elegir categoría"})).toHaveFocus());
    fireEvent.click(within(errCard).getByRole("button", {name: "Elegir categoría"}));
    fireEvent.click(within(errCard).getByRole("option", {name: "Comida"}));
    expect(within(errCard).getByRole("button", {name: "Importar movimiento"})).toBeEnabled();
  });

  it("confirms the edited bank category without creating a rule after closing details", async () => {
    const nextCategory = {...category, id: 3, name: "Ocio", display_name: "Ocio", kind: "income" as const};
    apiMock.bankReview.mockResolvedValue({...bankPayload, categories: [incomeCategory, nextCategory], rows: [incomeRow]});
    render(<ReviewView connections={[]} />);
    const overrideCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    fireEvent.click(within(overrideCard).getByRole("button", {name: "Categoría: Comida"}));
    const categoryInput = within(overrideCard).getByRole("combobox", {name: "Categoría"});
    fireEvent.focus(categoryInput);
    fireEvent.change(categoryInput, {target: {value: "Ocio"}});
    fireEvent.keyDown(categoryInput, {key: "Enter"});
    fireEvent.click(within(overrideCard).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(overrideCard).getByRole("button", {name: /^Cerrar detalles/}));
    fireEvent.click(within(overrideCard).getByRole("button", {name: "Importar movimiento"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "confirm", {
      category: 3,
      refund_for: "",
      remember_category: false,
    }));
  });

  it("keeps the selected refund when closing details", async () => {
    apiMock.bankReview.mockResolvedValue({...bankPayload, categories: [incomeCategory], refund_candidates: [refundCandidate], rows: [incomeRow]});
    render(<ReviewView connections={[]} />);
    const refundCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    fireEvent.click(within(refundCard).getByRole("button", {name: /^Más detalles/}));
    fireEvent.change(within(refundCard).getByLabelText("Reembolso de gasto"), {target: {value: "77"}});
    fireEvent.click(within(refundCard).getByRole("button", {name: /^Cerrar detalles/}));
    fireEvent.click(within(refundCard).getByRole("button", {name: "Importar movimiento"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "confirm", {
      category: 2,
      refund_for: 77,
      remember_category: false,
    }));
  });

  it("reconfirms the split for a linked refund", async () => {
    const linkedRefundRow = {
      ...bankPayload.rows[0],
      kind: "income" as const,
      category: null,
      suggested_category: null,
      prediction: null,
      possible_transfer: false,
      reopened_refund: {id: 77, date: "2026-07-08", description: "Compra anterior"},
      reopened_split: {
        transaction_id: 88,
        allocations: [
          {category: incomeCategory, amount: 65, position: 0},
          {category: {...incomeCategory, id: 3, name: "Compensación", display_name: "Compensación"}, amount: 65, position: 1},
        ],
      },
    };
    apiMock.bankReview.mockResolvedValue({...bankPayload, categories: [incomeCategory], rows: [linkedRefundRow]});
    apiMock.bankReviewAction.mockResolvedValue({ok: true, message: "Reembolso bancario confirmado.", removed: [41]});
    render(<ReviewView connections={[]} />);
    const splitCard = (await screen.findByText("Compra bancaria")).closest('[data-review-item="bank:41"]') as HTMLElement;
    fireEvent.click(within(splitCard).getByRole("button", {name: /^Más detalles/}));
    const refundNote = within(splitCard).getByText("Reembolso vinculado").closest("p");
    expect(refundNote).toHaveTextContent("Compra anterior · 08/07/2026");
    expect(within(splitCard).queryByLabelText("Reembolso de gasto")).not.toBeInTheDocument();
    fireEvent.click(within(splitCard).getByRole("button", {name: /^Cerrar detalles/}));
    fireEvent.click(within(splitCard).getByRole("button", {name: "Reconfirmar reparto"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "confirm", {
      category: "",
      refund_for: 77,
      remember_category: false,
    }));
  });

  it("shows a bank mutation error once", async () => {
    apiMock.bankReview.mockResolvedValue({...bankPayload, rows: [{...bankPayload.rows[0], possible_transfer: false}]});
    apiMock.bankReviewAction.mockRejectedValueOnce(new Error("Fallo temporal"));
    render(<ReviewView connections={[]} />);
    const errCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    const action = within(errCard).getByRole("button", {name: "Importar movimiento"});
    action.focus();
    fireEvent.click(action);
    expect(await screen.findByRole("alert")).toHaveTextContent("Fallo temporal");
    expect(screen.getByText("Compra bancaria")).toBeInTheDocument();
    expect(action).toHaveFocus();
    expect(document.querySelector(".view-stack > .message.error")).toBeNull();
  });

  it("preserves an edited category across bank sync", async () => {
    const unrelatedRow = {...bankPayload.rows[0], id: 42, description: "Otra compra bancaria", category: category, suggested_category: null, possible_transfer: false};
    const firstPayload = {...bankPayload, categories: [category, ocio], rows: [{...bankPayload.rows[0], possible_transfer: false}, unrelatedRow]};
    const refreshedPayload = {...firstPayload, rows: [
      {...firstPayload.rows[0], category: null, suggested_category: category},
      {...unrelatedRow, category: ocio, suggested_category: null},
    ]};
    apiMock.bankReview.mockResolvedValueOnce(firstPayload).mockResolvedValueOnce(refreshedPayload);
    render(<ReviewView connections={[connection(10)]} />);
    const dirtyCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    const cleanCard = screen.getByText("Otra compra bancaria").closest('[data-review-item="bank:42"]') as HTMLElement;
    expect(within(cleanCard).getByRole("button", {name: "Categoría: Comida"})).toBeInTheDocument();
    chooseOcio(dirtyCard, "Categoría: Comida");
    reviewAction("Sincronizar banco");
    fireEvent.click(screen.getByRole("button", {name: "Sincronizar Banco 10"}));
    await waitFor(() => expect(apiMock.syncBank).toHaveBeenCalledWith(10));
    await waitFor(() => expect(apiMock.bankReview).toHaveBeenCalledTimes(2));
    expect(await within(cleanCard).findByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument();
    expect(within(dirtyCard).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument();
    expect(dirtyCard.closest(".review-page")).toHaveAttribute("data-unsaved-draft");
  });

  it("skips a bank row from the action menu", async () => {
    apiMock.bankReview.mockResolvedValueOnce(preparedPayload);
    apiMock.bankReviewAction.mockResolvedValueOnce({ok: true, message: "", removed: [41]});
    render(<ReviewView connections={[]} />);
    const skipCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    fireEvent.click(within(skipCard).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(skipCard).getByRole("button", {name: "Omitir"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "skip", {}));
    await waitFor(() => expect(screen.queryByText("Compra bancaria")).not.toBeInTheDocument());
    expect(apiMock.bankReview).toHaveBeenCalledTimes(2);
    expect(apiMock.imports).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Movimiento bancario omitido.");
  });

  it("keeps skipped transfers available for review", async () => {
    apiMock.bankReview.mockResolvedValueOnce(bankPayload).mockResolvedValueOnce({...emptyBank, unlinked_transfers: [skippedTransfer]});
    apiMock.bankReviewAction.mockResolvedValueOnce({ok: true, message: "Movimiento bancario omitido.", removed: [bankPayload.rows[0].id]});
    render(<ReviewView connections={[]} />);
    const exitCard = (await screen.findByText("Compra bancaria")).closest('[data-review-item="bank:41"]') as HTMLElement;
    fireEvent.click(within(exitCard).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(exitCard).getByRole("button", {name: "Omitir"}));
    await waitFor(() => expect(exitCard).toHaveAttribute("data-review-exiting", "true"));
    const unlinked = await screen.findByRole("region", {name: "Traspasos omitidos sin vincular"});
    expect(within(unlinked).getByText(/Compra bancaria/)).toBeInTheDocument();
    finishExit(exitCard);
    await waitFor(() => expect(exitCard).not.toBeInTheDocument());
    expect(within(screen.getByRole("region", {name: "Traspasos omitidos sin vincular"})).getByText(/Compra bancaria/)).toBeInTheDocument();
  });

  it("confirms a single bank row", async () => {
    apiMock.bankReview.mockResolvedValueOnce(preparedPayload);
    apiMock.bankReviewAction.mockResolvedValueOnce({ok: true, message: "", removed: [41]});
    render(<ReviewView connections={[]} />);
    const confirmCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    fireEvent.click(within(confirmCard).getByRole("button", {name: "Importar movimiento"}));
    await waitFor(() => expect(apiMock.bankReviewAction).toHaveBeenCalledWith(41, "confirm", expect.anything()));
    await waitFor(() => expect(screen.queryByText("Compra bancaria")).not.toBeInTheDocument());
    expect(apiMock.bankReview).toHaveBeenCalledTimes(2);
    expect(apiMock.imports).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/No hay movimientos bancarios pendientes/)).not.toBeInTheDocument();
    expect(screen.getByText("Todo revisado.")).toBeVisible();
  });

  it("resumes reading an accepted bank sync after the first connection refresh fails", async () => {
    const refreshConnections = vi.fn().mockRejectedValueOnce(new Error("Sin respuesta")).mockResolvedValue(undefined);
    render(<ReviewView connections={[connection(10)]} refreshConnections={refreshConnections} />);
    reviewAction("Sincronizar banco");
    const sync = await screen.findByRole("button", {name: "Sincronizar Banco 10"});
    apiMock.bankReview.mockRejectedValueOnce(new Error("Cola no disponible")).mockResolvedValue(preparedPayload);
    vi.useFakeTimers();
    try {
      await act(async () => {fireEvent.click(sync);});
      expect(refreshConnections).toHaveBeenCalledOnce();
      expect(sync).toHaveAttribute("aria-busy", "true");
      expect(screen.getByText(/Volveremos a consultar el estado/)).toBeVisible();
      expect(screen.getByRole("alert")).toHaveTextContent("Cola no disponible");
      fireEvent.click(sync);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(refreshConnections).toHaveBeenCalledTimes(2);
      expect(apiMock.syncBank).toHaveBeenCalledOnce();
      expect(screen.queryByText(/Volveremos a consultar el estado/)).toBeNull();
      expect(screen.queryByText(/Sin respuesta/)).toBeNull();
      expect(screen.getByText("Compra bancaria")).toBeInTheDocument();
      expect(screen.queryByText(/Cola no disponible/)).toBeNull();
      expect(sync).not.toHaveAttribute("aria-busy");
    } finally {
      vi.useRealTimers();
    }
  });

  it("guards repeated bank syncs and reports failures per bank", async () => {
    let finishSync!: (value: {ok: true}) => void;
    apiMock.syncBank.mockReturnValueOnce(new Promise((resolve) => {finishSync = resolve;})).mockRejectedValueOnce(new Error("Sin conexión"));
    const refreshConnections = vi.fn().mockResolvedValue(undefined);
    const inactiveConnection = {...connection(12), accounts: [{...account, active: false}]};
    render(<ReviewView connections={[connection(10), connection(11), inactiveConnection]} refreshConnections={refreshConnections} />);
    reviewAction("Sincronizar banco");
    const first = await screen.findByRole("button", {name: "Sincronizar Banco 10"});
    const second = screen.getByRole("button", {name: "Sincronizar Banco 11"});
    expect(screen.queryByRole("button", {name: "Sincronizar Banco 12"})).not.toBeInTheDocument();
    fireEvent.click(first);
    fireEvent.click(first);
    expect(apiMock.syncBank.mock.calls).toEqual([[10]]);
    expect(first).toHaveAttribute("aria-busy", "true");
    expect(second).not.toHaveAttribute("aria-disabled");
    fireEvent.click(second);
    expect(await within(second.closest(".review-sync-bar") as HTMLElement).findByRole("alert")).toHaveTextContent("Sin conexión");
    expect(apiMock.syncBank.mock.calls).toEqual([[10], [11]]);
    expect(first).toHaveAttribute("aria-busy", "true");
    await act(async () => finishSync({ok: true}));
    expect(refreshConnections).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveAttribute("aria-busy");
  });

  it("opens bank connections to review a link", async () => {
    const onOpenBankConnections = vi.fn();
    const syncingConnection = {...connection(10), sync_status: "syncing", sync_status_display: "Sincronizando"};
    const {rerender} = render(<ReviewView connections={[syncingConnection]} onOpenBankConnections={onOpenBankConnections} />);
    reviewAction("Sincronizar banco");
    const syncingLabel = await screen.findByText(/Sincronizando…/);
    expect(syncingLabel.closest(".review-sync-bar")).toHaveAttribute("data-review-sync-state", "syncing");
    expect(screen.getByRole("button", {name: "Sincronizar Banco 10"})).toHaveAttribute("aria-disabled", "true");
    rerender(<ReviewView onOpenBankConnections={onOpenBankConnections} connections={[{
      ...syncingConnection,
      status: "needs_reconnect",
      sync_status: "error",
      sync_status_display: "Error",
      last_error: "Reconecta la cuenta",
    }]} />);
    const errorLabel = await screen.findByText(/Conexión interrumpida/);
    expect(errorLabel.closest(".review-sync-bar")).toHaveAttribute("data-review-sync-state", "error");
    fireEvent.click(screen.getByRole("button", {name: "Revisar conexión"}));
    expect(onOpenBankConnections).toHaveBeenCalledOnce();
  });

  it("imports only safe bank rows", async () => {
    const ready = {...bankPayload.rows[0], possible_transfer: false, description: "Movimiento preparado", category};
    const attention = {...bankPayload.rows[0], id: 42, possible_transfer: true, description: "Posible traspaso bancario", fingerprint: "different"};
    apiMock.bankReview.mockResolvedValue({...bankPayload, rows: [ready, attention]});
    render(<ReviewView connections={[]} />);
    expect(await screen.findByText("Movimiento preparado")).toBeInTheDocument();
    expect(screen.getByText("Posible traspaso bancario")).toBeInTheDocument();
    await confirmSafe("bank");
    await waitFor(() => expect(apiMock.bankReviewBulk).toHaveBeenCalledWith({action: "import_safe", rows: [41]}));
  });

  it("includes suggested categories in a bulk bank confirmation", async () => {
    apiMock.bankReview.mockResolvedValue(preparedPayload);
    render(<ReviewView connections={[]} />);
    const card = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    reviewAction("Seleccionar");
    fireEvent.click(within(card).getByRole("checkbox", {name: "Seleccionar Compra bancaria"}));
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Importar movimientos seleccionados"}));
    await waitFor(() => expect(apiMock.bankReviewBulk).toHaveBeenCalledWith({action: "confirm", rows: [41], categories: {41: "2"}}));
    await waitFor(() => expect(screen.getByRole("button", {name: "Más opciones de revisión"})).toHaveAttribute("aria-expanded", "false"));
    expect(screen.queryByRole("dialog", {name: "Acciones de selección"})).not.toBeInTheDocument();
  });

  it("reports partial bank imports in English from the counts, even with a Spanish server", async () => {
    apiMock.bankReviewBulk.mockResolvedValueOnce({ok: true, message: "2 movimientos procesados.", removed: [41, 42], failed: [43]});
    const publish = vi.fn();
    const committed = vi.fn().mockResolvedValue(undefined);
    setLocale("en", {persist: false});
      await submitReview({source: "bank", bulk: {action: "confirm", rows: [41, 42, 43], categories: {}}}, publish, committed);
      expect(publish).toHaveBeenCalledWith({kind: "error", message: "2 transactions processed. 1 transaction still needs review."});
      expect(committed).toHaveBeenCalledWith([41, 42], true);
  });

  it("keeps failed bank rows and their categories available", async () => {
    apiMock.bankReview.mockResolvedValue({...preparedPayload, categories: [category, ocio]});
    apiMock.bankReviewBulk.mockResolvedValue({ok: true, message: "1 movimiento requiere revisión individual.", removed: [], failed: [41]});
    render(<ReviewView connections={[]} />);
    const failCard = (await screen.findByText("Compra bancaria")).closest("[data-review-item=\"bank:41\"]") as HTMLElement;
    chooseOcio(failCard, "Categoría: Comida");
    reviewAction("Seleccionar");
    fireEvent.click(within(failCard).getByRole("checkbox", {name: "Seleccionar Compra bancaria"}));
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Importar movimientos seleccionados"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Queda 1 movimiento por revisar.");
    expect(screen.getByText("Compra bancaria")).toBeInTheDocument();
    expect(apiMock.bankReviewBulk).toHaveBeenCalledWith({action: "confirm", rows: [41], categories: {41: "3"}});
    await waitFor(() => expect(apiMock.bankReview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("button", {name: "Importar movimientos seleccionados"})).not.toHaveAttribute("aria-busy", "true"));
    closeSheet();
    fireEvent.click(screen.getByRole("button", {name: "Cancelar selección"}));
    expect(within(failCard).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument();
    expect(failCard.closest(".review-page")).toHaveAttribute("data-unsaved-draft");
  });

  it("restores focus between noncontiguous bank rows after a partial import", async () => {
    const rows = [
      {...bankPayload.rows[0], id: 41, description: "Movimiento A", category, suggested_category: null, possible_transfer: false},
      {...bankPayload.rows[0], id: 42, description: "Movimiento B", category, suggested_category: null, possible_transfer: false},
      {...bankPayload.rows[0], id: 43, description: "Movimiento C", category, suggested_category: null, possible_transfer: false},
      {...bankPayload.rows[0], id: 44, description: "Movimiento D", category, suggested_category: null, possible_transfer: false},
    ];
    apiMock.bankReview
      .mockResolvedValueOnce({...bankPayload, rows})
      .mockResolvedValueOnce({...bankPayload, rows: [rows[0], rows[2]]});
    apiMock.bankReviewBulk.mockResolvedValue({ok: true, message: "Movimiento C requiere revisión.", removed: [42, 44], failed: [43]});
    render(<ReviewView connections={[]} />);
    const cardB = (await screen.findByText("Movimiento B")).closest('[data-review-item="bank:42"]') as HTMLElement;
    const cardC = screen.getByText("Movimiento C").closest('[data-review-item="bank:43"]') as HTMLElement;
    const cardD = screen.getByText("Movimiento D").closest('[data-review-item="bank:44"]') as HTMLElement;
    reviewAction("Seleccionar");
    fireEvent.click(within(cardB).getByRole("checkbox", {name: "Seleccionar Movimiento B"}));
    fireEvent.click(within(cardC).getByRole("checkbox", {name: "Seleccionar Movimiento C"}));
    fireEvent.click(within(cardD).getByRole("checkbox", {name: "Seleccionar Movimiento D"}));
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Importar movimientos seleccionados"}));
    await waitFor(() => expect(cardB).toHaveAttribute("data-review-exiting", "true"));
    expect(cardD).toHaveAttribute("data-review-exiting", "true");
    expect(cardC).not.toHaveAttribute("data-review-exiting");
    finishExit(cardB);
    await waitFor(() => expect(cardB).not.toBeInTheDocument());
    finishExit(cardD);
    await waitFor(() => expect(cardC.contains(document.activeElement)).toBe(true));
  });

  it("paginates CSV rows and applies bulk actions", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    render(<ReviewView connections={[]} />);
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledWith(61, expect.any(URLSearchParams), {signal: expect.any(AbortSignal)}));
    expect((apiMock.importRows.mock.calls[0][1] as URLSearchParams).toString()).toBe("page=1&status=pending");

    expect(await screen.findByRole("button", {name: "Pendientes 1"})).toHaveAttribute("aria-pressed", "true");
    const row = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]');
    expect(row).not.toBeNull();
    reviewAction("Seleccionar");
    fireEvent.click(within(row as HTMLElement).getByRole("checkbox", {name: "Seleccionar Compra CSV"}));
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Omitir filas seleccionadas"}));
    await waitFor(() => expect(apiMock.importBulk).toHaveBeenCalledWith(61, {action: "skip", rows: [71]}));

    await waitFor(() => expect(within(row as HTMLElement).getByRole("button", {name: "Importar"})).toBeEnabled());
    fireEvent.click(within(row as HTMLElement).getByRole("button", {name: "Importar"}));
    await waitFor(() => expect(apiMock.importRowAction).toHaveBeenCalledWith(71, {action: "confirm", input: {
      category: "",
      new_category: "",
      new_subcategory: "",
    }}));

    reviewAction("Lotes CSV");
    fireEvent.click(screen.getByRole("button", {name: "Todas 1"}));
    await waitFor(() => expect(apiMock.importRows).toHaveBeenLastCalledWith(61, expect.any(URLSearchParams), {signal: expect.any(AbortSignal)}));
    const lastImportRowsCall = apiMock.importRows.mock.calls[apiMock.importRows.mock.calls.length - 1];
    expect((lastImportRowsCall[1] as URLSearchParams).toString()).toBe("page=1");
  });

  it("skips an individual CSV row", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    render(<ReviewView connections={[]} />);

    const skipRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    fireEvent.click(within(skipRow).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(skipRow).getByRole("button", {name: "Omitir"}));
    await waitFor(() => expect(apiMock.importRowAction).toHaveBeenCalledWith(71, {action: "skip", input: {}}));
  });

  it("preserves split details when confirming a reopened CSV row", async () => {
    const reopenedRows: ImportRowsPayload = {
      ...csvRows,
      results: [{
        ...csvRows.results[0],
        transaction_id: 81,
        category_rule_matches: [{id: 88, description: "Compra CSV", kind: "expense", category, priority: 1, match_mode: "exact", account_id: null, amount_min: null, amount_max: null}],
        reopened_split: {
          transaction_id: 81,
          allocations: [{category, amount: 10, position: 0}, {category: null, amount: 5, position: 1}],
        },
        reopened_refund: {id: 72, date: "2026-07-01", description: "Compra original CSV"},
      }],
    };
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue(reopenedRows);
    apiMock.importRowAction.mockResolvedValue({ok: true, message: "Reparto reconfirmado.", removed: [71]});
    render(<ReviewView connections={[]} />);

    const splitRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    expect(splitRow).toHaveTextContent("Reabierto");
    expect(within(splitRow).getByRole("button", {name: "Reconfirmar reparto"})).toBeInTheDocument();
    expect(splitRow.querySelector('[data-review-inline-field="category"] button')).toBeNull();
    expect(within(splitRow).queryByRole("button", {name: "Guardar categoría"})).not.toBeInTheDocument();
    fireEvent.click(within(splitRow).getByRole("button", {name: /^Más detalles/}));
    const preserved = within(splitRow).getByText("Reparto existente").closest("p");
    expect(preserved).toHaveTextContent("Comida");
    expect(preserved).toHaveTextContent("Sin categoría");
    expect(within(splitRow).queryByRole("button", {name: "Guardar categoría"})).not.toBeInTheDocument();
    const refundNote = within(splitRow).getByText("Reembolso vinculado").closest("p");
    expect(refundNote).toHaveTextContent("Compra original CSV · 01/07/2026");
    expect(within(splitRow).queryByRole("textbox", {name: "Nueva categoría"})).not.toBeInTheDocument();
    fireEvent.click(within(splitRow).getByRole("button", {name: /^Cerrar detalles/}));
    fireEvent.click(within(splitRow).getByRole("button", {name: "Reconfirmar reparto"}));
    await waitFor(() => expect(apiMock.importRowAction).toHaveBeenCalledWith(71, {action: "confirm", input: {
      category: "",
      new_category: "",
      new_subcategory: "",
    }}));
  });

  it("deletes the active CSV batch and selects the next batch", async () => {
    const secondBatch = {...csvImports.batches[0], id: 62, filename: "otro.csv"};
    const secondRows = {
      ...csvRows,
      batch: secondBatch,
      categories: [category, ocio],
      results: [{...csvRows.results[0], id: 72, batch_id: 62, description: "Otra compra CSV"}],
    };
    const importsWithTwoBatches = {...csvImports, batches: [csvImports.batches[0], secondBatch]};
    const importsAfterDeletion = {...csvImports, batches: [secondBatch]};
    let deleted = false;
    apiMock.imports.mockImplementation(() => Promise.resolve(deleted ? importsAfterDeletion : importsWithTwoBatches));
    apiMock.importRows.mockImplementation((batchId: number) => {
      if (batchId === 61 && deleted) return Promise.reject(new Error("deleted batch"));
      return Promise.resolve(batchId === 62 ? secondRows : csvRowsWithOptions);
    });
    apiMock.deleteImportBatch.mockImplementation(async () => {
      deleted = true;
      return {ok: true, message: "Lote eliminado"};
    });
    render(<ReviewView connections={[]} />);

    const delRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    fireEvent.click(within(delRow).getByRole("button", {name: "Elegir categoría"}));
    const combobox = within(delRow).getByRole("combobox", {name: "Categoría"});
    fireEvent.change(combobox, {target: {value: "Ocio"}});
    fireEvent.click(await within(delRow).findByRole("option", {name: "Ocio"}));
    expect(delRow.closest(".review-page")).toHaveAttribute("data-unsaved-draft");
    reviewAction("Seleccionar");
    fireEvent.click(within(delRow).getByRole("checkbox", {name: "Seleccionar Compra CSV"}));
    fireEvent.click(screen.getByRole("button", {name: "Cancelar selección"}));
    reviewAction("Lotes CSV");
    fireEvent.click(screen.getByRole("button", {name: "Eliminar lote CSV movimientos.csv"}));
    expect(await screen.findByRole("dialog", {name: /Eliminar el lote CSV/})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Eliminar lote"}));
    await waitFor(() => expect(apiMock.deleteImportBatch).toHaveBeenCalledWith(61));
    expect(await screen.findByRole("status")).toHaveTextContent("Lote eliminado");
    reviewAction("Lotes CSV");
    expect(await screen.findByText("otro.csv")).toBeInTheDocument();
    expect(screen.queryByText("movimientos.csv")).not.toBeInTheDocument();
    closeSheet();
    const nextRow = await screen.findByText("Otra compra CSV");
    expect(nextRow.closest(".review-page")).not.toHaveAttribute("data-unsaved-draft");
    reviewAction("Seleccionar");
    expect(screen.getByRole("button", {name: "Acciones"})).toBeDisabled();
  });

  it("selects a CSV category from the keyboard", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue(csvRowsWithOptions);
    render(<ReviewView connections={[]} />);

    const kbRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    fireEvent.click(within(kbRow).getByRole("button", {name: "Elegir categoría"}));
    const combobox = within(kbRow).getByRole("combobox", {name: "Categoría"});
    fireEvent.change(combobox, {target: {value: "Ocio"}});
    expect(within(kbRow).getByRole("option", {name: "Ocio"})).toBeInTheDocument();
    fireEvent.keyDown(combobox, {key: "Enter"});
    expect(within(kbRow).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument();
    fireEvent.click(within(kbRow).getByRole("button", {name: "Importar"}));
    await waitFor(() => expect(apiMock.importRowAction).toHaveBeenCalledWith(71, {action: "confirm", input: expect.objectContaining({category: "3"})}));
  });

  it.each(["legacy", "cached"])("requires a live comparison before overriding a duplicate warning (%s)", async (origin) => {
    const row = {...csvRows.results[0], possible_duplicate: true};
    apiMock.imports.mockResolvedValue(csvImports);
    const current = {...csvRows, results: [{...row, comparison: null}]};
    const path = "/api/imports/61/rows/?page=1&status=pending";
    apiMock.importRows.mockResolvedValueOnce(origin === "legacy" ? {...csvRows, results: [row]} : offlineReview(path, current))
      .mockResolvedValue(current);
    render(<ReviewView connections={[]} />);
    fireEvent.click(await screen.findByRole("button", {name: /Posible duplicado Comparar/}));
    expect(screen.queryByText(/Ya no hay una coincidencia/)).toBeNull();
    expect(screen.queryByRole("button", {name: "Importar igualmente"})).toBeNull();
    expect(screen.queryByRole("button", {name: "Omitir esta fila"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Volver a comprobar"}));
    expect(await screen.findByText(/Ya no hay una coincidencia/)).toBeVisible();
    expect(screen.getByRole("button", {name: "Importar igualmente"})).toBeEnabled();
  });

  it("overrides a CSV duplicate warning", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue({...csvRows, results: [{...csvRows.results[0], possible_duplicate: true, comparison: null}]});
    render(<ReviewView connections={[]} />);

    const dupRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    expect(dupRow).toHaveAttribute("data-review-preparation", "needs_attention");
    expect(within(dupRow).queryByRole("button", {name: "Importar"})).not.toBeInTheDocument();
    fireEvent.click(within(dupRow).getByRole("button", {name: /Comparar/}));
    fireEvent.click(within(dupRow).getByRole("button", {name: "Importar igualmente"}));
    await waitFor(() => expect(apiMock.importRowAction).toHaveBeenCalledWith(71, {action: "force", input: {
      category: "",
      new_category: "",
      new_subcategory: "",
    }}));
  });

  it("creates a category on a CSV row", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    render(<ReviewView connections={[]} />);

    const newCatRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    fireEvent.click(within(newCatRow).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(newCatRow).getByRole("button", {name: "Nueva categoría"}));
    fireEvent.change(within(newCatRow).getByRole("textbox", {name: "Nueva categoría"}), {target: {value: "Compras personales"}});
    expect(within(newCatRow).queryByRole("button", {name: "Importar"})).toBeNull();
    fireEvent.click(within(newCatRow).getByRole("button", {name: /^Cerrar detalles/}));
    fireEvent.click(within(newCatRow).getByRole("button", {name: /Nueva categoría · Compras personales/}));
    expect(within(newCatRow).getByRole("textbox", {name: "Nueva categoría"})).toHaveValue("Compras personales");
    fireEvent.change(within(newCatRow).getByRole("textbox", {name: "Subcategoría"}), {target: {value: "Hogar"}});
    fireEvent.click(within(newCatRow).getByRole("button", {name: "Guardar categoría"}));
    await waitFor(() => expect(apiMock.importRowAction).toHaveBeenCalledWith(71, {action: "category", input: {
      category: "",
      new_category: "Compras personales",
      new_subcategory: "Hogar",
    }}));
    expect(newCatRow).not.toHaveAttribute("data-review-exiting");
  });

  it("preserves newer edits when a saved category finishes refreshing", async () => {
    let finishRefresh!: (payload: ImportRowsPayload) => void;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockImplementationOnce(() => new Promise((resolve) => {finishRefresh = resolve;}));
    render(<ReviewView connections={[]} />);

    await screen.findByText("Compra CSV");
    fireEvent.click(screen.getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(screen.getByRole("button", {name: "Nueva categoría"}));
    fireEvent.change(screen.getByRole("textbox", {name: "Nueva categoría"}), {target: {value: "Compras"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar categoría"}));
    await waitFor(() => expect(apiMock.importRows).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByRole("textbox", {name: "Nueva categoría"}), {target: {value: "Hogar"}});
    await act(async () => finishRefresh(csvRows));
    expect(screen.getByRole("textbox", {name: "Nueva categoría"})).toHaveValue("Hogar");
    await confirmSafe("csv");
    expect(await screen.findByRole("alert")).toHaveTextContent("Hay filas con cambios sin guardar");
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
  });

  it("preserves a CSV draft on API failure", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue(csvRowsWithOptions);
    apiMock.importRowAction.mockRejectedValueOnce(new Error("API no disponible"));
    render(<ReviewView connections={[]} />);

    const errRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    chooseOcio(errRow);
    await waitFor(() => expect(within(errRow).getByRole("button", {name: "Categoría: Ocio"})).toHaveFocus());
    const importButton = within(errRow).getByRole("button", {name: "Importar"});
    importButton.focus();
    fireEvent.click(importButton);
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo procesar la fila CSV: API no disponible");
    expect(errRow).toBeInTheDocument();
    expect(within(errRow).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument();
    expect(importButton).toHaveFocus();
    expect(errRow.closest(".review-page")).toHaveAttribute("data-unsaved-draft");
  });

  it("allows editing after a saved CSV category fails to refresh", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRowsWithOptions).mockRejectedValueOnce(new Error("GET CSV caído"));
    apiMock.importRowAction.mockResolvedValueOnce({ok: true, message: "Categoría guardada", removed: []});
    render(<ReviewView connections={[]} />);

    const refreshErrRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    chooseOcio(refreshErrRow);
    fireEvent.click(within(refreshErrRow).getByRole("button", {name: /^Más detalles/}));
    const page = refreshErrRow.closest(".review-page");
    expect(page).toHaveAttribute("data-unsaved-draft");
    fireEvent.click(within(refreshErrRow).getByRole("button", {name: "Guardar categoría"}));
    await waitFor(() => expect(apiMock.importRowAction).toHaveBeenCalledWith(71, {action: "category", input: {category: "3", new_category: "", new_subcategory: ""}}));
    expect(await screen.findByRole("alert")).toHaveTextContent("La acción CSV se completó. No se pudo actualizar la lista");
    expect(screen.getByText("Compra CSV")).toBeInTheDocument();
    expect(within(refreshErrRow).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument();
    expect(page).not.toHaveAttribute("data-unsaved-draft");
    fireEvent.click(within(refreshErrRow).getByRole("button", {name: "Categoría: Ocio"}));
    fireEvent.click(within(refreshErrRow).getByRole("option", {name: "Comida"}));
    expect(within(refreshErrRow).getByRole("button", {name: "Categoría: Comida"})).toBeInTheDocument();
    expect(page).toHaveAttribute("data-unsaved-draft");
    expect(apiMock.importRowAction).toHaveBeenCalledOnce();
  });

  it("does not repeat an import when the CSV refresh fails", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockRejectedValueOnce(new Error("GET CSV caído"));
    apiMock.importRowAction.mockResolvedValueOnce({ok: true, message: "Fila importada", removed: [71]});
    render(<ReviewView connections={[]} />);

    const exitRefreshRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    fireEvent.click(within(exitRefreshRow).getByRole("button", {name: "Importar"}));
    await waitFor(() => expect(exitRefreshRow).toHaveAttribute("data-review-exiting", "true"));
    finishExit(exitRefreshRow);
    const empty = await screen.findByText("Todo revisado.");
    await waitFor(() => expect(document.activeElement).toBe(empty));
    expect(screen.queryByText("Compra CSV")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("La acción CSV se completó. No se pudo actualizar la lista");
    expect(apiMock.importRowAction).toHaveBeenCalledTimes(1);
  });

  it("confirms safe CSV rows in bulk", async () => {
    let resolveConfirmation: ((value: {ok: true; message: string; imported: number; removed: number[]}) => void) | undefined;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.confirmImportBatch.mockImplementation(() => new Promise((resolve) => {
      resolveConfirmation = resolve;
    }));
    render(<ReviewView connections={[]} />);

    const safeButton = await confirmSafe("csv");
    await waitFor(() => expect(safeButton).toHaveAttribute("aria-disabled", "true"));
    expect(safeButton).toHaveAttribute("aria-busy", "true");
    expect(safeButton).not.toBeDisabled();
    fireEvent.click(safeButton);
    expect(apiMock.confirmImportBatch).toHaveBeenCalledTimes(1);
    resolveConfirmation?.({ok: true, message: "1 fila importada.", imported: 1, removed: [71]});
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/^Se ha importado 1 fila\.$/));
  });

  it("blocks safe confirmation while a visible CSV row is dirty", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue(csvRowsWithOptions);
    render(<ReviewView connections={[]} />);

    const visibleDirty = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    chooseOcio(visibleDirty);
    await confirmSafe("csv");
    const csvVisible = screen.getByRole("dialog");
    expect(await within(csvVisible).findByRole("alert")).toHaveTextContent("Hay filas con cambios sin guardar");
    expect(screen.getAllByText("Hay filas con cambios sin guardar. Guárdalos antes de importar las filas sin avisos.")).toHaveLength(1);
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
    expect(within(visibleDirty).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument();
  });

  function mockCsvPagination() {
    const firstPage = {...csvRowsWithOptions, batch: twoPendingRows.batch, count: 2, num_pages: 2, has_next: true};
    const secondPage = {...firstPage, page: 2, has_previous: true, has_next: false, results: [secondRow]};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [firstPage.batch]});
    apiMock.importRows.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(secondPage).mockResolvedValueOnce(firstPage);
  }

  it("counts the whole CSV only when opened and keeps a warning-only page out of manual selection", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue({...csvRows, count: 2, num_pages: 2, has_next: true,
      batch: twoPendingRows.batch, results: [{...csvRows.results[0], possible_duplicate: true}]});
    apiMock.previewSafeBatch.mockResolvedValue({batch: twoPendingRows.batch, safe_count: 1});
    render(<ReviewView connections={[]} />);
    const bar = await screen.findByRole("region", {name: "Confirmación rápida"});
    expect(bar).toHaveTextContent("Todas las páginas del CSV");
    expect(apiMock.previewSafeBatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Más opciones de revisión"}));
    expect(within(screen.getByRole("dialog")).getByRole("button", {name: "Seleccionar"})).toBeDisabled();
    closeSheet();
    await confirmSafe("csv");
    expect(apiMock.previewSafeBatch).toHaveBeenCalledWith(61, expect.any(AbortSignal));
    expect(apiMock.confirmImportBatch).toHaveBeenCalledWith(61, 1);
  });

  it("keeps the whole-file count while paging and blocks confirmation until the page settles", async () => {
    let finish!: (value: ImportRowsPayload) => void;
    const first = {...csvRows, batch: twoPendingRows.batch, count: 2, num_pages: 2, has_next: true};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [first.batch]});
    apiMock.importRows.mockResolvedValueOnce(first).mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
    render(<ReviewView connections={[]} />);
    fireEvent.click(await screen.findByRole("button", {name: "Página siguiente CSV"}));
    const bar = screen.getByRole("region", {name: "Confirmación rápida"});
    expect(bar).toHaveTextContent("Todas las páginas del CSV");
    fireEvent.click(within(bar).getByRole("button", {name: "Revisar lote"}));
    const submit = await screen.findByRole("button", {name: "Importar 2 del CSV"});
    expect(submit).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(submit);
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
    await act(async () => finish({...first, results: [secondRow], page: 2, has_previous: true, has_next: false}));
    expect(submit).not.toHaveAttribute("aria-disabled");
    expect(apiMock.previewSafeBatch).toHaveBeenCalledOnce();
    await act(async () => {fireEvent.click(submit);});
    expect(apiMock.confirmImportBatch).toHaveBeenCalledWith(61, 2);
  });

  it("never substitutes a visible or mismatched count if the file preview fails", async () => {
    mockCsvPagination();
    apiMock.previewSafeBatch.mockResolvedValueOnce({batch: {id: 62, pending_count: 2}, safe_count: 2})
      .mockRejectedValueOnce(new TypeError("Network error"));
    render(<ReviewView connections={[]} />);
    fireEvent.click(await screen.findByRole("button", {name: "Revisar lote"}));
    const dialog = within(screen.getByRole("dialog"));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await dialog.findByRole("alert")).toHaveTextContent("No se han podido contar las filas del archivo");
      expect(dialog.queryByRole("button", {name: /^Importar/})).toBeNull();
      fireEvent.click(dialog.getByRole("button", {name: "Reintentar"}));
    }
    expect(await dialog.findByRole("button", {name: "Importar 2 del CSV"})).toBeEnabled();
    closeSheet();
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
  });

  it("closes a changed total, refreshes the queue and requires another confirmation", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(twoPendingRows).mockResolvedValue(csvRows);
    apiMock.confirmImportBatch.mockRejectedValueOnce(new ApiError("Conflict", 409));
    render(<ReviewView connections={[]} />);
    await screen.findByText("Segunda compra CSV");
    await confirmSafe("csv");
    expect(apiMock.confirmImportBatch).toHaveBeenCalledWith(61, 2);
    expect(apiMock.confirmImportBatch).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("alert")).toHaveTextContent("Ha cambiado el número de filas");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("1 movimiento listo")).toBeVisible();
    expect(screen.getByText("Compra CSV")).toBeVisible();
  });

  it("withdraws a rejected CSV count through a failed refresh and retries only the read", async () => {
    let fail!: (reason: Error) => void;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(twoPendingRows)
      .mockImplementationOnce(() => new Promise((_, reject) => {fail = reject;}))
      .mockResolvedValue(csvRows);
    apiMock.confirmImportBatch.mockRejectedValueOnce(new ApiError("Conflict", 409));
    render(<ReviewView connections={[]} />);
    await screen.findByText("Segunda compra CSV");
    fireEvent.click(screen.getByRole("button", {name: "Revisar lote"}));
    await act(async () => {fireEvent.click(screen.getByRole("button", {name: "Importar 2 del CSV"}));});
    const filter = screen.getByRole("button", {name: "Pendientes"});
    expect(filter).toHaveFocus();
    expect(screen.queryByRole("region", {name: "Confirmación rápida"})).toBeNull();
    expect(screen.queryByText("Todo revisado.")).toBeNull();
    await act(async () => fail(new Error("Sin respuesta")));
    expect(screen.getByText("Sin respuesta")).toBeVisible();
    expect(screen.queryByRole("button", {name: "Revisar lote"})).toBeNull();
    expect(screen.queryByText("Todo revisado.")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(await screen.findByText("1 movimiento listo")).toBeVisible();
    expect(apiMock.confirmImportBatch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", {name: "Revisar lote"}));
    expect(screen.getByRole("button", {name: "Importar 1 del CSV"})).toBeVisible();
  });

  it("blocks safe confirmation for a dirty draft on a different page", async () => {
    mockCsvPagination();
    render(<ReviewView connections={[]} />);

    const page1Row = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    chooseOcio(page1Row);
    fireEvent.click(screen.getByRole("button", {name: "Página siguiente CSV"}));
    expect(await screen.findByText("Segunda compra CSV")).toBeInTheDocument();
    await confirmSafe("csv");
    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent("Hay filas con cambios sin guardar");
    closeSheet();
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Página anterior CSV"}));
    const restored = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    expect(within(restored).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument();
  });

  function mockCsvBatchRoundTrip() {
    const secondBatch = {...csvRows.batch, id: 62, filename: "otro.csv"};
    const secondRows = {...csvRowsWithOptions, batch: secondBatch, results: [{...csvRows.results[0], id: 72, batch_id: 62, description: "Otra compra CSV"}]};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [csvRows.batch, secondBatch]});
    apiMock.importRows.mockResolvedValueOnce(csvRowsWithOptions).mockResolvedValueOnce(secondRows).mockResolvedValueOnce(csvRowsWithOptions);
  }

  it("keeps CSV confirmation scoped to its batch", async () => {
    mockCsvBatchRoundTrip();
    apiMock.confirmImportBatch.mockResolvedValue({ok: true, message: "1 fila importada.", imported: 1, removed: [71]});
    render(<ReviewView connections={[]} />);

    await screen.findByText("Compra CSV");
    reviewAction("Lotes CSV");
    fireEvent.click(screen.getByRole("button", {name: /^otro\.csv/}));
    const otherRow = (await screen.findByText("Otra compra CSV")).closest('[data-review-item="csv:72"]') as HTMLElement;
    chooseOcio(otherRow);
    reviewAction("Lotes CSV");
    fireEvent.click(screen.getByRole("button", {name: /^movimientos\.csv/}));
    const activeRow = (await screen.findByText("Compra CSV")).closest("article")!;
    expect(apiMock.importRows.mock.calls.map(([id]) => id)).toEqual([61, 62, 61]);
    await confirmSafe("csv");
    await waitFor(() => expect(apiMock.confirmImportBatch).toHaveBeenCalledWith(61, 1));
    expect(screen.queryByText(/^Hay filas con cambios sin guardar/)).not.toBeInTheDocument();
    await waitFor(() => expect(activeRow).toHaveAttribute("data-review-exiting", "true"));
    finishExit(activeRow);
    await waitFor(() => expect(screen.queryByText("Compra CSV")).not.toBeInTheDocument());
  });

  it("removes only successful CSV rows", async () => {
    const duplicate = {...csvRows.results[0], id: 72, row_number: 3, description: "Compra duplicada", possible_duplicate: true};
    const initialRows = {...csvRows, batch: {...csvRows.batch, pending_count: 2, row_count: 2}, count: 2, categories: [category], results: [csvRows.results[0], duplicate]};
    const refreshedRows = {...initialRows, batch: {...initialRows.batch, pending_count: 1}, count: 1, results: [duplicate]};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [{...csvImports.batches[0], pending_count: 1, row_count: 2}]});
    apiMock.importRows.mockResolvedValueOnce(initialRows).mockResolvedValueOnce(refreshedRows);
    apiMock.confirmImportBatch.mockResolvedValue({ok: true, message: "1 fila importada.", imported: 1, removed: [71]});
    render(<ReviewView connections={[]} />);

    const safeRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    await confirmSafe("csv");
    await waitFor(() => expect(safeRow).toHaveAttribute("data-review-exiting", "true"));
    finishExit(safeRow);
    expect(await screen.findByText("Compra duplicada")).toBeInTheDocument();
    expect(screen.queryByText("Compra CSV")).not.toBeInTheDocument();
    expect(apiMock.confirmImportBatch).toHaveBeenCalledWith(61, 1);
  });

  it("shows a single error when the confirmed CSV batch cannot refresh", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockRejectedValueOnce(new Error("CSV no disponible"));
    apiMock.confirmImportBatch.mockResolvedValue({ok: true, message: "Lote confirmado", imported: 0, removed: []});
    render(<ReviewView connections={[]} />);

    await confirmSafe("csv");
    const feedback = await screen.findByRole("alert");
    const message = "El lote CSV se confirmó. No se pudo actualizar la lista. Recárgala para ver los cambios. CSV no disponible";
    expect(feedback).toHaveTextContent(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
  });

  it("applies a remote change to a clean CSV row", async () => {
    const remoteRows = {...csvRows, results: [{...csvRows.results[0], category}], categories: [category]};
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockResolvedValueOnce(remoteRows);
    render(<ReviewView connections={[connection(10)]} />);

    const cleanRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    reviewAction("Sincronizar banco");
    fireEvent.click(await screen.findByRole("button", {name: "Sincronizar Banco 10"}));
    closeSheet();
    await waitFor(() => expect(within(cleanRow).getByRole("button", {name: "Categoría: Comida"})).toBeInTheDocument());
  });

  it("preserves a local CSV change during sync", async () => {
    const remoteSyncRows = {...twoPendingRows, results: twoPendingRows.results.map((row) => ({...row, category}))};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [twoPendingRows.batch]});
    apiMock.importRows.mockResolvedValueOnce(twoPendingRows).mockResolvedValueOnce(remoteSyncRows);
    render(<ReviewView connections={[connection(10)]} />);

    const dirtySyncRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    const cleanSyncRow = screen.getByText("Segunda compra CSV").closest("article")!;
    expect(within(cleanSyncRow).getByRole("button", {name: "Elegir categoría"})).toBeInTheDocument();
    chooseOcio(dirtySyncRow);
    reviewAction("Sincronizar banco");
    fireEvent.click(await screen.findByRole("button", {name: "Sincronizar Banco 10"}));
    closeSheet();
    expect(await within(cleanSyncRow).findByRole("button", {name: "Categoría: Comida"})).toBeInTheDocument();
    expect(within(dirtySyncRow).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument();
    expect(dirtySyncRow.closest(".review-page")).toHaveAttribute("data-unsaved-draft");
  });

  function mockCsvHistory() {
    const batch = {...csvRows.batch, row_count: 2};
    const imported = {...secondRow, description: "Compra CSV importada", category, status: "imported" as const, status_display: "Importada", transaction_id: 90};
    const pending = {...csvRowsWithOptions, batch};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [batch]});
    apiMock.importRows.mockImplementation(async (_id: number, params: URLSearchParams) =>
      params.has("status") ? pending : {...pending, count: 2, results: [csvRows.results[0], imported]});
  }

  it("preserves the CSV draft when viewing all rows", async () => {
    mockCsvHistory();
    render(<ReviewView connections={[]} />);

    const filterRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    expect(screen.queryByText("Compra CSV importada")).not.toBeInTheDocument();
    chooseOcio(filterRow);
    reviewAction("Lotes CSV");
    fireEvent.click(screen.getByRole("button", {name: "Todas 2"}));
    expect(await screen.findByText("Compra CSV importada")).toBeInTheDocument();
    const filteredRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    await waitFor(() => expect(within(filteredRow).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument());
  });

  it("restores a CSV draft after pagination", async () => {
    mockCsvPagination();
    render(<ReviewView connections={[]} />);

    const pageRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    chooseOcio(pageRow);
    fireEvent.click(screen.getByRole("button", {name: "Página siguiente CSV"}));
    expect(await screen.findByText("Segunda compra CSV")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Página anterior CSV"}));
    const restoredPageRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    await waitFor(() => expect(within(restoredPageRow).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument());
    expect(apiMock.bankReview).toHaveBeenCalledOnce();
    expect(apiMock.imports).toHaveBeenCalledOnce();
  });

  it("does not restore the previous CSV page when a bank sync finishes late", async () => {
    const first = {...csvRows, num_pages: 2, has_next: true};
    const second = {...first, page: 2, has_previous: true, has_next: false, results: [secondRow]};
    let finishSync!: () => void;
    apiMock.syncBank.mockImplementation(() => new Promise<void>((resolve) => {finishSync = resolve;}));
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockImplementation((_id, params) => Promise.resolve(params.get("page") === "2" ? second : first));
    render(<ReviewView connections={[connection(10)]} />);

    await screen.findByText("Compra CSV");
    reviewAction("Sincronizar banco");
    fireEvent.click(screen.getByRole("button", {name: "Sincronizar Banco 10"}));
    closeSheet();
    fireEvent.click(screen.getByRole("button", {name: "Página siguiente CSV"}));
    expect(await screen.findByText("Segunda compra CSV")).toBeInTheDocument();
    await act(async () => finishSync());
    expect(screen.getByText("Segunda compra CSV")).toBeInTheDocument();
    expect(screen.queryByText("Compra CSV")).not.toBeInTheDocument();
  });

  it("restores a CSV draft after switching batches", async () => {
    mockCsvBatchRoundTrip();
    render(<ReviewView connections={[]} />);

    const batchRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    chooseOcio(batchRow);
    reviewAction("Lotes CSV");
    fireEvent.click(screen.getByRole("button", {name: /^otro\.csv/}));
    expect(await screen.findByText("Otra compra CSV")).toBeInTheDocument();
    reviewAction("Lotes CSV");
    fireEvent.click(screen.getByRole("button", {name: /^movimientos\.csv/}));
    const restoredBatchRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    await waitFor(() => expect(within(restoredBatchRow).getByRole("button", {name: "Categoría: Ocio"})).toBeInTheDocument());
  });

  it("clears CSV drafts when the row disappears", async () => {
    const emptyRows = {...csvRows, batch: {...csvRows.batch, pending_count: 0}, count: 0, results: [], categories: [category, ocio]};
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRowsWithOptions).mockResolvedValueOnce(emptyRows).mockResolvedValueOnce(csvRowsWithOptions);
    apiMock.importBulk.mockResolvedValueOnce({ok: true, message: "Fila importada", removed: [71], failed: []});
    render(<ReviewView connections={[]} />);

    const goneRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    fireEvent.click(within(goneRow).getByRole("button", {name: "Elegir categoría"}));
    const goneBox = within(goneRow).getByRole("combobox", {name: "Categoría"});
    fireEvent.change(goneBox, {target: {value: "Ocio"}});
    fireEvent.click(await within(goneRow).findByRole("option", {name: "Ocio"}));
    reviewAction("Seleccionar");
    fireEvent.click(within(goneRow).getByRole("checkbox", {name: /^Seleccionar/}));
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Importar filas seleccionadas"}));
    await waitFor(() => expect(goneRow).toHaveAttribute("data-review-exiting", "true"));
    finishExit(goneRow);
    await waitFor(() => expect(screen.getByText("Todo revisado.")).toBeInTheDocument());
    reviewAction("Lotes CSV");
    fireEvent.click(screen.getByRole("button", {name: "Todas 1"}));
    const clearedRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    expect(within(clearedRow).getByRole("button", {name: "Elegir categoría"})).toBeInTheDocument();
    reviewAction("Seleccionar");
    expect(within(clearedRow).getByRole("checkbox", {name: /^Seleccionar/})).not.toBeChecked();
  });

  it("locks CSV row actions during a bulk request", async () => {
    let resolveBulk: ((value: {ok: true; message: string; removed: number[]; failed: number[]}) => void) | undefined;
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importBulk.mockImplementation(() => new Promise((resolve) => {
      resolveBulk = resolve;
    }));
    render(<ReviewView connections={[]} />);

    const lockRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    reviewAction("Seleccionar");
    fireEvent.click(within(lockRow).getByRole("checkbox", {name: /^Seleccionar/}));
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Importar filas seleccionadas"}));
    expect(within(lockRow).getByRole("checkbox", {name: /^Seleccionar/})).toBeDisabled();
    expect(within(lockRow).queryByRole("button", {name: "Importar"})).not.toBeInTheDocument();
    expect(lockRow.querySelector('[data-review-inline-field="category"] button')).toBeNull();
    expect(within(lockRow).queryByRole("button", {name: /^Más detalles/})).not.toBeInTheDocument();
    resolveBulk?.({ok: true, message: "Sin cambios", removed: [], failed: []});
    await waitFor(() => expect(within(lockRow).getByRole("button", {name: "Importar"})).toBeEnabled());
    fireEvent.click(within(lockRow).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(lockRow).getByRole("button", {name: "Nueva categoría"}));
    expect(within(lockRow).getByRole("textbox", {name: "Nueva categoría"})).toBeEnabled();
  });

  it("selects only pending CSV rows in Todas", async () => {
    mockCsvHistory();
    render(<ReviewView connections={[]} />);

    await screen.findByText("Compra CSV");
    expect(screen.queryByText("Compra CSV importada")).not.toBeInTheDocument();
    reviewAction("Lotes CSV");
    fireEvent.click(await screen.findByRole("button", {name: "Todas 2"}));
    const imported = (await screen.findByText("Compra CSV importada")).closest('[data-review-item="csv:72"]') as HTMLElement;
    const pending = screen.getByText("Compra CSV").closest('[data-review-item="csv:71"]') as HTMLElement;
    reviewAction("Seleccionar");
    expect(screen.getAllByRole("checkbox", {name: /^Seleccionar/})).toHaveLength(1);
    expect(within(imported).queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.click(within(pending).getByRole("checkbox", {name: "Seleccionar Compra CSV"}));
    expect(within(await openSelectionActions()).getByRole("button", {name: "Importar filas seleccionadas"})).toBeInTheDocument();
  });

  it("submits the edited category on bulk CSV import", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue(csvRowsWithOptions);
    render(<ReviewView connections={[]} />);

    const draftRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    fireEvent.click(within(draftRow).getByRole("button", {name: "Elegir categoría"}));
    const draftBox = within(draftRow).getByRole("combobox", {name: "Categoría"});
    fireEvent.change(draftBox, {target: {value: "Ocio"}});
    fireEvent.click(await within(draftRow).findByRole("option", {name: "Ocio"}));
    reviewAction("Seleccionar");
    fireEvent.click(within(draftRow).getByRole("checkbox", {name: /^Seleccionar/}));
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Importar filas seleccionadas"}));
    await waitFor(() => expect(apiMock.importBulk).toHaveBeenCalledWith(61, {action: "confirm", rows: [71], categories: {71: "3"}}));
    await waitFor(() => expect(screen.getByRole("button", {name: "Más opciones de revisión"})).toHaveAttribute("aria-expanded", "false"));
    expect(screen.queryByRole("dialog", {name: "Acciones de selección"})).not.toBeInTheDocument();
  });

  it("keeps CSV bulk drafts after partial errors", async () => {
    const refreshedPayload = {...twoPendingRows, batch: {...twoPendingRows.batch, pending_count: 1}, count: 1, results: [secondRow]};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [twoPendingRows.batch]});
    apiMock.importRows.mockResolvedValueOnce(twoPendingRows).mockResolvedValue(refreshedPayload);
    apiMock.importBulk.mockResolvedValueOnce({ok: true, message: "1 fila requiere revisión individual.", removed: [71], failed: [72]});
    render(<ReviewView connections={[]} />);

    const firstCard = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    const secondCard = (await screen.findByText("Segunda compra CSV")).closest('[data-review-item="csv:72"]') as HTMLElement;
    chooseOcio(secondCard);
    reviewAction("Seleccionar");
    fireEvent.click(within(firstCard).getByRole("checkbox", {name: /^Seleccionar/}));
    fireEvent.click(within(secondCard).getByRole("checkbox", {name: /^Seleccionar/}));
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Importar filas seleccionadas"}));
    await waitFor(() => expect(firstCard).toHaveAttribute("data-review-exiting", "true"));
    expect(secondCard).not.toHaveAttribute("data-review-exiting");
    finishExit(firstCard);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Se ha procesado 1 fila. Queda 1 fila por revisar."));
    expect(screen.getAllByText("Se ha procesado 1 fila. Queda 1 fila por revisar.")).toHaveLength(1);
    await waitFor(() => expect(secondCard.contains(document.activeElement)).toBe(true));
    expect(apiMock.importRows).toHaveBeenCalledTimes(2);
    expect(secondCard).toHaveTextContent("Ocio");
    expect(secondCard.closest(".review-page")).toHaveAttribute("data-unsaved-draft");
  });

  it("recovers selection after a failed CSV bulk refresh", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockRejectedValueOnce(new Error("CSV no disponible"));
    apiMock.importBulk.mockResolvedValue({ok: true, message: "Fila importada", removed: [71], failed: []});
    render(<ReviewView connections={[]} />);

    const bulkErrRow = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    reviewAction("Seleccionar");
    fireEvent.click(within(bulkErrRow).getByRole("checkbox", {name: /^Seleccionar/}));
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Omitir filas seleccionadas"}));
    const feedback = await screen.findByRole("alert");
    expect(feedback).toHaveTextContent("La acción CSV masiva se completó. No se pudo actualizar la lista. Recárgala para ver los cambios. CSV no disponible");
    expect(screen.getAllByText("La acción CSV masiva se completó. No se pudo actualizar la lista. Recárgala para ver los cambios. CSV no disponible")).toHaveLength(1);
    expect(screen.getByRole("button", {name: "Más opciones de revisión"})).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Cancelar selección"})).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", {name: "Acciones de selección"})).not.toBeInTheDocument();
  });

  it("moves focus to the next CSV row after import", async () => {
    const firstConfirmPayload = {...csvRows, count: 2, results: [csvRows.results[0], secondRow]};
    const refreshedConfirmPayload = {...csvRows, results: [secondRow]};
    apiMock.imports.mockResolvedValue({...csvImports, batches: [{...csvImports.batches[0], pending_count: 2, row_count: 2}]});
    apiMock.importRows.mockResolvedValueOnce(firstConfirmPayload).mockResolvedValue(refreshedConfirmPayload);
    apiMock.importRowAction.mockResolvedValue({ok: true, message: "Fila importada", removed: [71]});
    render(<ReviewView connections={[]} />);

    const confirmFirst = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    const confirmSecond = screen.getByText("Segunda compra CSV").closest('[data-review-item="csv:72"]') as HTMLElement;
    fireEvent.click(within(confirmFirst).getByRole("button", {name: "Importar"}));
    await waitFor(() => expect(confirmFirst).toHaveAttribute("data-review-exiting", "true"));
    finishExit(confirmFirst);
    await waitFor(() => expect(confirmFirst).not.toBeInTheDocument());
    await waitFor(() => expect(confirmSecond.contains(document.activeElement)).toBe(true));
  });

  it("exits selection mode and returns focus", async () => {
    const preparedRow = {...bankPayload.rows[0], possible_transfer: false, category};
    const attentionRow = {...bankPayload.rows[0], id: 42, description: "Compra duplicada", possible_transfer: false, possible_duplicate: true, category};
    apiMock.bankReview.mockResolvedValue({...bankPayload, rows: [preparedRow, attentionRow]});
    render(<ReviewView connections={[]} />);

    expect(await screen.findByText("Compra bancaria")).toBeInTheDocument();
    expect(screen.getByText("Compra duplicada")).toBeInTheDocument();

    reviewAction("Seleccionar");
    const preparedCard = screen.getByText("Compra bancaria").closest('[data-review-item="bank:41"]') as HTMLElement;
    const attentionCard = screen.getByText("Compra duplicada").closest('[data-review-item="bank:42"]') as HTMLElement;
    expect(within(preparedCard).getByRole("checkbox", {name: "Seleccionar Compra bancaria"})).toBeInTheDocument();
    expect(within(attentionCard).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(within(preparedCard).queryByRole("button", {name: "Importar movimiento"})).not.toBeInTheDocument();
    expect(within(attentionCard).queryByRole("button", {name: "Importar movimiento igualmente"})).not.toBeInTheDocument();
    fireEvent.click(within(preparedCard).getByRole("checkbox", {name: "Seleccionar Compra bancaria"}));
    const selectionActions = await openSelectionActions();
    expect(within(selectionActions).getByText("Banco · 1")).toBeInTheDocument();
    expect(within(selectionActions).getByRole("button", {name: "Importar movimientos seleccionados"})).toBeInTheDocument();
    expect(document.querySelector(".bank-review-panel .bulk-toolbar")).toBeNull();
    closeSheet();
    fireEvent.click(screen.getByRole("button", {name: "Cancelar selección"}));
    const menu = screen.getByRole("button", {name: "Más opciones de revisión"});
    expect(menu).toHaveFocus();
    expect(menu).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog", {name: "Acciones de selección"})).not.toBeInTheDocument();
  });

  it("returns from the selection actions with Escape and keeps matching bank and CSV ids separate", async () => {
    apiMock.bankReview.mockResolvedValue(preparedPayload);
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValue({...csvRows, results: [{...csvRows.results[0], id: 41}]});
    render(<ReviewView connections={[]} />);

    await screen.findByText("Compra CSV");
    reviewAction("Seleccionar");
    fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Compra bancaria"}));
    const csv = screen.getByRole("checkbox", {name: "Seleccionar Compra CSV"});
    expect(csv).not.toBeChecked();
    fireEvent.click(csv);
    const menu = await openSelectionActions();
    const skip = within(menu).getByRole("button", {name: "Omitir filas seleccionadas"});
    skip.focus();
    fireEvent(menu, new Event("cancel", {cancelable: true}));
    expect(menu).not.toBeVisible();
    expect(screen.getByRole("button", {name: "Acciones"})).toHaveFocus();
    fireEvent.click(within(await openSelectionActions()).getByRole("button", {name: "Omitir filas seleccionadas"}));
    await waitFor(() => expect(apiMock.importBulk).toHaveBeenCalledWith(61, {action: "skip", rows: [41]}));
    expect(apiMock.bankReviewBulk).not.toHaveBeenCalled();
  });

  it("drops a departing card on exit instead of resuming its animation and moving focus on return", async () => {
    apiMock.bankReview.mockResolvedValueOnce(preparedPayload).mockResolvedValue({...preparedPayload, rows: []});
    apiMock.bankReviewAction.mockResolvedValue({ok: true, message: "Pago incorporado", removed: [41]});
    const page = (active: boolean) => <>
      <button>Destino</button>
      <div inert={!active}><ReviewView connections={[]} isActive={active} /></div>
    </>;
    const {rerender} = render(page(true));
    const card = (await screen.findByText("Compra bancaria")).closest("article")!;
    await act(async () => {fireEvent.click(within(card).getByRole("button", {name: "Importar movimiento"}));});
    expect(card).toHaveAttribute("data-review-exiting", "true");
    const destination = screen.getByRole("button", {name: "Destino"});
    destination.focus();
    rerender(page(false));
    expect(card).not.toBeInTheDocument();
    await act(async () => rerender(page(true)));
    expect(destination).toHaveFocus();
  });

  it("focuses the remaining bank row when two exits finish in the same frame", async () => {
    const rows = [41, 42, 43].map((id) => ({...preparedPayload.rows[0], id, description: "Pago " + id}));
    apiMock.bankReview.mockResolvedValueOnce({...preparedPayload, rows}).mockResolvedValue({...preparedPayload, rows: [rows[1]]});
    apiMock.bankReviewBulk.mockResolvedValue({ok: true, message: "Dos incorporados", removed: [41, 43], failed: [42]});
    render(<ReviewView connections={[]} />);
    const first = (await screen.findByText("Pago 41")).closest("article")!;
    const last = screen.getByText("Pago 43").closest("article")!;
    const middle = screen.getByText("Pago 42").closest("article")!;
    await confirmSafe("bank");
    await waitFor(() => expect(last).toHaveAttribute("data-review-exiting", "true"));
    act(() => {
      finishExit(last);
      finishExit(first);
    });
    await waitFor(() => expect(middle.contains(document.activeElement)).toBe(true));
  });

  it("does not steal focus from another card while an earlier decision finishes", async () => {
    const rows = [41, 42, 43].map((id) => ({...preparedPayload.rows[0], id, description: "Cargo " + id}));
    apiMock.bankReview.mockResolvedValueOnce({...preparedPayload, rows})
      .mockResolvedValue({...preparedPayload, rows: rows.slice(1)});
    apiMock.bankReviewAction.mockResolvedValue({ok: true, message: "Cargo confirmado", removed: [41]});
    render(<ReviewView connections={[]} />);
    const first = (await screen.findByText("Cargo 41")).closest("article")!;
    fireEvent.click(within(first).getByRole("button", {name: "Importar movimiento"}));
    await waitFor(() => expect(first).toHaveAttribute("data-review-exiting", "true"));
    const last = screen.getByText("Cargo 43").closest("article")!;
    const categoryButton = within(last).getByRole("button", {name: "Categoría: Comida"});
    categoryButton.focus();
    finishExit(first);
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(categoryButton).toHaveFocus();
  });

  it("preserves the CSV viewport when two independent requests remove the last rows together", async () => {
    const rows = {...csvRows, results: [csvRows.results[0], secondRow]};
    const completions: Array<() => void> = [];
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(rows).mockResolvedValue({...rows, results: []});
    apiMock.importRowAction.mockImplementation((id: number) => new Promise((resolve) => {
      completions.push(() => resolve({ok: true, removed: [id], message: "Fila incorporada"}));
    }));
    render(<ReviewView connections={[]} />);

    const first = (await screen.findByText("Compra CSV")).closest("article")!;
    const second = screen.getByText("Segunda compra CSV").closest("article")!;
    const detail = first.closest<HTMLElement>(".review-workspace")!;
    vi.spyOn(detail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 400, 480));
    for (const card of [first, second]) fireEvent.click(within(card).getByRole("button", {name: "Importar"}));
    expect(completions).toHaveLength(2);
    await act(async () => {completions.forEach((complete) => complete());});
    expect(first).toHaveAttribute("data-review-exiting", "true");
    expect(second).toHaveAttribute("data-review-exiting", "true");
    act(() => {
      finishExit(second);
      finishExit(first);
    });
    expect(screen.getByText("Todo revisado.")).toBeInTheDocument();
    expect(detail.style.minHeight).toBe("480px");
  });

  it("bounds empty CSV compensation when extra height cannot enlarge the document", async () => {
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(csvRows).mockResolvedValue({...csvRows, results: []});
    apiMock.importRowAction.mockResolvedValue({ok: true, removed: [71]});
    render(<ReviewView connections={[]} />);

    const card = (await screen.findByText("Compra CSV")).closest("article")!;
    const detail = card.closest<HTMLElement>(".review-workspace")!;
    const bounds = vi.spyOn(detail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 400, 480));
    const height = vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(1000);
    await act(async () => {fireEvent.click(within(card).getByRole("button", {name: "Importar"}));});
    expect(card).toHaveAttribute("data-review-exiting", "true");
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
    try {
      height.mockReturnValue(960);
      bounds.mockReturnValue(new DOMRect(0, 120, 400, 480));
      finishExit(card);
      for (let frame = 0; frame < 4; frame++) act(() => {vi.advanceTimersByTime(60);});
      expect(detail.style.minHeight).toBe("520px");
      expect(window.scrollTo).toHaveBeenLastCalledWith({top: 20, behavior: "instant"});
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a skipped CSV row only once when Todas refreshes before its exit ends", async () => {
    const row = {...csvRows.results[0], description: "Fila en transición"};
    const all = {...csvRows, results: [row]};
    const skipped = {...row, status: "skipped", status_display: "Omitida"};
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce(all).mockResolvedValueOnce(all)
      .mockResolvedValue({...all, results: [skipped]});
    apiMock.importRowAction.mockResolvedValue({ok: true, removed: [row.id], message: "Omisión confirmada"});
    render(<ReviewView connections={[]} />);

    reviewAction("Lotes CSV");
    fireEvent.click(await screen.findByRole("button", {name: /Todas/}));
    await waitFor(() => expect(screen.queryByText("Cargando página 1…")).not.toBeInTheDocument());
    const card = screen.getByText(row.description).closest("article")!;
    fireEvent.click(within(card).getByRole("button", {name: /^Más detalles/}));
    fireEvent.click(within(card).getByRole("button", {name: "Omitir"}));
    await screen.findByText("Omisión confirmada");
    expect(screen.getAllByText(row.description)).toHaveLength(1);
    expect(card).toHaveAttribute("data-review-exiting", "true");
    finishExit(card);
    expect(await screen.findByText(/Sin categoría · Omitida/)).toBeInTheDocument();
    expect(screen.getAllByText(row.description)).toHaveLength(1);
  });

  it("keeps a later exiting bank row ahead of the following card when an earlier exit finishes", async () => {
    const rows = [41, 42, 43, 44].map((id) => ({...preparedPayload.rows[0], id, description: "Compra " + id}));
    apiMock.bankReview.mockResolvedValueOnce({...preparedPayload, rows})
      .mockResolvedValue({...preparedPayload, rows: [rows[1], rows[3]]});
    apiMock.bankReviewBulk.mockResolvedValue({ok: true, message: "Quedan dos", removed: [41, 43], failed: [42, 44]});
    render(<ReviewView connections={[]} />);
    const first = (await screen.findByText("Compra 41")).closest("article")!;
    const later = screen.getByText("Compra 43").closest("article")!;
    const last = screen.getByText("Compra 44").closest("article")!;
    await confirmSafe("bank");
    await waitFor(() => expect(first).toHaveAttribute("data-review-exiting", "true"));
    expect(later.nextElementSibling).toBe(last);
    finishExit(first);
    expect(later.nextElementSibling).toBe(last);
  });

  it("keeps skipped rows in order and blocks a second submit while a CSV card exits", async () => {
    const skipped = {...secondRow, id: 73, description: "Ya omitida", status: "skipped", status_display: "Omitida"};
    apiMock.imports.mockResolvedValue(csvImports);
    apiMock.importRows.mockResolvedValueOnce({...csvRows, results: [skipped, csvRows.results[0], secondRow]})
      .mockResolvedValue({...csvRows, results: [skipped, secondRow]});
    apiMock.importRowAction.mockResolvedValue({ok: true, removed: [71], message: "Incorporada"});
    render(<ReviewView connections={[]} privateAmounts />);

    const first = (await screen.findByText("Compra CSV")).closest("article")!;
    const next = screen.getByText("Segunda compra CSV").closest("article")!;
    const button = within(first).getByRole("button", {name: "Importar"});
    fireEvent.click(button);
    await screen.findByText("Incorporada");
    expect(first).toHaveAttribute("data-review-exiting", "true");
    expect(first.previousElementSibling).toHaveTextContent("Ya omitida");
    expect(first.previousElementSibling).toHaveTextContent("••••••");
    expect(first.nextElementSibling).toBe(next);
    fireEvent.click(button);
    expect(apiMock.importRowAction).toHaveBeenCalledTimes(1);
    finishExit(first);
    await waitFor(() => expect(next.contains(document.activeElement)).toBe(true));
  });

  it("uses one selection toolbar for bank and CSV rows", async () => {
    apiMock.bankReview.mockResolvedValue({...bankPayload, rows: [{...bankPayload.rows[0], possible_transfer: false}]});
    apiMock.imports.mockResolvedValue(csvImports);
    render(<ReviewView connections={[]} />);
    const bankCard = (await screen.findByText("Compra bancaria")).closest('[data-review-item="bank:41"]') as HTMLElement;

    const csvCard = (await screen.findByText("Compra CSV")).closest('[data-review-item="csv:71"]') as HTMLElement;
    reviewAction("Seleccionar");
    fireEvent.click(within(bankCard).getByRole("checkbox", {name: "Seleccionar Compra bancaria"}));
    const announced = document.querySelectorAll(".app-selection-header [aria-live]");
    expect(announced).toHaveLength(1);
    expect(announced[0]).toHaveTextContent("1 elegido Banco");
    fireEvent.click(within(csvCard).getByRole("checkbox", {name: "Seleccionar Compra CSV"}));
    const mixedActions = await openSelectionActions();
    expect(announced[0]).toHaveTextContent("2 elegidos Banco 1 · CSV 1");
    expect(within(mixedActions).getByText("movimientos.csv")).toBeVisible();
    expect(within(mixedActions).getByRole("button", {name: "Importar movimientos seleccionados"})).toBeInTheDocument();
    expect(within(mixedActions).getByRole("button", {name: "Omitir movimientos seleccionados"})).toBeInTheDocument();
    expect(within(mixedActions).getByRole("button", {name: "Importar filas seleccionadas"})).toBeInTheDocument();
    expect(within(mixedActions).getByRole("button", {name: "Omitir filas seleccionadas"})).toBeInTheDocument();
    expect(document.querySelector(".bank-review-panel .bulk-toolbar")).toBeNull();
    expect(document.querySelector(".csv-selection-toolbar")).toBeNull();
    closeSheet();
    fireEvent.click(screen.getByRole("button", {name: "Cancelar selección"}));
    const selectionTrigger = screen.getByRole("button", {name: "Más opciones de revisión"});
    expect(selectionTrigger).toHaveFocus();
    expect(screen.queryByRole("dialog", {name: "Acciones de selección"})).not.toBeInTheDocument();
    expect(within(bankCard).queryByRole("checkbox", {name: "Seleccionar Compra bancaria"})).not.toBeInTheDocument();
    expect(within(csvCard).queryByRole("checkbox", {name: "Seleccionar Compra CSV"})).not.toBeInTheDocument();
  });

  it("places safe bulk confirmation before the queue when ready items exist", async () => {
    apiMock.bankReview.mockResolvedValue({...bankPayload, rows: [{...bankPayload.rows[0], possible_transfer: false}]});
    apiMock.imports.mockResolvedValue(csvImports);
    render(<ReviewView connections={[]} />);
    await screen.findByText("Compra bancaria");
    await screen.findByText("Compra CSV");
    const bar = await screen.findByRole("region", {name: "Confirmación rápida"});
    expect(bar).toHaveTextContent("2 movimientos listos");
    const workspace = document.getElementById("review-workspace")!;
    expect(bar.compareDocumentPosition(workspace) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar).toHaveTextContent("1 del banco y 1 del CSV");
    const trigger = within(bar).getByRole("button", {name: "Ver por origen"});
    fireEvent.click(trigger);
    const dialog = within(await screen.findByRole("dialog", {name: "Confirmar movimientos sin avisos"}));
    expect(dialog.getByRole("button", {name: "Importar 1 del banco"})).toBeEnabled();
    expect(dialog.getByRole("button", {name: "Importar 1 del CSV"})).toBeEnabled();
    expect(dialog.getByText("movimientos.csv")).toBeVisible();
    expect(apiMock.previewSafeBatch).not.toHaveBeenCalled();
    closeSheet();
    expect(trigger).toHaveFocus();
    expect(apiMock.confirmImportBatch).not.toHaveBeenCalled();
    expect(apiMock.bankReviewBulk).not.toHaveBeenCalled();
  });
});
