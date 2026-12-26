import {describe, expect, it} from "vitest";
import type {Account} from "../shared/model/accounts";
import type {Category, CategoryRuleMatch} from "../shared/model/categories";
import type {ImportBatch, ImportRow} from "../shared/model/imports";
import {changeTransactionEditorKind} from "../shared/model/transactionEditorOptions";
import type {BankReviewRow} from "../features/review/types";
import {buildReviewRuleGroups, pendingRules} from "../features/review/reviewRuleModel";
import {toPreparedBankReview} from "../features/review/adapters/bankReviewAdapter";
import {toPreparedCsvReview} from "../features/review/adapters/csvReviewAdapter";
import {prepareReviewEditorOptions, toReviewEditorInput} from "../features/review/adapters/reviewEditorAdapter";
import {toReviewDisplayStatus, toReviewPreparation} from "../features/review/adapters/reviewAdapterSemantics";
import {reviewDraftFromEditorInput, toBankConfirmMutation, toCsvMutation} from "../features/review/adapters/reviewDraft";
import type {PreparedReview, ReviewDraft} from "../features/review/adapters/reviewAdapterTypes";

const account = (id: number, name = "Cuenta principal"): Account => ({
  id,
  name,
  kind: "bank",
  kind_display: "Banco",
  balance: 100,
  opening_balance: 0,
  color: "#245",
  active: true,
  bank_link: null,
});

const category = (id: number, display_name = "Alimentación", kind: "income" | "expense" = "expense"): Category => ({
  id,
  name: display_name,
  display_name,
  kind,
  color: "#678",
  icon: "",
  active: true,
  parent_id: null,
  exclude_from_analytics: false,
  sort_order: id,
  is_favorite: false,
});

const bankRow = (overrides: Partial<BankReviewRow> = {}): BankReviewRow => ({
  id: 41,
  bank_account: {id: 7, display_name: "Banco", account: account(7)},
  booking_date: "2026-09-08",
  description: "Compra semanal",
  amount: 12.5,
  kind: "expense",
  currency: "EUR",
  category: category(9),
  suggested_category: null,
  prediction: null,
  possible_duplicate: false,
  possible_transfer: false,
  fee_transaction_id: null,
  status: "pending",
  ...overrides,
});

const batch: ImportBatch = {
  id: 3,
  filename: "septiembre.csv",
  account: account(7),
  profile: null,
  status: "pending",
  status_display: "Pendiente",
  created_at: "2026-09-08T10:00:00Z",
  pending_count: 1,
  row_count: 1,
};

const csvRow = (overrides: Partial<ImportRow> = {}): ImportRow => ({
  id: 51,
  batch_id: batch.id,
  row_number: 1,
  date: "2026-09-08",
  description: "Compra semanal",
  amount: 12.5,
  kind: "expense",
  category: category(9),
  possible_duplicate: false,
  status: "pending",
  status_display: "Pendiente",
  transaction_id: null,
  ...overrides,
});

function prepared(value: PreparedReview | null): PreparedReview {
  if (!value) throw new Error("Se esperaba una revisión preparada");
  return value;
}

