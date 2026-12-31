import {todayInputValue} from "../../format";
import {validateStatisticsRange} from "../../shared/api/statisticsRange";
import {transactionFilterParams as filterParams} from "../../shared/lib/transactionIntent";
import type {Category} from "../../shared/model/categories";
import type {Transaction} from "../../shared/model/transactions";
import type {TransactionEditorErrors, TransactionEditorInput} from "../../ui/finance/TransactionEditor";
import type {LedgerFilterKey} from "../../ui/finance/LedgerFilterStrip";
import type {TransactionInput} from "./types";
import {t} from "../../shared/i18n/catalog";

export type StatisticsAttributionMode = "" | "purchase" | "report" | "income";
export type TransactionFilterKey = LedgerFilterKey | "exactDescription" | "refundDate" | "hasAttachment";

export type TransactionUrlFilters = Record<typeof filterParams[number][0], string> & {
  query: string;
  exactDescription?: string;
  matchSubscription?: boolean;
  hasAttachment?: string;
  analytics: string;
  statisticsAttribution: StatisticsAttributionMode;
  page: number;
};

export const categoryFamilyTokens = (value: string) => value ? value.split(",") : [];

export const emptyTransactionFilters: TransactionUrlFilters = {
  query: "", exactDescription: "", month: "", dateFrom: "", dateTo: "", kind: "", account: "",
  category: "", categoryFamily: "", source: "", analytics: "all", statisticsAttribution: "", page: 1,
};

export const emptyTransaction = (account = "", date = todayInputValue()): TransactionInput => ({
  kind: "expense",
  amount: "",
  account,
  date,
  description: "",
  category: "",
  refund_for: "",
  notes: "",
  tag_names: "",
});

export function readTransactionFiltersFromUrl(params = new URLSearchParams(location.search)): TransactionUrlFilters {
  const filters = {...emptyTransactionFilters};
  for (const [field, param] of filterParams) filters[field] = params.get(param) || "";
  const validFamily = categoryFamilyTokens(filters.categoryFamily).every((token) => token === "uncategorized" || /^[1-9]\d*$/.test(token));
  if (!validFamily) filters.categoryFamily = "";
  if (params.get("has_attachment") === "1") filters.hasAttachment = "1";
  const attribution = params.get("statistics_attribution");
  if (attribution === "purchase" || attribution === "report" || attribution === "income") filters.statisticsAttribution = attribution;
  const exact = params.get("exact_description") || (attribution === "purchase" ? params.get("description") : "");
  filters.exactDescription = exact || "";
  if (exact && params.get("match_subscription") === "1") filters.matchSubscription = true;
  filters.query = params.get("q") || (!exact ? params.get("description") : "") || "";
  const analytics = params.get("analytics");
  if (analytics === "included" || analytics === "excluded") filters.analytics = analytics;
  const page = Number(params.get("page"));
  if (Number.isSafeInteger(page) && page > 0) filters.page = page;
  return filters;
}

export function buildTransactionParams(filters: TransactionUrlFilters, {compact = false, forRoute = false} = {}) {
  const params = new URLSearchParams();
  const add = (name: string, value?: string) => {
    if (value) params.set(name, value);
  };
  add("q", filters.query.trim());
  add("has_attachment", filters.hasAttachment);
  add(forRoute ? "exact_description" : "description", filters.exactDescription?.trim());
  if (filters.matchSubscription && filters.exactDescription?.trim()) add("match_subscription", "1");
  for (const [field, param] of filterParams) add(param, filters[field]);
  if (!compact || filters.analytics !== "all") add("analytics", filters.analytics);
  add("statistics_attribution", filters.statisticsAttribution);
  if (!compact || filters.page !== 1) add("page", String(filters.page));
  return params;
}

export function availableAttribution(filters: TransactionUrlFilters, categories: readonly Category[]): StatisticsAttributionMode {
  const {query, exactDescription, month, dateFrom, dateTo, kind, account, category, categoryFamily, source, analytics} = filters;
  if (query.trim() || filters.hasAttachment || month || account || source || validateStatisticsRange({from: dateFrom, to: dateTo})) return "";

  const concept = exactDescription?.trim();
  if (kind === "income" && !category && !concept && analytics !== "excluded" && /^(?:[1-9]\d*|uncategorized)$/.test(categoryFamily)) return "income";
  if (kind) return "";
  const selectorCount = [category, categoryFamily, concept].filter(Boolean).length;
  if (selectorCount === 0) return analytics === "excluded" ? "" : "report";
  if (selectorCount !== 1) return "";
  if (concept || categoryFamily === "uncategorized") return "purchase";

  const selected = categories.find(({id}) => String(id) === (categoryFamily || category));
  return selected?.kind === "expense" && (!categoryFamily || selected.parent_id == null) ? "purchase" : "";
}

export function transactionToInput(movement: Transaction): TransactionInput {
  return {
    kind: movement.kind === "income" ? "income" : "expense",
    amount: movement.amount.toFixed(2),
    account: String(movement.account.id),
    date: movement.date,
    description: movement.description,
    category: movement.category ? String(movement.category.id) : "",
    expected_allocation_revision: movement.allocation_revision ?? 0,
    ...(movement.allocations?.length ? {
      allocations: movement.allocations.map((item) => ({category_id: item.category?.id ?? null, amount: item.amount.toFixed(2)})),
    } : {}),
    refund_for: movement.refund_for_id ? String(movement.refund_for_id) : "",
    notes: movement.notes || "",
    tag_names: movement.tags.join(", "),
  };
}

export function repeatedExpense(movement: Transaction, accounts: {id: number; active: boolean}[]): TransactionInput {
  const {account, amount, description, category, allocations, tag_names} = transactionToInput(movement);
  return {
    ...emptyTransaction(accounts.some(a => a.id === movement.account.id && a.active) ? account : ""),
    amount, description, category, allocations, tag_names,
  };
}

export function transactionFormData(input: Partial<TransactionInput> & {attachment?: File | null}) {
  const formData = new FormData();
  for (const [key, value] of Object.entries(input)) {
    if (value === null || value === undefined) continue;
    if (value instanceof File) formData.set(key, value);
    else formData.set(key, Array.isArray(value) ? JSON.stringify(value) : String(value));
  }
  return formData;
}

export function validateTransactionDraft(input: TransactionEditorInput): TransactionEditorErrors {
  const errors: TransactionEditorErrors = {};
  const amount = Number(input.amount);
  if (!input.amount.trim() || !Number.isFinite(amount) || amount <= 0) errors.amount = [t("tx.valid.amountPositive")];
  if (input.kind === "transfer") {
    if (!input.source_account) errors.source_account = [t("tx.valid.originRequired")];
    if (!input.target_account) errors.target_account = [t("tx.valid.destRequired")];
    if (input.source_account && input.source_account === input.target_account) errors.target_account = [t("tx.valid.distinctAccounts")];
  } else if (!input.account) {
    errors.account = [t("tx.valid.accountRequired")];
  }
  if (!input.date) errors.date = [t("tx.valid.dateRequired")];
  if (!input.description.trim()) errors.description = [t("tx.valid.descRequired")];
  if (input.tag_names.split(",").some((tag) => [...tag.trim()].length > 40)) {
    errors.tag_names = [t("tx.valid.tagMax")];
  }
  return errors;
}
