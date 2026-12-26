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
  const choice = row.category_choice;
  const path = choice && [choice.parent, choice.child].filter(Boolean).join(" / ");
  const category = draftCategory(draft.category, categories, row.category);
  const prepared = prepareReview(origin, initial, draft, {
    categories,
    account: accountEntity(batch.account),
    category: choice && category ? {...category, name: "#" + draft.category + " · " + category.name} : category,
    blockingIssues: path && !category && !draft.new_category.trim()
      ? [{code: "csv-choice", message: t("review.warn.csvChoice", {path})}]
      : [],
    attentionIssues: (row.review ? row.review.warnings.length > 0 : row.possible_duplicate)
      ? [{code: "possible-duplicate", message: t("review.warn.csvDuplicate")}]
      : [],
  });
  if (!choice) return prepared;

  // Show matching paths first, with enough context to tell identical names apart.
  const ids = new Set(choice.ids);
  const available = categories.filter((entry) => entry.kind === row.kind && entry.active);
  const candidates = available.filter((entry) => ids.has(entry.id)).map((entry) => {
    const count = entry.transaction_count;
    const usage = count === undefined ? "" : " · " + t(count === 1 ? "accounts.movementOne" : "accounts.movementMany", {count});
    return {...entry, display_name: "#" + entry.id + " · " + entry.display_name + usage};
  });
  return {
    ...prepared,
    ambiguousCategoryOptions: [...candidates, ...available.filter((entry) => !ids.has(entry.id))],
    capabilities: {...prepared.capabilities, select: false},
  };
}
