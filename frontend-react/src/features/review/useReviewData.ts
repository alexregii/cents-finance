import {useEffectEvent, useLayoutEffect, useMemo, useRef, useState} from "react";
import {afterPendingInvalidations, dataLifetime, hasPendingInvalidations} from "../../shared/api/client";
import {readLatest, useLatestTask, useRequestScope} from "../../shared/hooks/useLatestRead";
import {t} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import {useCsvPages, type CsvLocation} from "./useCsvPages";
import type {Connection} from "../../shared/model/accounts";
import type {PreparedReview, ReviewSubmission} from "./adapters/reviewAdapterTypes";
import type {ReviewDraftPatch} from "./adapters/reviewDraft";
import {undoCategoryRule} from "../../shared/api/categoryRules";
import {reviewApi, type PendingRuleRow} from "./api";
import {suggestedRule} from "./reviewRuleModel";
import {submitReview} from "./submitReview";
import type {BankReviewPayload, ReviewActionFeedback} from "./types";
import {useReviewBankSync} from "./useReviewBankSync";
import {bulkConflict, useReviewRows} from "./useReviewRows";

export function useReviewData(connections: Connection[], isActive = true, refreshConnections?: () => Promise<void>,
  route?: CsvLocation, ruleEntry?: string) {
  const [error, setError] = useState<string | TypeError>("");
  const [status, setStatus] = useState("");
  const active = useRef(isActive);
  const [bankData, setBank] = useState<BankReviewPayload | null>(null);
  const bankReads = useRequestScope();
  const banking = useReviewRows();
  const csv = useReviewRows();

  const bank = useMemo(() => {
    const {confirmed} = banking;
    if (!bankData || !confirmed.size) return bankData;
    return {
      ...bankData,
      // Server totals describe the unfiltered snapshot, never the optimistic remainder.
      summary: undefined,
      rows: bankData.rows.filter((row) => row.status !== "pending" || !confirmed.has(row.id)),
      unlinked_transfers: bankData.unlinked_transfers?.filter((row) => confirmed.get(row.id) !== "linked"),
    };
  }, [bankData, banking.confirmed]);

  async function loadBank(afterWrite = false) {
    if (!active.current) return;
    const cache = ruleEntry ? "reload" : undefined;
    try {
      await readLatest(bankReads, (signal) => afterPendingInvalidations(() => reviewApi.bankReview({signal, cache})), (payload) => {
        setBank(payload);
        banking.reconcile(payload, afterWrite);
      });
    } catch (reason) {
      banking.setStale(true);
      throw reason;
    }
  }
  // A committed write also affects the overview and account totals, even if
  // the user has left the queue while waiting for the server.
  const [summaryError, setSummaryError] = useState("");
  function refreshSummary() {
    setSummaryError("");
    void refreshConnections?.().catch((reason) => setSummaryError(errorMessage(reason, t("review.summaryRefreshError"))));
  }
  function csvBatchesChanged() {
    // Uploading or deleting a batch can change the bank's duplicate candidates
    // even if the user never opens the CSV page.
    banking.setStale(true);
    csv.setStale(true);
    refreshSummary();
    void loadBank(true).catch((reason) => setError(errorMessage(reason, t("review.bankComparisonsError"))));
  }
  const {refreshCsv, samePage, canEditRows, invalidateRows, refreshAfterWrite, suspend, resume, csvError, ...page} =
    useCsvPages(csv, setStatus, isActive, active, csvBatchesChanged, route, Boolean(ruleEntry));
  const [syncReadError, setSyncReadError] = useState<{id: number; message: string}>();
  async function refreshAll(syncId?: number) {
    if (!active.current) return;
    try {
      await Promise.all([loadBank(), refreshCsv()]);
      setSyncReadError(undefined);
    } catch (reason) {
      if (syncId === undefined) throw reason;
      const detail = reason instanceof Error ? ` ${reason.message}` : "";
      setSyncReadError({id: syncId, message: t("review.syncRequestedRefreshError", {detail})});
    }
  }
  const {loading: polling, read: poll, cancel: cancelPoll} = useLatestTask();
  const pollBank = () => poll(async () => {
    // The final tick can finish syncing. Only a newer read or leaving the view supersedes it.
    const current = bankReads.snapshot();
    await refreshConnections?.();
    if (!current()) return;
    // Either read may fail first and end polling. Each queue stays stale until
    // its own read succeeds, including the final tick when sync becomes idle.
    banking.setStale(true);
    if (page.rows) csv.setStale(true);
    if (syncReadError) await refreshAll();
    else await Promise.all([loadBank(), refreshAfterWrite(false)]);
  });
  const bankSync = useReviewBankSync({connections, isActive, refreshConnections, refreshReview: refreshAll, pollBank});
  const bankSyncErrors = syncReadError
    ? {...bankSync.bankSyncErrors, [syncReadError.id]: bankSync.bankSyncErrors[syncReadError.id] || syncReadError.message}
    : bankSync.bankSyncErrors;
  const syncError = connections.some((connection) => connection.last_error || bankSyncErrors[connection.id] ||
    ["needs_reconnect", "reconnect_required"].includes(connection.status) || ["error", "failed"].includes(connection.sync_status));

  const {loading: refreshing, read: refresh} = useLatestTask();
  const reload = () => {
    setError("");
    if (summaryError) refreshSummary();
    void refresh(async (current) => {
      try {
        await refreshAll();
      } catch (reason) {
        if (current()) setError(reason instanceof TypeError ? reason : errorMessage(reason, t("review.loadError")));
      }
    });
  };

  // A rule or category merge in Settings can change both cached queues while hidden.
  const lifetimeOnLeave = useRef<AbortSignal | null>(null);
  const activate = useEffectEvent(() => {
    if (lifetimeOnLeave.current?.aborted || hasPendingInvalidations()) {
      if (bankData?.rows.length) banking.setCategoriesOutdated(true);
      if (page.rows?.results.length) csv.setCategoriesOutdated(true);
    }
    resume();
    reload();
  });
  const deactivate = useEffectEvent(() => {
    lifetimeOnLeave.current = dataLifetime();
    cancelPoll();
    bankReads.invalidate();
    suspend();
  });
  useLayoutEffect(() => {
    if (!isActive) return;
    active.current = true;
    activate();
    return () => {
      active.current = false;
      deactivate();
    };
  }, [isActive, ruleEntry]);

  function editDraft(prepared: PreparedReview, patch: ReviewDraftPatch) {
    if (prepared.source === "bank") {
      const row = bank?.rows.find(({id}) => id === prepared.sourceId);
      if (row) banking.edit({source: "bank", row}, patch);
    } else if (page.rows && canEditRows()) {
      const row = page.rows.results.find(({id}) => id === prepared.sourceId);
      if (row) csv.edit({source: "csv", row, batch: page.rows.batch}, patch);
    }
  }

  const suggestionsReady = isActive && !error && !csvError && !summaryError && !refreshing && !polling && !page.csvRowsPending &&
    !banking.actions.size && !csv.actions.size && !bankSync.syncingBankIds.size && !connections.some(({sync_status}) => sync_status === "syncing");

  function canSuggest(source: PendingRuleRow["source"], id: number) {
    const state = source === "csv" ? csv : banking;
    if (!suggestionsReady || state.stale || state.categoriesOutdated || state.edits[id] || hasPendingInvalidations()) return false;
    if (source === "bank") return !syncError;
    return !page.catalogStale && page.rows?.batch.id === page.query?.batchId && page.rows?.page === page.query?.page;
  }

  function currentSuggestion({source, id, version}: PendingRuleRow, ruleId: number) {
    if (!canSuggest(source, id)) return false;
    const bankRow = source === "bank" && bank?.rows.find((item) => item.id === id);
    const csvRow = source === "csv" && page.rows?.results.find((item) => item.id === id);
    const rule = bankRow && bank ? suggestedRule({source: "bank", row: bankRow}, bank.categories) :
      csvRow && page.rows ? suggestedRule({source: "csv", row: csvRow, batch: page.rows.batch}, page.rows.categories) : undefined;
    return rule?.id === ruleId && rule.review_version === version;
  }

  // Keep the two queues locked together while a rule is committed. A failed
  // follow-up read must never let a stale category be sent by one-tap confirm.
  function changeRule(ruleId: number, rows: PendingRuleRow[], undoId?: number) {
    const bankChanged = rows.some((row) => row.source === "bank");
    const csvChanged = rows.some((row) => row.source === "csv");
    if (!active.current || !rows.length || (csvChanged && !canEditRows())) return;
    const suggestion = rows.some((row) => row.suggestion);
    if (!undoId && suggestion && (rows.length !== 1 || !currentSuggestion(rows[0], ruleId))) return;
    if (!undoId && rows.some(({source, id}) => {
      const state = source === "csv" ? csv : banking;
      return state.stale || state.categoriesOutdated || state.edits[id];
    })) return;
    return banking.run("batch", () => csv.run("batch", async () => {
      let committed = false;
      try {
        const result = undoId ? await undoCategoryRule(ruleId, undoId) : await reviewApi.applyReviewRule(ruleId, rows);
        committed = true;
        return result;
      } finally {
        // A conflicting or unacknowledged suggestion can invalidate a rule shared by both queues.
        const recheckBoth = suggestion && !committed;
        if (bankChanged || recheckBoth) banking.setCategoriesOutdated(true);
        if (csvChanged || recheckBoth) csv.setCategoriesOutdated(true);
        if (active.current) {
          setError("");
          const reads = Promise.all([
            (bankChanged || recheckBoth) && loadBank(true),
            (csvChanged || recheckBoth) && refreshAfterWrite(false),
          ]).catch(() => setError(t("review.checkCategoriesError")));
          // A receipt can be undone immediately. Stale rows remain locked until
          // their latest read succeeds, including when undo supersedes this read.
          if (!suggestion) await reads;
        }
      }
    }));
  }

  async function submit(request: ReviewSubmission, onRemoved: (ids: readonly number[], partial?: boolean) => void) {
    const isCsv = request.source === "csv";
    const bulk = "bulk" in request;
    const source = isCsv ? csv : banking;
    if (!active.current || source.categoriesOutdated || (isCsv && !canEditRows())) return false;
    if (!bulk) {
      const rows = isCsv ? page.rows?.results : bank?.rows;
      const pending = rows?.find((row) => row.id === request.sourceId && row.status === "pending");
      if (source.stale && (request.kind === "force" || (request.kind === "skip" && pending?.possible_duplicate))) return false;
      if (!pending && !(request.kind === "transfer" && bank?.unlinked_transfers?.some((row) => row.id === request.sourceId))) return false;
    }
    if (bulk) {
      if (isCsv && page.query?.batchId !== request.batchId) return false;
      const conflict = bulkConflict(request, source.edits);
      if (conflict) {
        source.setFeedback({kind: "error", message: conflict});
        return false;
      }
    }
    const success = await source.run(bulk ? "batch" : request.sourceId, () => {
      if (!isCsv) setError("");
      source.setFeedback(null);
      function publish(feedback: ReviewActionFeedback) {
        if (isCsv && !samePage()) {
          if (feedback.kind === "error") setError(feedback.message);
          return;
        }
        if (!isCsv && bulk) (feedback.kind === "error" ? setError : setStatus)(feedback.message);
        else source.setFeedback((previous) => {
          if (previous?.kind !== "error") return feedback;
          if (feedback.kind !== "error" || feedback.message === previous.message) return previous;
          return {kind: "error", message: [previous.message, feedback.message].join(" ")};
        });
      }
      return submitReview(request, publish, async (removed, partial) => {
        source.commit(request, removed);
        if (bulk || request.kind !== "category") {
          // A decision in either source can turn the other source's pending match into a booking.
          banking.setStale(true);
          csv.setStale(true);
          refreshSummary();
        }
        if (!active.current) return;
        if (!isCsv || samePage()) {
          if (bulk && partial) onRemoved(removed, true);
          else onRemoved(removed);
        }
        await Promise.all([loadBank(true), refreshAfterWrite(isCsv)]);
      }, () => {
        if (!invalidateRows() || !active.current) return;
        // Close the obsolete confirmation without marking any rows as committed.
        onRemoved([]);
        reload();
      });
    });
    if (success === false && isCsv && !bulk) csv.failedSave(request.sourceId);
    return success ?? false;
  }

  // The catalog can arrive before the first page. Announce both read failures together.
  const csvReady = Boolean(page.imports && (!page.imports.batches.length || page.rows));
  const bankFailed = !bank && banking.stale;
  const csvFailed = !csvReady && (page.catalogStale || csvError);
  const awaitingRows = (!bank && !bankFailed) || (!csvReady && !csvFailed);
  const failure = awaitingRows ? "" : error || csvError || summaryError;
  const message = typeof failure === "string" ? failure :
    t(bankFailed && csvFailed ? "review.sourcesUnavailable" : bankFailed ? "review.bankUnavailable" :
      csvFailed ? "review.csvUnavailable" : "review.loadError");

  return {
    isActive, error: message, csvReady, status, reload, refreshing, changeRule, canSuggest, syncError,
    csvCategoriesOutdated: Boolean(page.rows?.results.length) && csv.categoriesOutdated, bankCategoriesOutdated: banking.categoriesOutdated,
    csvComparisonsStale: csv.stale, bankComparisonsStale: banking.stale, csvBatchesChanged, ...bankSync, bankSyncErrors, ...page, bank, editDraft, submit,
    clearFeedback(includeErrors: boolean) {
      setStatus("");
      for (const {setFeedback} of [banking, csv]) {
        setFeedback((previous) => !includeErrors && previous?.kind === "error" ? previous : null);
      }
    },
    bankDraftById: banking.edits, bankActions: banking.actions, bankActionFeedback: banking.feedback,
    csvDrafts: csv.edits, csvActions: csv.actions, csvActionFeedback: csv.feedback, csvBulkBusy: csv.actions.has("batch"),
  };
}

export type ReviewData = ReturnType<typeof useReviewData>;
