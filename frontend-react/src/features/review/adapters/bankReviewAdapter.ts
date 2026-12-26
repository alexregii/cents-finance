import {t} from "../../../shared/i18n/catalog";
import type {Account} from "../../../shared/model/accounts";
import type {Category} from "../../../shared/model/categories";
import type {ReviewChange, ReviewIssue} from "../../../ui/finance/ReviewItem";
import type {BankReviewRow} from "../types";
import {accountEntity, categoryEntity, draftCategory, prepareReview} from "./reviewAdapterSemantics";
import type {PreparedReview, ReviewDraft} from "./reviewAdapterTypes";
import {reviewDraftChanges} from "./reviewDraft";
import {initialReviewDraft} from "./reviewEditorAdapter";

export function reviewAlertSummary(duplicates: number, transfers: number, independent = 0): string {
  const alerts = [
    duplicates === 1 ? t("review.alert.dupOne") : duplicates > 1 ? t("review.alert.dupMany", {count: duplicates}) : "",
    transfers === 1 ? t("review.alert.transferOne") : transfers > 1 ? t("review.alert.transferMany", {count: transfers}) : "",
    independent === 1 ? t("review.alert.indepOne") : independent > 1 ? t("review.alert.indepMany", {count: independent}) : "",
  ].filter(Boolean);
  return alerts.length ? `: ${alerts.join("; ")}` : "";
}

function bankBlockingIssues(draft: ReviewDraft, hasCategory: boolean, requiresCategory: boolean): readonly ReviewIssue[] {
  const issues: ReviewIssue[] = [];
  if (draft.kind !== "transfer" && !draft.account) issues.push({code: "account-missing", message: t("tx.valid.accountRequired")});
  if (draft.kind !== "transfer" && requiresCategory && !hasCategory) issues.push({code: "category-missing", message: t("review.block.catMissing")});
  if (!Number.isFinite(Number(draft.amount)) || Number(draft.amount) <= 0) issues.push({code: "amount-invalid", message: t("tx.valid.amountPositive")});
  if (!draft.date) issues.push({code: "date-missing", message: t("review.block.dateMissing")});
  if (!draft.description.trim()) issues.push({code: "description-missing", message: t("review.block.descMissing")});
  if (draft.kind === "transfer") {
    if (!draft.source_account) issues.push({code: "transfer-source-missing", message: t("tx.valid.originRequired")});
    if (!draft.target_account) issues.push({code: "transfer-target-missing", message: t("tx.valid.destRequired")});
    if (draft.source_account && draft.source_account === draft.target_account) issues.push({code: "transfer-same-account", message: t("tx.valid.distinctAccounts")});
  }
  return issues;
}

const warningKeys = {
  "possible-duplicate": "review.warn.possibleDuplicate",
  "possibly-independent": "review.warn.possiblyIndependent",
  "possible-transfer": "review.warn.possibleTransfer",
  "balance-after-conflicted": "review.warn.balanceAfterConflicted",
} as const;

function bankAttentionIssues(row: BankReviewRow): readonly ReviewIssue[] {
  const codes = row.review?.warnings ?? [
    ...(row.possible_duplicate ? ["possible-duplicate" as const] : []),
    ...(row.possibly_independent ? ["possibly-independent" as const] : []),
    ...(row.possible_transfer ? ["possible-transfer" as const] : []),
    ...(row.balance_after_conflicted ? ["balance-after-conflicted" as const] : []),
  ];
  return codes.map((code) => ({code, message: warningKeys[code] ? t(warningKeys[code]) : t("review.warn.default")}));
}

export function toPreparedBankReview(row: BankReviewRow, edit?: ReviewDraft,
  categories: readonly Category[] = [], accounts: readonly Account[] = []): PreparedReview | null {
  if (row.status !== "pending" && row.status !== "imported") return null;
  const origin = {source: "bank", row} as const;
  const initial = initialReviewDraft(origin);
  const preservesSplit = Boolean(row.reopened_split?.allocations.length);
  const draft = preservesSplit ? initial : edit ?? initial;
  const account = (id: string) => accountEntity(String(row.bank_account.account.id) === id
    ? row.bank_account.account : accounts.find((candidate) => String(candidate.id) === id));
  const category = (id: string) => draftCategory(id, categories, row.category, row.suggested_category);
  const changeValue = (field: ReviewChange["field"], value: ReviewDraft) => {
    if (field === "amount") return Number(value.amount);
    if (field === "category") return category(value.category);
    if (field === "account") return account(value.account);
    if (field === "transfer_source_account") return account(value.source_account);
    if (field === "transfer_target_account") return account(value.target_account);
    return value[field];
  };
  const transfer = draft.kind === "transfer";
  const selected = category(draft.category);
  const prediction = !preservesSplit && row.prediction;
  return prepareReview(origin, initial, draft, {
    categories,
    account: transfer ? null : account(draft.account),
    category: selected,
    transferFrom: transfer ? account(draft.source_account)?.name : undefined,
    transferTo: transfer ? account(draft.target_account)?.name : undefined,
    changes: reviewDraftChanges(initial, draft).map(({field}) => ({
      field, previous: changeValue(field, initial), current: changeValue(field, draft),
    })),
    blockingIssues: bankBlockingIssues(draft, Boolean(selected), row.review?.requires_category ?? !preservesSplit),
    attentionIssues: bankAttentionIssues(row),
    suggestion: prediction ? {
      category: categoryEntity(prediction.category),
      confidence: prediction.confidence,
      reason: prediction.reason,
      modelName: prediction.model_name,
      status: prediction.status,
    } : undefined,
  });
}