describe("explicit category suggestions", () => {
  const destination = category(9);
  const rule: CategoryRuleMatch = {id: 5, description: "Compra semanal", kind: "expense", category: destination,
    priority: 2, match_mode: "exact", account_id: 7, amount_min: 12.5, amount_max: 12.5, review_version: "e".repeat(64)};
  const policy = {warnings: [], can_select: true, editable_category: true, requires_category: false,
    can_link_transfer: false, can_choose_refund: false};
  const evidence = {category: null, comparison: null, review: policy, category_rule_matches: [rule],
    category_suggestion: {source: "rule" as const, rule_id: rule.id}};
  const active = {...batch, status: "review"};
  const bank = (patch: Partial<BankReviewRow>, draft?: ReviewDraft) =>
    prepared(toPreparedBankReview(bankRow({...evidence, ...patch}), draft, [destination]));
  const csv = (patch: Partial<ImportRow>, draft?: ReviewDraft) =>
    prepared(toPreparedCsvReview(csvRow({...evidence, ...patch}), active, draft, [destination]));

  it("only exposes the referenced first match and leaves both drafts and historical predictions untouched", () => {
    const category_rule_matches = [rule, {...rule, id: 8, priority: 3, review_version: "f".repeat(64)}];
    for (const adapt of [bank, csv]) {
      const row = adapt({category_rule_matches});
      expect(row.ruleSuggestion).toEqual(rule);
      expect(row.categoryRuleMatches).toEqual(category_rule_matches);
      expect(row.suggestion).toBeUndefined();
      expect(row.draft.category).toBe("");
      expect(row.savedCategory).toBeNull();
      expect(row.draftIsDirty).toBe(false);
      expect(adapt({}, {...row.draft, new_subcategory: "Local"}).ruleSuggestion).toBeUndefined();
      expect(adapt({}, {...row.draft, category: "9"}).ruleSuggestion).toBeUndefined();
    }
  });

  it("keeps repeated proposals out of the import groups and leaves manual choices unchecked", () => {
    for (const adapt of [bank, csv]) {
      const rows = [adapt({}), adapt({id: 62, category_rule_matches: [{...rule, review_version: "a".repeat(64)}]})];
      expect(buildReviewRuleGroups(rows)).toEqual({groups: [], conflicts: []});
      expect(pendingRules(rows)[0].candidates.map(({selected, version}) => [selected, version]))
        .toEqual([[false, rule.review_version], [false, "a".repeat(64)]]);
      const stale = adapt({category_suggestion: {source: "rule", rule_id: 12}});
      expect(pendingRules([stale])[0].candidates[0]).toMatchObject({selected: false, version: rule.review_version});
    }
  });

  it("only offers amounts that can be represented in the ledger", () => {
    const category_rule_matches = [{...rule, amount_min: null, amount_max: null}];
    for (const adapt of [bank, csv]) {
      for (const amount of [0.01, 4.55, 999_999_999_999.99]) expect(adapt({amount, category_rule_matches}).ruleSuggestion).toBeDefined();
      for (const amount of [0, 0.001, 12.501, 1_000_000_000_000]) expect(adapt({amount, category_rule_matches}).ruleSuggestion).toBeUndefined();
    }
  });

  it.each([
    ["no reference", {category_suggestion: undefined}],
    ["explicit abstention", {category_suggestion: null}],
    ["another rule", {category_suggestion: {source: "rule", rule_id: 6}}],
    ["missing match", {category_rule_matches: []}],
    ["non-leading match", {category_rule_matches: [{...rule, id: 8}, rule]}],
    ["conflicting matches", {category_rule_matches: [rule, {...rule, id: 8, category: category(10)}]}],
    ["stale evidence", {comparison: undefined}],
    ["missing policy", {review: undefined}],
    ["read-only policy", {review: {...policy, editable_category: false}}],
    ["individual-only policy", {review: {...policy, can_select: false}}],
    ["possible refund", {review: {...policy, can_choose_refund: true}}],
    ["warning", {review: {...policy, warnings: ["possible-duplicate"]}}],
    ["potential duplicate", {possible_duplicate: true}],
    ["dynamic comparison", {comparison: {source: "ledger", date: "2026-03-15", description: "Compra", signed_amount: -12.5}}],
    ["saved category", {category: category(10)}],
    ["incorporated row", {status: "imported"}],
    ["refund", {reopened_refund: {id: 1, description: "Origen", date: "2026-03-15"}}],
    ["split", {reopened_split: {transaction_id: 1, allocations: [{category: destination, amount: 12.5, position: 0}]}}],
    ["income", {kind: "income"}],
    ["empty concept", {description: "  "}],
    ["invalid amount", {amount: -12.5}],
    ["non-finite amount", {amount: Number.NaN}],
    ["below minimum", {amount: 12.49}],
    ["above maximum", {amount: 12.51}],
  ] satisfies [string, Partial<BankReviewRow & ImportRow>][])("abstains in both queues for %s", (_, patch) => {
    expect(bank(patch).ruleSuggestion).toBeUndefined();
    expect(csv(patch).ruleSuggestion).toBeUndefined();
  });

  it.each([
    {review_version: undefined}, {review_version: ""}, {review_version: "a".repeat(63)},
    {review_version: "0".repeat(65)}, {review_version: "z".repeat(64)}, {review_version: "A".repeat(64)},
    {account_id: 8}, {description: " "}, {kind: "income" as const}, {priority: -1}, {priority: 0.1},
    {category: {...destination, active: false}}, {category: {...destination, merged_into: 8}},
    {category: {...destination, parent_id: 48}}, {category: {...destination, exclude_from_analytics: true}},
    {category: category(9, "Abono", "income")}, {category: category(9, "Renombrada")},
  ])("rejects inconsistent rule evidence %j", (change) => {
    const patch = {category_rule_matches: [{...rule, ...change}]};
    expect(bank(patch).ruleSuggestion).toBeUndefined();
    expect(csv(patch).ruleSuggestion).toBeUndefined();
    expect(csv(patch).categoryRuleMatches).toEqual(patch.category_rule_matches);
  });

  it("supports the server's zero priority on both sources", () => {
    const first = {...rule, priority: 0};
    for (const adapt of [bank, csv]) {
      expect(adapt({category_rule_matches: [first]}).ruleSuggestion).toEqual(first);
    }
  });

  it("checks source-specific links, warnings, dates, accounts and prediction conflicts", () => {
    const inactive = {...account(7), active: false};
    for (const patch of [
      {fee_transaction_id: 1}, {possible_transfer: true}, {possibly_independent: true}, {balance_after_conflicted: true},
      {currency: "USD"}, {booking_date: "2026-02-29"}, {bank_account: {...bankRow().bank_account, account: inactive}},
      {suggested_category: category(12)}, {prediction: {category: category(12), reason: "Otra", status: "suggested", confidence: 1}},
    ]) expect(bank(patch).ruleSuggestion).toBeUndefined();
    for (const patch of [{date: "2026-02-29"}, {transaction_id: 2}, {batch_id: 88}]) {
      expect(csv(patch).ruleSuggestion).toBeUndefined();
    }
    for (const source of [{...active, status: "completed"}, {...active, account: inactive}]) {
      expect(toPreparedCsvReview(csvRow(evidence), source, undefined, [destination])?.ruleSuggestion).toBeUndefined();
    }
  });
});

