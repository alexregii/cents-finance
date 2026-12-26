import {act, fireEvent, render, renderHook, screen, waitFor} from "@testing-library/react";
import {afterEach, expect, it, vi} from "vitest";
import {formatDateTime, maskedEuro, setPrivacyMode} from "../format";
import {PlanningTracking} from "../features/planning/PlanningResults";
import {submitReview} from "../features/review/submitReview";
import {BankReviewPanel, useBankQueue} from "../features/review/BankReviewPanel";
import {reviewApi} from "../features/review/api";
import {ReviewView} from "../features/review/ReviewView";
import type {BankReviewRow} from "../features/review/types";
import {useReviewData} from "../features/review/useReviewData";
import {LoadingChart} from "../features/statistics/charts/ChartLoading";
import {TransactionForm} from "../features/transactions/TransactionForm";
import {buildTransactionParams, emptyTransaction, readTransactionFiltersFromUrl} from "../features/transactions/transactionModel";
import {importsApi} from "../shared/api/imports";
import {useNamedAction} from "../shared/hooks/useAsyncAction";
import {getIntlLocale, setLocale} from "../shared/i18n/locale";
import {rememberRuleForReview, ruleSelectionNotice} from "../shared/lib/reviewRuleHandoff";
import {transactionIntentHref} from "../shared/lib/transactionIntent";
import type {Account} from "../shared/model/accounts";
import type {Category, CategoryRuleMatch} from "../shared/model/categories";
import type {ImportBatch, ImportRow} from "../shared/model/imports";
import type {PlanningPayload} from "../shared/model/planning";
import {prepareEditorAccounts} from "../shared/model/transactionEditorOptions";
import {MoneyAmountPrivacy} from "../ui/finance/MoneyAmount";

const account: Account = {
  id: 1, name: "Savings", kind: "bank", kind_display: "Banco", active: true,
  color: "#456", balance: 100, opening_balance: 0, bank_link: null,
};
const category: Category = {
  id: 2, name: "Comida", display_name: "Comida", kind: "expense", color: "#456", icon: "", active: true,
  parent_id: null, exclude_from_analytics: false, sort_order: 1, is_favorite: false,
};
const clean: BankReviewRow = {id: 1, bank_account: {id: 1, display_name: "Banco", account},
  booking_date: "2026-03-10", description: "Compra", amount: 20, kind: "expense", currency: "EUR", category,
  suggested_category: null, prediction: null, possible_duplicate: false, possible_transfer: false,
  fee_transaction_id: null, status: "pending", comparison: null};
const catalog = {profiles: [], default_profile_id: null, accounts: [account], batches: []};

afterEach(() => {
  vi.restoreAllMocks();
  setPrivacyMode(false);
});

it("keeps the receipt filter on both direct links and prepared movement links", () => {
  const href = transactionIntentHref({has_attachment: 1, account: 1, q: "Compra"});
  const link = transactionIntentHref("/movimientos/?q=Compra&has_attachment=1&account=1&extra=1#rows");
  expect(link).toBe(href + "#rows");
  expect(readTransactionFiltersFromUrl(new URL(link, location.origin).searchParams))
    .toMatchObject({query: "Compra", account: "1", hasAttachment: "1"});
});

it("translates only the inactive account that can be kept", () => {
  const inactive = {...account, active: false};
  expect(prepareEditorAccounts([inactive])).toEqual([]);
  expect(prepareEditorAccounts([inactive], 1)[0].name).toBe("Savings (inactiva · solo conservar)");
  setLocale("en", {persist: false});
  expect(prepareEditorAccounts([inactive], 1)[0]).toMatchObject({name: "Savings (inactive · keep only)", disabled: true});
});

it("keeps rule selection independent from the language of the notice", async () => {
  const rule: CategoryRuleMatch = {id: 7, description: "Compra", category, kind: "expense", priority: 1,
    match_mode: "exact", account_id: null, amount_min: null, amount_max: null, review_version: "a".repeat(64)};
  expect(ruleSelectionNotice(rule)).toBe("review.rulesCheckSelection");
  rememberRuleForReview(rule);
  expect(ruleSelectionNotice(rule)).toBe("");
  vi.spyOn(importsApi, "imports").mockResolvedValue(catalog);
  vi.spyOn(reviewApi, "bankReview").mockResolvedValue({
    rows: [{...clean, category: null, category_rule_matches: [{...rule, priority: 2}]}], categories: [category], refund_candidates: [],
  });
  setLocale("en", {persist: false});
  render(<ReviewView connections={[]} routeKey="http://localhost/?tab=review&focus=review-rules&rule=7" />);
  const checkbox = await screen.findByRole("checkbox", {name: /Compra/});
  expect(checkbox).not.toBeChecked();
  expect(screen.getByText(/^The rule has changed/)).toBeVisible();
  fireEvent.click(checkbox);
  act(() => {setLocale("es", {persist: false});});
  expect(screen.getByText(/^La regla ha cambiado/)).toBeVisible();
  expect(checkbox).toBeChecked();
});

