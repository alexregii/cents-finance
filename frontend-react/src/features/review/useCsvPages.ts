import {type RefObject, useEffect, useEffectEvent, useMemo, useRef, useState} from "react";
import {afterPendingInvalidations, ApiError, isOfflineCopy} from "../../shared/api/client";
import {csvParams, importsApi} from "../../shared/api/imports";
import {readLatest, useRequestScope} from "../../shared/hooks/useLatestRead";
import {errorMessage} from "../../shared/lib/errors";
import {reviewBatchId, type ImportPayload, type ImportRowsPayload} from "../../shared/model/imports";
import type {useReviewRows} from "./useReviewRows";
import {t} from "../../shared/i18n/catalog";

type CsvQuery = {batchId: number; page: number; filter: "pending" | "all"};
type CsvPage = {query: CsvQuery; rows: ImportRowsPayload | null};
type View =
  | {status: "ready" | "opening"; page: CsvPage | null}
  | {status: "paging"; page: CsvPage; target: CsvQuery};

const withoutBatch = (payload: ImportPayload, id: number) => ({
  ...payload, batches: payload.batches.filter((batch) => batch.id !== id),
});

const selected = (view: View) => view.status === "paging" ? view.target : view.page?.query ?? null;

export type CsvLocation = {entry: string; batchId: number};

