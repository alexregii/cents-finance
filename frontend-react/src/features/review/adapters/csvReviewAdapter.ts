import {t} from "../../../shared/i18n/catalog";
import type {Category} from "../../../shared/model/categories";
import type {ImportBatch, ImportRow} from "../../../shared/model/imports";
import {accountEntity, draftCategory, prepareReview} from "./reviewAdapterSemantics";
import type {PreparedReview, ReviewDraft} from "./reviewAdapterTypes";
import {initialReviewDraft} from "./reviewEditorAdapter";

export function toPreparedCsvReview(row: ImportRow, batch: ImportBatch, edit?: ReviewDraft,
  categories: readonly Category[] = []): PreparedReview | null {
  if (row.status !== "pending" && row.status !== "imported") return null;
  const origin = {source: "csv", row, batch} as const;
  const initial = initialReviewDraft(origin);
  const draft = row.reopened_split?.allocations.length ? initial : edit ?? initial;
  return prepareReview(origin, initial, draft, {
    categories,
    account: accountEntity(batch.account),
    category: draftCategory(draft.category, categories, row.category),
    attentionIssues: (row.review ? row.review.warnings.length > 0 : row.possible_duplicate)
      ? [{code: "possible-duplicate", message: t("review.warn.csvDuplicate")}]
      : [],
  });
}
