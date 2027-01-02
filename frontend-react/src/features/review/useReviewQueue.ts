import {useMemo, useState} from "react";
import type {BankReviewBulkInput, PreparedReview, ReviewAdapterSource} from "./adapters/reviewAdapterTypes";
import {prepareReviewEditorOptions} from "./adapters/reviewEditorAdapter";
import type {ReviewData} from "./useReviewData";
import {useReviewExitQueue, type ReviewEntry} from "./useReviewExitQueue";

export type ReviewOptions = {
  review: ReviewData;
  selectionMode: boolean;
  onBatchComplete: (source: ReviewAdapterSource, allProcessed: boolean) => void;
  privateAmounts: boolean;
};

function reviewBatchSelectable(row: PreparedReview) {
  return row.capabilities.select && row.decision === "pending" && row.preparation === "prepared";
}

export function useReviewQueue(source: ReviewAdapterSource, entries: ReviewEntry[], options: ReviewOptions, beforeExit?: () => void) {
  const {review, selectionMode, onBatchComplete} = options;
  const csv = source === "csv";
  const page = csv ? review.query : null;
  const exit = useReviewExitQueue(source, entries, page, review.isActive, beforeExit);
  const actions = csv ? review.csvActions : review.bankActions;
  const categoriesOutdated = csv ? review.csvCategoriesOutdated : review.bankCategoriesOutdated;
  const loading = categoriesOutdated || (csv && review.csvRowsPending);
  const comparisonsStale = csv ? review.csvComparisonsStale : review.bankComparisonsStale;
  const batchBusy = actions.has("batch");
  const batchDisabled = loading || actions.size > 0;
  const categories = csv ? review.rows?.categories : review.bank?.categories;
  const refunds = csv ? undefined : review.bank?.refund_candidates;
  const editor = useMemo(() => prepareReviewEditorOptions(categories ?? [], refunds ?? []), [categories, refunds]);
  const [selection, setSelection] = useState<{page: typeof page; ids: Set<number>} | null>(null);
  const selectable = useMemo(() => new Map(categoriesOutdated ? [] :
    exit.rows.filter(reviewBatchSelectable).map((row) => [row.sourceId, row.draft.category])), [categoriesOutdated, exit.rows]);
  const selected = new Set<number>();
  if (selectionMode && selection?.page === page) {
    for (const id of selection.ids) if (selectable.has(id)) selected.add(id);
  }
  if (selection && selected.size !== selection.ids.size) {
    setSelection(selected.size ? {page, ids: selected} : null);
  }

  const select = (id: number, checked: boolean) => {
    setSelection((current) => {
      const ids = new Set(current?.page === page ? current.ids : []);
      if (checked) ids.add(id);
      else ids.delete(id);
      return ids.size ? {page, ids} : null;
    });
  };

  const finish = exit.beginExit;

  async function submit(action: BankReviewBulkInput["action"], ids: Iterable<number>,
    {category, expectedCount}: {category?: string; expectedCount?: number} = {}) {
    const rows = [...ids];
    // A paginated CSV can have eligible rows exclusively on other pages.
    if (batchDisabled || (!rows.length && !(csv && action === "import_safe" && expectedCount))) return false;
    const complete = (removed: readonly number[], partial = false) => {
      if (!partial || removed.length > 0) onBatchComplete(source, !partial);
      finish(rows, removed);
    };
    const input: BankReviewBulkInput = action === "confirm"
      ? {action, rows, categories: Object.fromEntries(rows.map((id) => [id, category ?? selectable.get(id) ?? ""]))}
      : {action, rows};
    if (!csv) return review.submit({source: "bank", bulk: input}, complete);
    if (!page) return false;
    const bulk = input.action === "import_safe" ? {action: input.action, expected_count: expectedCount} : input;
    return review.submit({source: "csv", batchId: page.batchId, bulk}, complete);
  }

  return {
    ...options, ...exit, source, editor, actions, loading, comparisonsStale, categoriesOutdated, batchBusy, batchDisabled,
    selected, selectable, select, finish, submit,
  };
}

export type ReviewQueue = ReturnType<typeof useReviewQueue>;