export function useCsvPages(csv: ReturnType<typeof useReviewRows>, setStatus: (message: string) => void,
  isActive: boolean, active: RefObject<boolean>, csvBatchesChanged: () => void, route?: CsvLocation, requireLive = false) {
  const cache = requireLive ? "reload" : undefined;
  const fetchRows = (query: CsvQuery, signal: AbortSignal) =>
    afterPendingInvalidations(() => importsApi.importRows(query.batchId, csvParams(query), {signal, cache}));
  const [replacement, setReplacement] = useState<number>();
  // A page can finish independently of its catalog. It cannot certify that
  // a previously empty catalog or a removed batch is still current.
  const [catalogStale, setCatalogStale] = useState(false);
  // An upload depends on live accounts and profiles, independently of the bank and batch rows.
  const [csvOptionsStatus, setCsvOptionsStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | TypeError>("");
  const [imports, setImports] = useState<ImportPayload | null>(null);
  const importReads = useRequestScope();
  const rowReads = useRequestScope();
  const [view, setView] = useState<View>({status: "ready", page: null});
  const cursor = useRef(view);
  const query = selected(view);
  const rows = useMemo(() => {
    const data = view.page?.rows;
    if (!data || !csv.confirmed.size) return data ?? null;
    return {...data, results: data.results.filter((row) => row.status !== "pending" || !csv.confirmed.has(row.id))};
  }, [view.page, csv.confirmed]);

  // A mutation can finish before the next render or after the user has left and returned.
  // Publish one immutable view to both the in-flight handlers and React.
  function show(next: View) {
    cursor.current = next;
    setView(next);
  }
  const samePage = () => cursor.current.status !== "opening" && selected(cursor.current) === query;
  const canEditRows = () => samePage() && cursor.current.status === "ready" && rows && !csv.pending("batch");
  const showError = (reason: unknown) => setError(reason instanceof TypeError ? reason : errorMessage(reason, t("review.csvLoadError")));

  function invalidateRows() {
    if (!query || !samePage()) return false;
    // Keep the destination for retry, but retire both the stale rows and their action handlers.
    rowReads.invalidate();
    show({status: "ready", page: {query: {...query}, rows: null}});
    return true;
  }

  function applyRows(query: CsvQuery, rows: ImportRowsPayload, afterWrite = false) {
    // The server clamps a page that emptied after import. A different batch,
    // row owner or page must never reach reconciliation or bulk confirmation.
    const page = Math.min(query.page, rows.num_pages);
    if (!Number.isSafeInteger(rows.num_pages) || rows.num_pages < 1 || rows.page !== page ||
        rows.batch?.id !== query.batchId || !Array.isArray(rows.results) || rows.results.some(row => row?.batch_id !== query.batchId)) {
      throw new Error(t("review.csvLoadError"));
    }
    if (page !== query.page) query = {...query, page};
    setError("");
    show({status: "ready", page: {query, rows}});
    csv.reconcile(rows, afterWrite);
  }
  const loadRows = (target: CsvQuery, afterWrite = false) => readLatest(rowReads, (signal) => fetchRows(target, signal),
    (payload) => applyRows(target, payload, afterWrite));

  function requestPage(next: Extract<View, {status: "paging"}>) {
    return loadRows(next.target).catch((reason) => {
      if (cursor.current !== next) return;
      show({status: "ready", page: next.page});
      if (requireLive) csv.setStale(true);
      showError(reason);
    });
  }

  function selectCsvBatch(batchId: number | null, filter: CsvQuery["filter"] = "pending", pageNumber = 1) {
    const current = cursor.current;
    const matches = (item?: CsvQuery | null) =>
      item?.batchId === batchId && item.filter === filter && item.page === pageNumber;
    if (!error && current.status !== "opening" && matches(selected(current))) return;
    setError("");
    csv.setFeedback(null);
    if (batchId !== current.page?.query.batchId) setReplacement(undefined);
    const previous = current.page;
    if (batchId === null || (current.status === "paging" && previous?.rows && matches(previous.query))) {
      rowReads.invalidate();
      show({status: "ready", page: batchId === null ? null : previous});
      return;
    }
    const target = {batchId, filter, page: pageNumber};
    const page = previous?.query.batchId === batchId && previous.rows ? previous : {query: target, rows: null};
    const next = {status: "paging", page, target} as const;
    show(next);
    if (active.current) void requestPage(next);
  }

  // Process an entry once, after the catalog exists. A background sync must
  // not reopen an earlier deep link over the user's subsequent selection.
  const hasBatches = Boolean(imports?.batches.length);
  const followRoute = useEffectEvent(() => {
    if (!imports) return;
    if (route || !query) selectCsvBatch(reviewBatchId(imports, route?.batchId, query?.batchId) ?? null);
  });
  useEffect(() => {
    if (isActive && hasBatches) followRoute();
  }, [isActive, hasBatches, route?.entry]);

  function applyCatalog(payload: ImportPayload) {
    const savedCopy = isOfflineCopy(payload);
    setImports(payload);
    setCatalogStale(savedCopy);
    setCsvOptionsStatus(savedCopy ? "error" : "ready");
  }

  function refreshCsv(afterWrite = false) {
    const current = cursor.current;
    if (!active.current || current.status === "opening") return Promise.resolve();
    setCsvOptionsStatus("loading");
    const catalogCache = cache ?? (imports ? "no-cache" : undefined);
    return readLatest(importReads, (signal) => afterPendingInvalidations(() => importsApi.imports({signal, cache: catalogCache})), async (payload) => {
      applyCatalog(payload);
      if (!payload.batches.length && !current.page) csv.setStale(false);
      if (cursor.current !== current || current.status === "paging" || !current.page) return;
      try {
        await loadRows(current.page.query, afterWrite);
      } catch (reason) {
        if (!(reason instanceof ApiError) || reason.status !== 404) throw reason;
        if (cursor.current !== current) return;
        // A batch can disappear in another tab without emptying the catalog.
        const removed = current.page.query.batchId;
        const remaining = withoutBatch(payload, removed);
        setImports(remaining);
        const next = reviewBatchId(remaining);
        selectCsvBatch(next ?? null);
        setReplacement(next);
        if (!next) csv.setStale(false);
      }
    }).catch((reason) => {
      setCsvOptionsStatus(status => status === "loading" ? "error" : status);
      setCatalogStale(true);
      throw reason;
    });
  }

  const openingChanged = useRef(false);
  function refreshAfterWrite(csvChanged: boolean) {
    const current = cursor.current;
    if (current.status === "opening") {
      openingChanged.current = true;
      return Promise.resolve();
    }
    // A bank decision changes comparisons on the current page, not the list of CSV files.
    if (!csvChanged) {
      if (current.status === "paging") return requestPage(current);
      return current.page ? loadRows(current.page.query, true) : Promise.resolve();
    }
    rowReads.invalidate();
    const refresh = refreshCsv(true);
    resume();
    return refresh.catch((reason) => {
      if (samePage()) throw reason;
      showError(reason);
    });
  }

  function refreshUploadedCsv() {
    if (active.current) void refreshAfterWrite(true).catch(showError);
  }

  // Keep the previous page visible until both reads of an uploaded batch succeed.
  async function openCsvBatch(batchId: number) {
    if (!active.current) return false;
    const current = rowReads.begin();
    importReads.invalidate();
    const {page} = cursor.current;
    const target: CsvQuery = {batchId, page: 1, filter: "pending"};
    openingChanged.current = false;
    show({status: "opening", page});
    setError("");
    try {
      const [payload, uploaded] = await Promise.all([importsApi.imports({signal: rowReads.signal}), fetchRows(target, rowReads.signal)]);
      if (!current()) return false;
      if (!payload.batches.some((batch) => batch.id === batchId)) throw new Error(t("review.uploadedNotFound"));
      applyCatalog(payload);
      csv.setFeedback(null);
      let latest = uploaded;
      while (openingChanged.current) {
        openingChanged.current = false;
        latest = await fetchRows(target, rowReads.signal);
        if (!current()) return false;
      }
      setReplacement(undefined);
      applyRows(target, latest);
      return true;
    } catch (reason) {
      if (!current()) return false;
      show({status: "ready", page});
      refreshUploadedCsv();
      throw reason;
    }
  }

  function suspend() {
    importReads.invalidate();
    rowReads.invalidate();
    const current = cursor.current;
    if (current.status === "opening") show({status: "ready", page: current.page});
  }

  function resume() {
    const current = cursor.current;
    if (current.status === "paging") void requestPage(current);
  }

  const deleteCsvBatch = (batchId: number) => csv.run("batch", async () => {
    csv.setFeedback(null);
    const payload = await importsApi.deleteImportBatch(batchId).catch((reason) => {
      csv.setFeedback({kind: "error", message: errorMessage(reason, t("review.deleteBatchError"))});
      throw reason;
    });
    setImports((current) => current && withoutBatch(current, batchId));
    csv.dropBatch(batchId);
    csvBatchesChanged();
    setStatus(payload.message);
    if (samePage() && query?.batchId === batchId && imports) {
      selectCsvBatch(reviewBatchId(withoutBatch(imports, batchId)) ?? null);
    }
    await refreshCsv().catch((exc) => setError(t("review.batchDeletedRefreshError", {error: errorMessage(exc, t("review.refreshReviewError"))})));
  });

  return {
    csvError: error, imports, rows, query, replacement, catalogStale, csvOptionsStatus, csvRowsPending: view.status !== "ready",
    openCsvBatch, refreshUploadedCsv, selectCsvBatch, deleteCsvBatch, refreshCsv, canEditRows, samePage, invalidateRows, refreshAfterWrite, suspend, resume,
  };
}