it("keeps seconds and follows the selected locale for timestamps", () => {
  const date = new Date("2026-03-10T18:44:55Z");
  for (const locale of ["es", "en", "es"] as const) {
    setLocale(locale, {persist: false});
    expect(formatDateTime(date)).toBe(new Intl.DateTimeFormat(getIntlLocale(), {dateStyle: "short", timeStyle: "medium"}).format(date));
  }
});

it("masks both recurring amounts with either local or global privacy", () => {
  const rule = {id: 8, name: "Compra", amount: 25, kind: "expense", active: true, lifecycle: "active", account, category, day_of_month: 20};
  const planning = {period: {as_of: "2026-03-12"}, budgets: [], budget_progress: [], rules: [rule],
    occurrences: [{id: 2, rule, due_date: "2026-03-20", amount: 32}]} as unknown as PlanningPayload;
  function Tracking({privacy}: {privacy: boolean}) {
    const actions = useNamedAction("");
    return <MoneyAmountPrivacy.Provider value={privacy}>
      <PlanningTracking planning={planning} selectedMonth="2026-03" load={vi.fn()} loading={false} actions={actions}
        onEdit={vi.fn()} onBudgetCopySaved={vi.fn()} savedResult={null} onEntryComplete={vi.fn()}
        isActive setError={vi.fn()} setStatus={vi.fn()}>{null}</PlanningTracking>
    </MoneyAmountPrivacy.Provider>;
  }
  const {container, rerender} = render(<Tracking privacy={false} />);
  const amounts = () => Array.from(container.querySelectorAll("#planning-occurrences .money, #planning-recurring-rules .money"),
    (node) => node.textContent);
  expect(amounts()).toEqual([expect.stringContaining("-32,00"), expect.stringContaining("-25,00")]);
  rerender(<Tracking privacy />);
  expect(amounts()).toEqual([maskedEuro, maskedEuro]);
  setPrivacyMode(true);
  rerender(<Tracking privacy={false} />);
  expect(amounts()).toEqual([maskedEuro, maskedEuro]);
});