describe("adapters de Revisión", () => {
  it("presenta la posible independencia como aviso y conserva la confirmación individual", () => {
    const value = prepared(toPreparedBankReview(bankRow({possibly_independent: true})));
    expect(value.preparation).toBe("needs_attention");
    expect(value.attentionIssues).toEqual([{
      code: "possibly-independent",
      message: "Hay cargos iguales con saldos posteriores distintos. Podrían ser operaciones independientes.",
    }]);
    expect(value.actions.force).toMatchObject({kind: "force", source: "bank", sourceId: 41});
  });

  it("preserves source-specific decisions when a split supersedes an edited duplicate", () => {
    const reopened_split = {transaction_id: 8, allocations: [{category: category(9), amount: 12.5, position: 0}]};
    const duplicate = {reopened_split, possible_duplicate: true};
    const edit = {...prepared(toPreparedBankReview(bankRow())).draft, category: "37", new_category: "Viaje"};
    const bank = prepared(toPreparedBankReview(bankRow(duplicate), edit));
    const csv = prepared(toPreparedCsvReview(csvRow(duplicate), batch, edit));

    for (const row of [bank, csv]) {
      expect(row.draftIsDirty).toBe(false);
      expect(row.capabilities.editableFields).toEqual([]);
      expect(row.actions.confirm).toBeUndefined();
      expect(Object.keys(row.actions).sort()).toEqual(["force", "skip"]);
    }
    expect(bank.actions.transfer).toBeUndefined();
    expect(csv.actions.category).toBeUndefined();
    expect(csv.actions.force?.input).toEqual({category: "", new_category: "", new_subcategory: ""});
    expect(bank.actions.force?.input).toEqual({category: "", refund_for: "", remember_category: false});
  });

  it("separates all blocking bank issues from warnings and never forces an invalid movement", () => {
    const row = bankRow({amount: 0, booking_date: "", description: "  ", possible_duplicate: true, balance_after_conflicted: true});
    const result = prepared(toPreparedBankReview(row));
    expect(result.blockingIssues.map(({code}) => code)).toEqual([
      "amount-invalid", "date-missing", "description-missing",
    ]);
    expect(result.attentionIssues.map(({code}) => code)).toEqual([
      "possible-duplicate", "balance-after-conflicted",
    ]);
    expect(result.item.status).toBe("blocked");
    expect(result.actions.confirm).toBeUndefined();
    expect(result.actions.force).toBeUndefined();
    expect(result.item.issues).toEqual(result.blockingIssues);
    expect(Object.keys(result.actions).sort()).toEqual(["skip", "transfer"]);
  });

  it("prepares Bank review items across pending, blocked/attention, reopened split, status whitelist, and draft recalculation", () => {
    const base = prepared(toPreparedBankReview(bankRow()));
    expect(base).toMatchObject({
      source: "bank",
      sourceId: 41,
      history: "new",
      preparation: "prepared",
      decision: "pending",
      item: {
        status: "new",
        id: "bank:41",
        signedAmount: -12.5,
        account: {name: "Cuenta principal", color: "#245"},
        category: {name: "Alimentación", color: "#678"},
        sourceLabel: "Banco",
      },
      blockingIssues: [],
      attentionIssues: [],
      capabilities: {editableFields: ["category"], canPersistStandaloneEdit: false, select: true, canChooseRefund: false, canRememberCategory: true},
    });
    expect(base.item).not.toHaveProperty("bank_account");
    expect(base.item).not.toHaveProperty("prediction");
    expect(base.item).not.toHaveProperty("possible_duplicate");
    expect(base.actions.confirm).toEqual({kind: "confirm", source: "bank", sourceId: 41, input: {category: 9, refund_for: "", remember_category: false}});
    expect(base.actions.skip).toEqual({kind: "skip", source: "bank", sourceId: 41});
    expect(base.actions.transfer).toEqual({kind: "transfer", source: "bank", sourceId: 41, input: {}});
    expect(Object.keys(base.actions).sort()).toEqual(["confirm", "skip", "transfer"]);

    const blockedWithAttention = prepared(toPreparedBankReview(bankRow({category: null, possible_duplicate: true, possible_transfer: true})));
    expect(blockedWithAttention.item.kind).toBe("expense");
    expect(blockedWithAttention.preparation).toBe("blocked");
    expect(blockedWithAttention.actions.confirm).toBeUndefined();
    expect(blockedWithAttention.blockingIssues.map(({code}) => code)).toEqual(["category-missing"]);
    expect(blockedWithAttention.attentionIssues.map(({code}) => code)).toEqual(["possible-duplicate", "possible-transfer"]);
    expect(blockedWithAttention.item.issues.map(({code}) => code)).toEqual(["category-missing"]);
    expect(blockedWithAttention.actions.force).toBeUndefined();
    expect(Object.keys(blockedWithAttention.actions).sort()).toEqual(["skip", "transfer"]);

    const duplicate = prepared(toPreparedBankReview(bankRow({possible_duplicate: true})));
    const possibleTransfer = prepared(toPreparedBankReview(bankRow({possible_transfer: true})));
    expect(duplicate).toMatchObject({preparation: "needs_attention", item: {status: "needs_attention"}, blockingIssues: []});
    expect(duplicate.attentionIssues.map(({code}) => code)).toEqual(["possible-duplicate"]);
    expect(duplicate.item.issues).toEqual([]);
    expect(possibleTransfer).toMatchObject({preparation: "needs_attention", item: {status: "needs_attention"}, blockingIssues: []});
    expect(possibleTransfer.attentionIssues.map(({code}) => code)).toEqual(["possible-transfer"]);
    expect(duplicate.actions.confirm).toBeUndefined();
    expect(duplicate.actions.force).toEqual({kind: "force", source: "bank", sourceId: 41, input: {category: 9, refund_for: "", remember_category: false}});
    expect(Object.keys(duplicate.actions).sort()).toEqual(["force", "skip", "transfer"]);

    const persistedOverSuggested = prepared(toPreparedBankReview(bankRow({category: category(9, "Alimentación"), suggested_category: category(10, "Restaurantes")})));
    expect(persistedOverSuggested.item.category).toMatchObject({name: "Alimentación"});
    expect(persistedOverSuggested.draft.category).toBe("9");
    expect(persistedOverSuggested.actions.confirm?.input.category).toBe(9);

    const preselectedSuggestion = prepared(toPreparedBankReview(bankRow({category: null, suggested_category: category(10, "Restaurantes")})));
    expect(preselectedSuggestion.item.category).toMatchObject({name: "Restaurantes"});
    expect(preselectedSuggestion.draft.category).toBe("10");
    expect(preselectedSuggestion.actions.confirm?.input.category).toBe(10);
    expect(preselectedSuggestion.preparation).toBe("prepared");

    const refundIncome = category(12, "Reembolso", "income");
    const refundBonus = category(13, "Compensación", "income");
    const reopened = prepared(toPreparedBankReview(bankRow({
      kind: "income",
      amount: 130,
      category: null,
      suggested_category: refundIncome,
      prediction: {category: refundIncome, confidence: 0.9, reason: "Ingreso habitual", status: "suggested"},
      reopened_refund: {id: 77, date: "2026-07-08", description: "Compra original"},
      reopened_split: {
        transaction_id: 88,
        allocations: [
          {category: refundIncome, amount: 65, position: 0},
          {category: refundBonus, amount: 65, position: 1},
        ],
      },
    })));
    expect(reopened).toMatchObject({
      history: "reopened",
      preparation: "prepared",
      item: {category: null},
      draft: {category: ""},
      preservedAllocationLabels: ["Reembolso", "Compensación"],
      preservedRefundDescription: "Compra original · 08/07/2026",
      capabilities: {canEditDraft: false, editableFields: [], select: false, canChooseRefund: false},
    });
    expect(reopened.blockingIssues).toEqual([]);
    expect(reopened.suggestion).toBeUndefined();
    expect(reopened.actions.transfer).toBeUndefined();
    expect(reopened.actions.confirm).toMatchObject({source: "bank", input: {category: "", refund_for: 77}});
    expect(Object.keys(reopened.actions).sort()).toEqual(["confirm", "skip"]);

    const predicted = prepared(toPreparedBankReview(bankRow({
      suggested_category: category(10, "Restaurantes"),
      prediction: {category: category(10, "Restaurantes"), confidence: 0.92, reason: "Compra habitual", model_name: "qwen3:1.7b", status: "suggested"},
    })));
    expect(predicted.suggestion).toEqual({category: {name: "Restaurantes", color: "#678"}, confidence: 0.92, reason: "Compra habitual", modelName: "qwen3:1.7b", status: "suggested"});
    expect(predicted.item).not.toHaveProperty("prediction");

    const income = prepared(toPreparedBankReview(bankRow({kind: "income", amount: -30})));
    expect(income.item.signedAmount).toBe(30);
    expect(income.draft.amount).toBe("30");
    expect(income.capabilities.canChooseRefund).toBe(true);
    expect(income.capabilities.canRememberCategory).toBe(true);
    expect(income.actions.confirm).toMatchObject({input: {refund_for: ""}});

    expect(toPreparedBankReview(bankRow({status: "unknown"}))).toBeNull();
    expect(toPreparedBankReview(bankRow({status: "skipped"}))).toBeNull();
    const imported = prepared(toPreparedBankReview(bankRow({status: "imported"})));
    expect(imported.decision).toBe("incorporated");
    expect(imported.actions).toStrictEqual({});
    expect(imported.capabilities.editableFields).toEqual([]);

    const nextCategory = category(11, "Restaurantes", "income");
    const draftInput = toReviewEditorInput({source: "bank", row: bankRow({kind: "income", category: category(9, "Nómina", "income")})});
    const draft = reviewDraftFromEditorInput(draftInput, {category: "11", refund_for: "77", remember_category: true});
    const recalculated = prepared(toPreparedBankReview({...bankRow({kind: "income", category: category(9, "Nómina", "income")}), possible_transfer: false}, draft, [nextCategory]));
    expect(recalculated.draft).toEqual(draft);
    expect(recalculated.item.category).toMatchObject({name: "Restaurantes"});
    expect(recalculated.actions.confirm?.input).toEqual({category: 11, refund_for: 77, remember_category: true});

    const original = bankRow({category: category(9, "Comida")});
    const origInput = toReviewEditorInput({source: "bank", row: original});
    const changedDraft = reviewDraftFromEditorInput(origInput, {category: "11"});
    const categories = [category(9, "Comida"), category(11, "Ocio")];
    const changed = prepared(toPreparedBankReview(original, changedDraft, categories));
    expect(changed.changes).toEqual([{field: "category", previous: {name: "Comida", color: "#678"}, current: {name: "Ocio", color: "#678"}}]);
    expect(changed.item.changes).toEqual(changed.changes);
    expect(prepared(toPreparedBankReview(original, reviewDraftFromEditorInput(origInput, {category: "9"}), categories)).changes).toEqual([]);
  });

  it("prepares CSV review items across pending, reopened split, duplicate attention, imported/skipped, and draft mutations", () => {
    const value = prepared(toPreparedCsvReview(csvRow(), batch));
    const withoutCategory = prepared(toPreparedCsvReview(csvRow({category: null}), batch));
    expect(value).toMatchObject({source: "csv", sourceId: 51, history: "new", preparation: "prepared", decision: "pending"});
    expect(value.item).toMatchObject({id: "csv:51", signedAmount: -12.5, account: {name: "Cuenta principal"}, category: {name: "Alimentación"}});
    expect(withoutCategory).toMatchObject({preparation: "prepared", blockingIssues: [], actions: {confirm: {input: {category: "", new_category: "", new_subcategory: ""}}}});
    expect(Object.keys(value.actions).sort()).toEqual(["category", "confirm", "skip"]);

    const reopened = prepared(toPreparedCsvReview(csvRow({
      category_rule_matches: [{id: 8, description: "Compra semanal", kind: "expense", category: category(10, "Ocio"), priority: 1, match_mode: "exact", account_id: null, amount_min: null, amount_max: null}],
      reopened_split: {
        transaction_id: 80,
        allocations: [
          {category: category(9, "Alimentación"), amount: 7, position: 0},
          {category: category(10, "Ocio"), amount: 5.5, position: 1},
        ],
      },
      reopened_refund: {id: 79, date: "2026-09-01", description: "Compra original CSV"},
    }), batch));
    expect(reopened).toMatchObject({history: "reopened", preparation: "prepared", categoryRuleMatches: [], preservedAllocationLabels: ["Alimentación", "Ocio"], preservedRefundDescription: "Compra original CSV · 01/09/2026"});
    expect(reopened.item.category).toBeNull();
    expect(reopened.capabilities).toMatchObject({canEditDraft: false, editableFields: [], canPersistStandaloneEdit: false});
    expect(reopened.actions.confirm?.input).toEqual({category: "", new_category: "", new_subcategory: ""});
    expect(reopened.actions.category).toBeUndefined();
    expect(Object.keys(reopened.actions).sort()).toEqual(["confirm", "skip"]);

    const duplicate = prepared(toPreparedCsvReview(csvRow({possible_duplicate: true}), batch));
    expect(duplicate).toMatchObject({preparation: "needs_attention", item: {status: "needs_attention"}, blockingIssues: [], attentionIssues: [{code: "possible-duplicate"}]});
    expect(duplicate.actions.confirm).toBeUndefined();
    expect(duplicate.actions.force).toMatchObject({kind: "force", input: {category: "9", new_category: "", new_subcategory: ""}});
    expect(duplicate.actions.category).toMatchObject({kind: "category"});
    expect(duplicate.item.issues).toEqual([]);
    expect(duplicate.actions.skip).toEqual({kind: "skip", source: "csv", sourceId: 51});
    expect(Object.keys(duplicate.actions).sort()).toEqual(["category", "force", "skip"]);

    const imported = prepared(toPreparedCsvReview(csvRow({status: "imported", status_display: "Importada", transaction_id: 80}), batch));
    expect(imported).toMatchObject({history: "unchanged", preparation: "prepared", decision: "incorporated", item: {status: "ready"}});
    expect(imported.actions).toStrictEqual({});
    expect(toPreparedCsvReview(csvRow({status: "skipped", status_display: "Omitida"}), batch)).toBeNull();

    const input = toReviewEditorInput({source: "csv", row: csvRow({category: null}), batch});
    const draft = reviewDraftFromEditorInput(input, {category: "12", new_category: "Compras personales", new_subcategory: "Libros"});
    const categories = [category(12, "Compras personales")];
    const normal = prepared(toPreparedCsvReview(csvRow({possible_duplicate: false, category: null}), batch, draft, categories));
    const dupDraft = prepared(toPreparedCsvReview(csvRow({possible_duplicate: true, category: null}), batch, draft, categories));
    expect(normal.actions.confirm?.input).toEqual(toCsvMutation(draft));
    expect(normal.actions.category?.input).toEqual(toCsvMutation(draft));
    expect(normal.actions.force).toBeUndefined();
    expect(dupDraft.actions.confirm).toBeUndefined();
    expect(dupDraft.actions.force?.input).toEqual({category: "12", new_category: "Compras personales", new_subcategory: "Libros"});
    expect(dupDraft.actions.category?.input).toEqual(toCsvMutation(draft));
    expect(dupDraft.capabilities).toMatchObject({canEditDraft: true, canPersistStandaloneEdit: true});
    expect(dupDraft.capabilities.editableFields).toEqual(["category"]);
  });

  it("enforces review preparation/display semantics, editor options, kind change policy, and Bank-CSV equivalence", () => {
    expect(toReviewPreparation([], [])).toBe("prepared");
    expect(toReviewPreparation([], [{code: "possible-duplicate", message: ""}])).toBe("needs_attention");
    expect(toReviewPreparation([{code: "category-missing", message: ""}], [{code: "possible-duplicate", message: ""}])).toBe("blocked");

    expect(toReviewDisplayStatus("new", "prepared")).toBe("new");
    expect(toReviewDisplayStatus("changed", "prepared")).toBe("changed");
    expect(toReviewDisplayStatus("reopened", "prepared")).toBe("changed");
    expect(toReviewDisplayStatus("unchanged", "prepared")).toBe("ready");
    expect(toReviewDisplayStatus("new", "needs_attention")).toBe("needs_attention");
    expect(toReviewDisplayStatus("changed", "blocked")).toBe("blocked");

    const editorInput = toReviewEditorInput({source: "bank", row: bankRow({kind: "income", amount: 30, category: null, suggested_category: category(10, "Nómina", "income")})});
    const options = prepareReviewEditorOptions([category(9), category(10, "Nómina", "income")], [{id: 12, kind: "expense", amount: 24, date: "2026-09-01", description: "Compra"}]);
    expect(editorInput).toMatchObject({kind: "income", amount: "30", account: "7", category: "10", date: "2026-09-08"});
    expect(prepared(toPreparedBankReview(bankRow())).item.account).toEqual({name: "Cuenta principal", color: "#245"});
    expect(options.categoriesByKind.income).toEqual([{id: 10, display_name: "Nómina", kind: "income", color: "#678"}]);
    expect(options.refundCandidates).toEqual([{id: 12, kind: "expense", amount: 24, date: "2026-09-01", description: "Compra"}]);

    const expense = toReviewEditorInput({source: "bank", row: bankRow({amount: -12.5})});
    const income = toReviewEditorInput({source: "csv", row: csvRow({kind: "income", amount: 30}), batch});
    const editorTransfer = changeTransactionEditorKind({...expense, category: "9", refund_for: "12", source_account: "7", target_account: "8"}, "transfer");
    const backToExpense = changeTransactionEditorKind(editorTransfer, "expense");
    expect(expense.amount).toBe("12.5");
    expect(income).toMatchObject({kind: "income", amount: "30"});
    expect(editorTransfer).toMatchObject({kind: "transfer", category: "", refund_for: "", source_account: "7", account: "7"});
    expect(backToExpense).toMatchObject({kind: "expense", category: "", refund_for: "", account: "7"});

    const draftInput = reviewDraftFromEditorInput(toReviewEditorInput({source: "bank", row: bankRow()}), {category: "9", refund_for: "12"});
    const draftTransfer = changeTransactionEditorKind(draftInput, "transfer");
    const draftExpense = changeTransactionEditorKind(draftTransfer, "expense");
    expect(draftTransfer).toMatchObject({kind: "transfer", category: "", refund_for: "", target_account: ""});
    expect(draftExpense).toMatchObject({kind: "expense", category: "", refund_for: ""});
    expect(toBankConfirmMutation(draftInput)).toEqual({category: 9, refund_for: 12, remember_category: false});

    const bank = prepared(toPreparedBankReview(bankRow()));
    const csv = prepared(toPreparedCsvReview(csvRow(), batch));
    expect({description: bank.item.description, date: bank.item.date, signedAmount: bank.item.signedAmount, kind: bank.item.kind, category: bank.item.category})
      .toEqual({description: csv.item.description, date: csv.item.date, signedAmount: csv.item.signedAmount, kind: csv.item.kind, category: csv.item.category});
  });
});
