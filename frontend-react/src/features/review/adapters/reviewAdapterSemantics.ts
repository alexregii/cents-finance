import {formatDate} from "../../../format";
import {t} from "../../../shared/i18n/catalog";
import type {Account} from "../../../shared/model/accounts";
import type {Category} from "../../../shared/model/categories";
import type {LedgerEntity} from "../../../ui/finance/LedgerItem";
import type {ReviewDisplayStatus, ReviewHistory, ReviewIssue, ReviewItem, ReviewPreparation} from "../../../ui/finance/ReviewItem";
import {suggestedRule} from "../reviewRuleModel";
import type {PreparedReview, ReviewAdapterSource, ReviewDraft} from "./reviewAdapterTypes";
import {reviewDraftEquals, toBankConfirmMutation, toCsvMutation} from "./reviewDraft";
import type {ReviewEditorSource} from "./reviewEditorAdapter";

export function toReviewDisplayStatus(history: ReviewHistory, preparation: ReviewPreparation): ReviewDisplayStatus {
  if (preparation !== "prepared") return preparation;
  if (history === "new") return "new";
  return history === "unchanged" ? "ready" : "changed";
}

export function toReviewPreparation(blocking: readonly ReviewIssue[], attention: readonly ReviewIssue[]): ReviewPreparation {
  if (blocking.length) return "blocked";
  return attention.length ? "needs_attention" : "prepared";
}

export function accountEntity(account: Account | undefined): LedgerEntity | null {
  return account ? {name: account.name, color: account.color} : null;
}

export function categoryEntity(category: Category | null | undefined): LedgerEntity | null {
  return category ? {name: category.display_name, color: category.color} : null;
}

export function draftCategory(id: string, categories: readonly Category[], ...fallbacks: (Category | null)[]) {
  const matches = (category: Category | null) => category && String(category.id) === id;
  return categoryEntity(categories.find(matches) ?? fallbacks.find(matches));
}

function actionsFor(source: ReviewAdapterSource, sourceId: number, draft: ReviewDraft,
  preparation: ReviewPreparation, editable: boolean, transfer: boolean): PreparedReview["actions"] {
  const action = source === "bank"
    ? {source, sourceId, input: toBankConfirmMutation(draft)}
    : {source, sourceId, input: toCsvMutation(draft)};
  return {
    skip: {kind: "skip", source, sourceId},
    ...(preparation === "prepared" && {confirm: {kind: "confirm", ...action}}),
    ...(preparation === "needs_attention" && {force: {kind: "force", ...action}}),
    ...(editable && action.source === "csv" && {category: {kind: "category", ...action}}),
    ...(transfer && source === "bank" && {transfer: {kind: "transfer", source, sourceId, input: {}}}),
  };
}

type ReviewDetails = Pick<ReviewItem, "account" | "category" | "transferFrom" | "transferTo">
  & {categories: readonly Category[]}
  & Pick<PreparedReview, "attentionIssues" | "suggestion">
  & Partial<Pick<PreparedReview, "changes" | "blockingIssues">>;

export function prepareReview(origin: ReviewEditorSource, initial: ReviewDraft, draft: ReviewDraft,
  {categories, attentionIssues, blockingIssues = [], changes = [], suggestion, ...fields}: ReviewDetails): PreparedReview {
  const {source, row} = origin;
  const split = row.reopened_split?.allocations;
  const preservesSplit = Boolean(split?.length);
  const pending = row.status === "pending";
  const editable = pending && !preservesSplit && (row.review?.editable_category ?? true);
  const transfer = editable && (row.review?.can_link_transfer ?? source === "bank");
  const history = preservesSplit || row.reopened_refund ? "reopened" : pending ? "new" : "unchanged";
  const preparation = toReviewPreparation(blockingIssues, attentionIssues);
  const actions = pending ? actionsFor(source, row.id, draft, preparation, editable, transfer) : {};
  const draftIsDirty = !reviewDraftEquals(initial, draft);
  const refund = row.reopened_refund;
  const amount = Math.abs(Number(draft.amount));
  return {
    source,
    sourceId: row.id,
    ...(row.comparison && {comparison: row.comparison}),
    contextAccountId: origin.source === "bank" ? origin.row.bank_account.account.id : origin.batch.account.id,
    contextBatchId: origin.source === "csv" ? origin.batch.id : null,
    savedCategory: row.category,
    categoryRuleMatches: source === "csv" && preservesSplit ? [] : row.category_rule_matches ?? [],
    // Even an inconsistent reference must not fall back to preselecting a matching rule.
    requiresRuleSelection: Boolean(row.category_suggestion),
    ruleSuggestion: draftIsDirty || draft.category ? undefined : suggestedRule(origin, categories),
    draft,
    draftIsDirty,
    history,
    preparation,
    decision: pending ? "pending" : "incorporated",
    changes,
    blockingIssues,
    attentionIssues,
    ...(suggestion && {suggestion}),
    ...(split && (preservesSplit || source === "bank") && {
      preservedAllocationLabels: split.map((part) => part.category?.display_name || t("tx.uncategorized")),
    }),
    ...(refund && {preservedRefundDescription: `${refund.description} · ${formatDate(refund.date)}`}),
    item: {
      ...fields,
      id: `${source}:${row.id}`,
      description: draft.description,
      date: draft.date,
      signedAmount: draft.kind === "expense" ? -amount : amount,
      kind: draft.kind,
      sourceLabel: origin.source === "bank" ? origin.row.bank_account.display_name : origin.batch.filename,
      isRefund: false,
      attachmentCount: 0,
      status: toReviewDisplayStatus(history, preparation),
      changes,
      issues: blockingIssues,
    },
    actions,
    capabilities: {
      canEditDraft: editable,
      editableFields: editable ? ["category"] : [],
      canPersistStandaloneEdit: Boolean(actions.category),
      select: pending && (row.review?.can_select ?? (source === "csv" || !preservesSplit)),
      canChooseRefund: source === "bank" && editable && (row.review?.can_choose_refund ?? draft.kind === "income"),
      // Corrections to a proposal use the account-scoped rule editor. Keep an existing opt-in visible.
      canRememberCategory: source === "bank" && editable && Boolean(fields.category) &&
        (!row.category_suggestion || draft.remember_category),
    },
  };
}
