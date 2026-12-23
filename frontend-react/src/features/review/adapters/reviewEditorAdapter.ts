import type {Account} from "../../../shared/model/accounts";
import type {Category} from "../../../shared/model/categories";
import type {RefundCandidate} from "../../../shared/model/bootstrap";
import type {Transaction} from "../../../shared/model/transactions";
import {prepareEditorAccounts, prepareEditorCategories, prepareRefundCandidates} from "../../../shared/model/transactionEditorOptions";
import type {
  TransactionEditorAccount,
  TransactionEditorCategory,
  TransactionEditorInput,
  TransactionEditorRefundCandidate,
} from "../../../ui/finance/TransactionEditor";
import type {BankReviewRow} from "../types";
import type {ImportBatch, ImportRow} from "../../../shared/model/imports";
import type {ReviewDraft} from "./reviewAdapterTypes";
import {reviewDraftFromEditorInput} from "./reviewDraft";

export type ReviewEditorOptions = Readonly<{
  accounts: readonly TransactionEditorAccount[];
  categoriesByKind: Readonly<Record<"income" | "expense", readonly TransactionEditorCategory[]>>;
  refundCandidates: readonly TransactionEditorRefundCandidate[];
}>;

export type ReviewEditorSource =
  | Readonly<{source: "bank"; row: BankReviewRow}>
  | Readonly<{source: "csv"; row: ImportRow; batch: ImportBatch}>;

export function prepareReviewEditorOptions(
  accounts: readonly Account[],
  categories: readonly Category[],
  refundCandidates: readonly (RefundCandidate | Transaction)[],
): ReviewEditorOptions {
  return {
    accounts: prepareEditorAccounts(accounts),
    categoriesByKind: prepareEditorCategories(categories),
    refundCandidates: prepareRefundCandidates(refundCandidates),
  };
}

export function toReviewEditorInput(origin: ReviewEditorSource): TransactionEditorInput {
  const {row} = origin;
  const category = row.category ?? (origin.source === "bank" ? origin.row.suggested_category : null);
  const account = origin.source === "bank" ? origin.row.bank_account.account : origin.batch.account;
  return {
    kind: row.kind,
    amount: Number.isFinite(row.amount) ? String(Math.abs(row.amount)) : "",
    account: String(account.id),
    source_account: "",
    target_account: "",
    date: origin.source === "bank" ? origin.row.booking_date : origin.row.date,
    description: row.description,
    category: String(category?.id ?? ""),
    refund_for: "",
    notes: "",
    tag_names: "",
  };
}

export function initialReviewDraft(origin: ReviewEditorSource): ReviewDraft {
  const input = toReviewEditorInput(origin);
  const refund = origin.source === "bank" && origin.row.reopened_refund;
  return reviewDraftFromEditorInput(input, {
    category: origin.row.reopened_split?.allocations.length ? "" : input.category,
    refund_for: refund && refund.id ? String(refund.id) : "",
  });
}
