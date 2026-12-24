import {useState} from "react";
import {isOfflineCopy} from "../../shared/api/client";
import {t} from "../../shared/i18n/catalog";
import {useRowActions} from "../../shared/hooks/useAsyncAction";
import type {ImportRowsPayload} from "../../shared/model/imports";
import type {ReviewDraft, ReviewSubmission} from "./adapters/reviewAdapterTypes";
import {reviewDraftEquals, type ReviewDraftPatch} from "./adapters/reviewDraft";
import {initialReviewDraft, type ReviewEditorSource} from "./adapters/reviewEditorAdapter";
import type {BankReviewPayload, ReviewActionFeedback} from "./types";

type Edit = {
  batchId: number | null;
  draft: ReviewDraft;
  baseline: ReviewDraft;
  awaitingRefresh?: boolean;
};
type Edits = Record<number, Edit>;

const unsaved = (edit: Edit) => !reviewDraftEquals(edit.draft, edit.baseline);

export function hasUnsavedEdits(edits: Edits) {
  return Object.values(edits).some(unsaved);
}

// Safe imports use the persisted values. Explicit bulk confirmation can only send categories.
export function bulkConflict(request: Extract<ReviewSubmission, {bulk: unknown}>, edits: Edits) {
  const {bulk} = request;
  if (bulk.action === "skip") return;
  if (!("rows" in bulk)) {
    if (request.source === "csv" && Object.values(edits).some((edit) => edit.batchId === request.batchId && unsaved(edit))) {
      return t("review.bulk.csvDirty");
    }
    return;
  }
  for (const id of bulk.rows) {
    const edit = edits[id];
    if (!edit || !unsaved(edit)) continue;
    if (bulk.action === "import_safe") {
      return t("review.bulk.bankDirty");
    }
    if (!reviewDraftEquals({...edit.baseline, category: edit.draft.category}, edit.draft)) {
      return t("review.bulk.individual");
    }
  }
}

// Row ids and the batch lock are local to each source.
export function useReviewRows() {
  const [edits, setEdits] = useState<Edits>({});
  const [confirmed, setConfirmed] = useState<ReadonlyMap<number, "pending" | "linked">>(new Map());
  const [actions, run, pending] = useRowActions<number | "batch">("batch");
  const [stale, setStale] = useState(false);
  const [categoriesOutdated, setCategoriesOutdated] = useState(false);
  const [feedback, setFeedback] = useState<ReviewActionFeedback | null>(null);

  function edit(origin: ReviewEditorSource, patch: ReviewDraftPatch) {
    const {row} = origin;
    if (pending("batch") || row.status !== "pending" || row.reopened_split?.allocations.length) return;
    const initial = initialReviewDraft(origin);
    const batchId = origin.source === "csv" ? origin.batch.id : null;
    const saving = batchId !== null && pending(row.id);
    setEdits((current) => {
      const entry = current[row.id];
      const draft = {...(entry?.draft ?? initial), ...patch};
      const next = {...current};
      // A successful POST is authoritative even when the subsequent GET fails.
      if (entry?.awaitingRefresh) next[row.id] = {...entry, draft};
      else if (saving || !reviewDraftEquals(initial, draft)) next[row.id] = {batchId, draft, baseline: initial};
      else delete next[row.id];
      return next;
    });
  }

  function failedSave(id: number) {
    setEdits((current) => {
      const entry = current[id];
      if (!entry || entry.awaitingRefresh || unsaved(entry)) return current;
      const next = {...current};
      delete next[id];
      return next;
    });
  }

  function reconcile(payload: BankReviewPayload | ImportRowsPayload, afterWrite = false) {
    const rows = "batch" in payload ? payload.results : payload.rows;
    // A force action also bypasses duplicate checks for other warnings, such
    // as a transfer. Every pending row needs a live comparison or explicit null.
    const cached = isOfflineCopy(payload);
    setCategoriesOutdated(cached);
    setStale(cached || rows.some((row) => row.status === "pending" && row.comparison === undefined));
    // A follow-up read can still contain the old pending row. An explicit
    // refresh or a new visit is authoritative again (including reopened rows).
    setConfirmed((previous) => {
      if (!previous.size) return previous;
      const next = new Map<number, "pending" | "linked">();
      if (afterWrite) {
        for (const row of rows) {
          const state = previous.get(row.id);
          if (state && row.status === "pending") next.set(row.id, state);
        }
        if ("unlinked_transfers" in payload) {
          for (const row of payload.unlinked_transfers ?? []) {
            if (previous.get(row.id) === "linked") next.set(row.id, "linked");
          }
        }
      }
      return next;
    });
    // A sync may still see the old category while a save is in flight.
    const writing = new Set("batch" in payload ? payload.results.filter(({id}) => pending(id)).map(({id}) => id) : []);
    setEdits((current) => {
      if (!Object.keys(current).length) return current;
      const next: Edits = "batch" in payload ? {...current} : {};
      function update(origin: ReviewEditorSource) {
        const {row} = origin;
        const entry = current[row.id];
        if (!entry || (writing.has(row.id) && !entry.awaitingRefresh)) return;
        const baseline = initialReviewDraft(origin);
        if (row.status !== "pending" || row.reopened_split?.allocations.length
          || (entry.awaitingRefresh && !unsaved(entry)) || reviewDraftEquals(baseline, entry.draft)) {
          delete next[row.id];
        } else {
          next[row.id] = {batchId: entry.batchId, draft: entry.draft, baseline};
        }
      }
      if ("batch" in payload) payload.results.forEach((row) => update({source: "csv", row, batch: payload.batch}));
      else payload.rows.forEach((row) => update({source: "bank", row}));
      return next;
    });
  }

  function commit(request: ReviewSubmission, removed: readonly number[]) {
    if (removed.length) {
      const linked = "kind" in request && request.kind === "transfer";
      setConfirmed((previous) => {
        const next = new Map(previous);
        for (const id of removed) next.set(id, linked ? "linked" : "pending");
        return next;
      });
    }
    setEdits((current) => {
      const next = {...current};
      for (const id of removed) delete next[id];
      if ("kind" in request && request.kind === "category") {
        const edit = next[request.sourceId];
        if (edit) {
          const baseline = {...edit.baseline, ...request.input, category: String(request.input.category)};
          next[request.sourceId] = {...edit, baseline, awaitingRefresh: true};
        }
      }
      return next;
    });
  }

  const dropBatch = (id: number) => setEdits((current) =>
    Object.fromEntries(Object.entries(current).filter(([, entry]) => entry.batchId !== id)));
  return {edits, confirmed, stale, setStale, categoriesOutdated, setCategoriesOutdated, actions, feedback, setFeedback, edit, reconcile, commit, failedSave, dropBatch, run, pending};
}