it.each<Partial<BankReviewRow>>([
  {balance_after_conflicted: true},
  {possible_duplicate: true, possible_transfer: true},
  {review: {warnings: ["possibly-independent"], can_select: false, editable_category: true,
    requires_category: true, can_link_transfer: true, can_choose_refund: false}},
])(
  "counts each warned bank row once after confirmation and a failed reload (%j)", async (warnings) => {
    vi.spyOn(importsApi, "imports").mockResolvedValue(catalog);
    vi.spyOn(reviewApi, "bankReview").mockResolvedValueOnce({
      rows: [clean, {...clean, id: 2, ...warnings}], categories: [category], refund_candidates: [],
      summary: {warnings: 1, suggestions: 0, net: -40}, unlinked_transfers: [{...clean, id: 3, status: "skipped"}],
    }).mockRejectedValue(new Error("offline"));
    vi.spyOn(reviewApi, "bankReviewAction").mockResolvedValue({ok: true, message: "", removed: [1]});
    const {result} = renderHook(() => {
      const review = useReviewData([]);
      return useBankQueue({review, selectionMode: false, privateAmounts: false, onBatchComplete: vi.fn()}, []);
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    const {rerender} = render(<BankReviewPanel queue={result.current} connections={[]} />);
    const alerts = () => screen.getByText("Alertas").nextElementSibling?.firstChild?.textContent;
    expect(alerts()).toBe("2");
    await act(async () => {await result.current.review.submit(result.current.rows[0].actions.confirm!, vi.fn());});
    expect(result.current.rows).toHaveLength(1);
    expect(result.current.review.bank?.summary).toBeUndefined();
    rerender(<BankReviewPanel queue={result.current} connections={[]} />);
    expect(alerts()).toBe("2");
  },
);

it.each([2, 1])("prefers pending CSV batches but keeps the active one when deleting batch %i", async (deleted) => {
  const batches: ImportBatch[] = [3, 2, 1].map((id) => ({
    id, filename: id + ".csv", account, profile: null, status: id === 3 ? "imported" : "pending", status_display: "",
    created_at: "2026-03-0" + id, pending_count: (3 - id) * 2, row_count: 4,
  }));
  vi.spyOn(reviewApi, "bankReview").mockResolvedValue({rows: [], categories: [], refund_candidates: []});
  vi.spyOn(importsApi, "imports").mockResolvedValueOnce({...catalog, batches})
    .mockResolvedValue({...catalog, batches: batches.filter(({id}) => id !== deleted)});
  vi.spyOn(importsApi, "deleteImportBatch").mockResolvedValue({ok: true, message: "Eliminado"});
  vi.spyOn(importsApi, "importRows").mockImplementation(async (id, params) => {
    const batch = batches.find((item) => item.id === id)!;
    const count = params.get("status") === "pending" ? batch.pending_count : batch.row_count;
    const results = Array.from({length: count}, (_, index): ImportRow => ({
      id: index + 1, batch_id: id, row_number: index + 1, status: "pending", status_display: "", comparison: null,
      description: "Compra", kind: "expense", amount: 10, category, date: "2026-03-01", possible_duplicate: false, transaction_id: null,
    }));
    return {batch, count, results, categories: [], page: 1, num_pages: 1, has_next: false, has_previous: false};
  });
  const {result} = renderHook(() => useReviewData([]));
  await waitFor(() => expect(result.current.rows?.batch.id).toBe(2));
  await act(async () => {await result.current.deleteCsvBatch(deleted);});
  const expected = deleted === 2 ? 1 : 2;
  expect(result.current.rows?.batch.id).toBe(expected);
  expect(result.current.query).toMatchObject({batchId: expected, filter: "pending"});
  expect(result.current.rows?.results).toHaveLength(expected === 1 ? 4 : 2);
});

it("keeps the requested loading chart height", () => {
  const {container} = render(<LoadingChart height={164} />);
  expect(container.querySelector(".chart-placeholder")).toHaveStyle({height: "164px"});
});

it("opens the split editor with the current category and amount from the transaction sheet", () => {
  render(<TransactionForm title="Movimiento" submitLabel="Guardar" onCancel={vi.fn()} onSubmit={vi.fn()}
    accounts={[account]} categories={[category]} refundCandidates={[]} initial={emptyTransaction("1")} />);
  fireEvent.change(screen.getByRole("combobox", {name: "Categoría"}), {target: {value: "2"}});
  fireEvent.change(screen.getByRole("textbox", {name: /^Importe/}), {target: {value: "24,75"}});
  fireEvent.click(screen.getByRole("button", {name: "Distribuir categorías"}));
  expect(screen.getByLabelText("Categoría de la partida 1")).toHaveValue("2");
  expect(screen.getByLabelText("Categoría de la partida 1")).toHaveFocus();
  expect(screen.getByLabelText("Importe de la partida 1")).toHaveValue("24.75");
});

it.each([500, 501])("submits only the %i selectable bank rows within the server limit", async (count) => {
  const rows = Array.from({length: count}, (_, i) => ({...clean, id: i + 1}));
  const warned = {...clean, id: 600, possible_duplicate: true};
  vi.spyOn(importsApi, "imports").mockResolvedValue(catalog);
  vi.spyOn(reviewApi, "bankReview")
    .mockResolvedValueOnce({rows: [...rows, warned], categories: [category], refund_candidates: []})
    .mockResolvedValue({rows: [warned], categories: [category], refund_candidates: []});
  const send = vi.spyOn(reviewApi, "bankReviewBulk").mockImplementation(async (part) => (
    {ok: true, message: "", removed: [...part.rows], failed: []}
  ));
  const {result} = renderHook(() => {
    const review = useReviewData([]);
    return useBankQueue({review, selectionMode: false, privateAmounts: false, onBatchComplete: vi.fn()}, []);
  });
  await waitFor(() => expect(result.current.selectable.size).toBe(count));
  await act(async () => { expect(await result.current.submit("import_safe", result.current.selectable.keys())).toBe(true); });
  expect(send.mock.calls.map(([part]) => part.rows.length)).toEqual(count === 500 ? [500] : [500, 1]);
  expect(send.mock.calls.flatMap(([part]) => part.rows)).toEqual(rows.map(({id}) => id));
});

it("retains confirmed rows and stops after an interrupted bank batch", async () => {
  const rows = Array.from({length: 1001}, (_, i) => i + 1);
  const categories = Object.fromEntries(rows.map((id) => [id, "2"]));
  const send = vi.spyOn(reviewApi, "bankReviewBulk")
    .mockResolvedValueOnce({ok: true, message: "", removed: rows.slice(0, 499), failed: [500]})
    .mockRejectedValueOnce(new Error("offline"));
  const publish = vi.fn();
  const committed = vi.fn();
  expect(await submitReview({source: "bank", bulk: {action: "confirm", rows, categories}}, publish, committed)).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toEqual({action: "confirm", rows: rows.slice(500, 1000),
    categories: Object.fromEntries(rows.slice(500, 1000).map((id) => [id, "2"]))});
  expect(committed).toHaveBeenCalledExactlyOnceWith(rows.slice(0, 499), true);
  expect(publish).toHaveBeenCalledWith({kind: "error", message: expect.stringMatching(/499.*offline/)});
});

it("matches normalized subscription concepts only for links from Plan", () => {
  const request = (extra: string) => {
    const href = transactionIntentHref("/?tab=transactions&exact_description=video+mensual&account=1" + extra);
    return buildTransactionParams(readTransactionFiltersFromUrl(new URL(href, location.origin).searchParams));
  };
  const report = request("&match_subscription=1");
  expect(report.get("description")).toBe("video mensual");
  expect(report.get("match_subscription")).toBe("1");
  expect(request("").has("match_subscription")).toBe(false);
});
