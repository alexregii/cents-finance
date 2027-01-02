import {useDesktop} from "../../shared/hooks/useDesktop";
import {Activity, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState} from "react";
import {RefreshCw, X} from "lucide-react";
import {useRetryFocus} from "../../shared/hooks/useRetryFocus";
import {ViewLoadError} from "../../shared/components/ViewLoadError";
import {LoadingPanel} from "../../shared/components/ui";
import type {Connection} from "../../shared/model/accounts";
import {useCsvQueue} from "./CsvReviewControls";
import {BankReviewPanel, UnlinkedTransfers, useBankQueue, useTransferLink} from "./BankReviewPanel";
import {CsvPager, CsvReviewPanel} from "./CsvReviewPanel";
import {CsvReviewHeader} from "./CsvReviewHeader";
import {useReviewData} from "./useReviewData";
import {hasUnsavedEdits} from "./useReviewRows";
import {IconButton, TextButton} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {ReviewTools, type ReviewSheet, type ReviewFilter} from "./ReviewTools";
import {ReviewList, hasWarning} from "./ReviewList";
import {ReviewRuleGroups} from "./ReviewRuleGroups";
import {ReviewRulesSheet, useSuggestionReceipt} from "./ReviewRulesSheet";
import {buildReviewRuleGroups} from "./reviewRuleModel";
import type {ReviewQueue} from "./useReviewQueue";
import type {ReviewAdapterSource} from "./adapters/reviewAdapterTypes";
import {useI18n} from "../../shared/i18n/catalog";

type ReviewViewProps = {
  connections: Connection[];
  refreshConnections?: () => Promise<void>;
  privateAmounts?: boolean;
  isActive?: boolean;
  routeKey?: string;
  onOpenBankConnections?: () => void;
  navigateToSettings?: (search: URLSearchParams) => void;
};

export function ReviewView({connections, refreshConnections, privateAmounts = false, isActive = true, routeKey,
  onOpenBankConnections, navigateToSettings = () => undefined}: ReviewViewProps) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const routeUrl = routeKey || window.location.href;
  const params = new URL(routeUrl).searchParams;
  const focus = params.get("focus") === "bank" ? "bank-review" : params.get("focus");
  const csvRoute = focus === "csv-review" ? {entry: routeUrl, batchId: Number(params.get("batch"))} : undefined;
  const ruleEntry = focus === "review-rules" && params.has("rule") ? routeUrl : undefined;
  const review = useReviewData(connections, isActive, refreshConnections, csvRoute, ruleEntry);
  const [selectionMode, setSelecting] = useState(false);
  const [requestedRule, requestRule] = useState<number>();
  const [sheet, show] = useState<ReviewSheet>(null);
  const {accept, receipt} = useSuggestionReceipt(review, navigateToSettings, show);
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [warningsOnly, setWarnings] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const lastRoute = useRef<string | null>(null);
  const uploadVisit = useRef<{entry: string; reopen: boolean} | null>(null);
  const leaveUpload = (reopen: boolean) => {
    uploadVisit.current = {entry: routeUrl, reopen};
    show(null);
  };
  function finishBatch(source: ReviewAdapterSource, allProcessed: boolean) {
    show((current) => current === "safe" || current === "actions" ? null : current);
    if (!allProcessed || !selectionMode) return;
    const other = source === "bank" ? csv : bank;
    if (!other.selected.size) setSelecting(false);
  }
  const options = {review, privateAmounts, selectionMode, onBatchComplete: finishBatch};
  const bank = useBankQueue(options, connections);
  const csv = useCsvQueue(options);
  const transfer = useTransferLink(bank);
  const {rows, query, csvRowsPending, imports} = review;
  const visibleQueues = [bank, csv].filter(({source}) => filter === "all" || source === filter);
  const showBank = visibleQueues.includes(bank);
  const showCsv = visibleQueues.includes(csv);
  const history = filter === "csv" && query?.filter === "all";
  // Counts and rules exclude the history and exiting cards kept in display.
  const pendingRows = useMemo(() => {
    if (!showCsv) return bank.rows;
    if (!showBank) return csv.rows;
    return [...bank.rows, ...csv.rows];
  }, [bank.rows, csv.rows, showBank, showCsv]);
  const warningRows = useMemo(() => pendingRows.filter(hasWarning), [pendingRows]);
  const multiBatch = Boolean(imports && imports.batches.filter((batch) => batch.pending_count || batch.id === query?.batchId).length > 1);
  const ruleRows = warningsOnly ? warningRows : pendingRows;
  const needsGroups = sheet === "rules" || groupsOpen;
  const availableGroups = useMemo(() => buildReviewRuleGroups(needsGroups ? ruleRows : []), [needsGroups, ruleRows]);
  const hasGroups = Boolean(availableGroups.groups.length || availableGroups.conflicts.length);
  const ready = focus !== "bank-duplicate" || Boolean(review.bank);
  const duplicate = useMemo(() => focus === "bank-duplicate" &&
    review.bank?.rows.find((row) => row.status === "pending" && row.possible_duplicate), [focus, review.bank?.rows]);

  const select = (active: boolean) => {
    setSelecting(active);
    setGroupsOpen(false);
    show(null);
    if (transfer.id !== null) transfer.close(transfer.id);
  };
  const filterBy = (next: ReviewFilter) => {
    setFilter(next);
    setWarnings(false);
    setGroupsOpen(false);
    if (next === "all" && query?.filter === "all") review.selectCsvBatch(query.batchId);
  };
  const viewBatch = () => {
    select(false);
    filterBy("csv");
  };
  const openTarget = useEffectEvent(() => {
    const workspace = document.getElementById("review-workspace");
    const card = duplicate ? workspace?.querySelector<HTMLElement>(`[data-review-item="bank:${duplicate.id}"]`) : null;
    (card || workspace)?.scrollIntoView?.({block: card ? "center" : "start"});
    (card?.querySelector<HTMLElement>("[data-review-decision-action]") || workspace)?.focus({preventScroll: true});
  });
  const followLink = useEffectEvent(() => {
    select(false);
    if (focus === "review-rules") {
      requestRule(Number(params.get("rule")) || undefined);
      show("rules");
      return;
    }
    filterBy(focus === "csv-review" ? "csv" : focus === "bank-duplicate" || focus === "bank-review" ? "bank" : "all");
    setWarnings(focus === "review-warnings" || Boolean(duplicate));
    if (focus === "csv-import") show("upload");
  });
  // An external opener may have unmounted. Keep the native dialog's return
  // target when it survived, otherwise use the menu that contains Import CSV.
  useLayoutEffect(() => {
    const visit = uploadVisit.current;
    if (!isActive || sheet || visit?.entry !== routeUrl || visit.reopen) return;
    const active = document.activeElement;
    if (!active || active === document.body || active.closest("dialog:not([open])")) {
      document.getElementById("review-menu-trigger")?.focus({preventScroll: true});
    }
  }, [isActive, sheet, routeUrl]);
  useEffect(() => {
    if (!isActive || !ready) return;
    // Managing profiles suspends this visit's draft. Explicit dismissal leaves
    // the same URL in history but must never re-open the sheet on Forward.
    const visit = uploadVisit.current;
    uploadVisit.current = null;
    if (visit?.entry === routeUrl) {
      lastRoute.current = routeUrl;
      if (visit.reopen) show("upload");
      return;
    }
    if (lastRoute.current === routeUrl && focus !== "review-rules") return;
    if (!focus || !["bank-duplicate", "bank-review", "csv-review", "csv-import", "review-attention", "review-warnings", "review-rules"].includes(focus)) {
      if (requestedRule) show(null);
      lastRoute.current = routeUrl;
      return;
    }
    followLink();
    const frame = requestAnimationFrame(() => {
      lastRoute.current = routeUrl;
      if (focus !== "csv-import" && focus !== "review-rules") openTarget();
    });
    return () => cancelAnimationFrame(frame);
  }, [routeUrl, isActive, focus, ready]);

  const missingRows = (showBank && !review.bank) || (showCsv && !review.csvReady);
  const waitingForPage = showCsv && csvRowsPending;
  const loading = !review.error && missingRows;
  const partial = Boolean(review.error && missingRows && pendingRows.length);
  const countsKnown = !waitingForPage && (!missingRows || partial);
  const lostBatch = !sheet && !rows && review.csvActionFeedback?.kind === "error";
  useEffect(() => {
    if (isActive && lostBatch && document.activeElement === document.body) {
      document.querySelector<HTMLElement>(".review-segments [aria-pressed=true]")?.focus({preventScroll: true});
    }
  }, [isActive, lostBatch]);
  const retry = useRetryFocus(review.reload, {
    active: isActive,
    loading: review.refreshing || waitingForPage || loading,
    target: review.error ? ".load-error-panel button" : selectionMode
      ? ".app-selection-header button[aria-haspopup], #review-workspace input:checked"
      : ".review-segments [aria-pressed=true]",
  });

  if (sheet === "actions" && (!selectionMode || !(bank.selected.size || csv.selected.size))) show(null);
  if (!isActive && sheet && sheet !== "upload") show(null);
  if (requestedRule && (!isActive || sheet !== "rules")) requestRule(undefined);
  if (review.error && !review.bank && !review.imports) {
    return <ViewLoadError message={review.error} onRetry={retry} />;
  }

  const batchDisabled = visibleQueues.some((queue) => queue.batchDisabled);
  const canSuggest = !selectionMode && !sheet && !missingRows;
  const retryCategories = !review.refreshing && visibleQueues.some((queue) => queue.categoriesOutdated && !queue.batchBusy);
  const scope = [showBank && t("review.bank"), showCsv && rows && (rows.batch.filename +
    (rows.num_pages > 1 ? ` · ${t("review.pageOf", {page: rows.page, total: rows.num_pages})}` : "")), warningsOnly && t("review.warningsOnly")].filter(Boolean).join(" · ");
  const empty = missingRows || waitingForPage || review.error ? "" : warningsOnly ? t("review.emptyWarnings") :
    history ? t("review.emptyBatch") : filter === "csv" ? t("review.emptyCsv") : t("review.emptyAll");
  return <div className="review-page" data-review-bank-ready={Boolean(review.bank)} data-review-imports-ready={Boolean(imports)}
    data-review-rows-ready={Boolean(rows)}
    data-unsaved-draft={hasUnsavedEdits(review.csvDrafts) || hasUnsavedEdits(review.bankDraftById) || undefined}>
    <ReviewTools {...{connections, bank, csv, visibleQueues, history, sheet, show, select, filter, warningsOnly}}
      onWarnings={(enabled) => {setWarnings(enabled); setGroupsOpen(false);}}
      onFilter={filterBy} total={countsKnown ? (history ? csv.display.length : pendingRows.length) : undefined}
      warnings={countsKnown ? warningRows.length : undefined} />
    {sheet === "suggestion" && receipt}
    {sheet === "rules" && <ReviewRulesSheet key={requestedRule} requestedRule={requestedRule} review={review} rows={ruleRows} scope={scope || t("review.pendingThisView")}
      privateAmounts={privateAmounts} disabled={missingRows || review.refreshing || batchDisabled}
      stale={retryCategories || (showCsv && review.catalogStale) || (missingRows && Boolean(review.error)) || visibleQueues.some((queue) => queue.comparisonsStale)}
      onClose={() => {requestRule(undefined); show(null);}} groupsOpen={groupsOpen} onSettings={navigateToSettings}
      onGroups={hasGroups ? () => {requestRule(undefined); show(null); setGroupsOpen(!groupsOpen);} : undefined} />}
    {sheet === "sync" && <ActionSheet title={t("review.bankSummary")} onClose={() => show(null)}>
      <BankReviewPanel queue={bank} connections={connections}
        onOpenBankConnections={onOpenBankConnections && (() => {show(null); onOpenBankConnections();})} />
    </ActionSheet>}
    {sheet === "batches" && <CsvReviewPanel queue={csv} onClose={() => show(null)} onReview={viewBatch} />}
    <Activity mode={isActive && sheet === "upload" ? "visible" : "hidden"}><CsvReviewHeader queue={csv} open={sheet === "upload"} onClose={() => leaveUpload(false)} onReview={viewBatch}
      navigateToSettings={(search) => {leaveUpload(true); navigateToSettings(search);}} /></Activity>
    {review.error && sheet !== "actions" && sheet !== "safe" && <ViewLoadError partial={partial} onRetry={retry}
      message={review.error + (partial ? " " + t(review.bank ? "review.onlyBankCounts" : "review.onlyCsvCounts") : "")} />}
    {!review.error && retryCategories &&
      <TextButton onClick={review.reload}>{t("review.refreshCategories")}</TextButton>}
    {review.syncError && showBank && !selectionMode && <TextButton className="review-sync-notice" onClick={() => show("sync")}>
      <RefreshCw aria-hidden="true" />{t("review.checkBankConnection")}
    </TextButton>}
    {!selectionMode && ((!desktop && filter !== "all") || (showCsv && (multiBatch || (rows && rows.num_pages > 1)))) &&
      <div className="review-scope">
        {!desktop && filter !== "all" && <TextButton className="ui-pill" onClick={() => filterBy("all")}><span>{t(filter === "bank" ? "review.bank" : "review.csv")}</span>{" "}<X aria-label={t("review.removeFilter")} /></TextButton>}
        {showCsv && rows && <TextButton className="ui-pill" onClick={() => show("batches")}>
          {multiBatch ? `${t("review.changeBatch")} · ` : ""}{rows.batch.filename}{rows.num_pages > 1 && ` · ${rows.page}/${rows.num_pages}`}
        </TextButton>}
      </div>}
    <section ref={csv.detailRef} className="review-workspace" id="review-workspace" tabIndex={-1}
      aria-label={t(filter === "bank" ? "review.bankQueue" : filter === "csv" ? "review.csvImports" : "review.txToReview")}
      style={showCsv && (!showBank || !bank.display.length) ? csv.emptyStyle : undefined}>
      {groupsOpen && hasGroups && <ReviewRuleGroups {...availableGroups} privateAmounts={privateAmounts}
        active={isActive && !csv.loading} disabled={batchDisabled}
        focusTargetId="review-workspace" onApply={async (group, selected) => {
          if (group.source === "csv" && group.batchId !== query?.batchId) return false;
          const queue = group.source === "csv" ? csv : bank;
          return queue.submit("confirm", selected.map((row) => row.sourceId), {category: String(group.rule.category.id)});
        }} />}
      {loading && !pendingRows.length && <LoadingPanel label={t("review.loading")} />}
      {waitingForPage && <small role="status">{t("review.loadingPage", {page: query?.page ?? 1})}</small>}
      <Activity mode={isActive ? "visible" : "hidden"}>
        <ReviewList bank={showBank ? bank : undefined} csv={showCsv ? csv : undefined} warningsOnly={warningsOnly}
          transfer={transfer} emptyText={empty} onRuleEditor={navigateToSettings} onAccept={canSuggest ? accept : undefined} />
      </Activity>
      {showCsv && !selectionMode && <CsvPager queue={csv} />}
      {showBank && <UnlinkedTransfers queue={bank} transfer={transfer} />}
    </section>
    {!sheet && <ReviewFeedback queue={bank} />}
  </div>;
}

function ReviewFeedback({queue: {review}}: {queue: ReviewQueue}) {
  const {t} = useI18n();
  const {bankActionFeedback, csvActionFeedback, status} = review;
  const messages = [bankActionFeedback, csvActionFeedback].filter((entry) => entry !== null && entry !== undefined);
  const hasStatus = Boolean(status || messages.some(({kind}) => kind === "status"));
  const clearStatus = useEffectEvent(() => review.clearFeedback(false));
  useEffect(() => {
    if (!hasStatus) return;
    const timer = window.setTimeout(clearStatus, 5000);
    return () => window.clearTimeout(timer);
  }, [bankActionFeedback, csvActionFeedback, status, hasStatus]);
  if (!messages.length && !status) return null;
  return <div className="review-feedback">
    <div>
      {status && <div role="status">{status}</div>}
      {messages.map((entry, index) => <div role={entry.kind === "error" ? "alert" : "status"} key={index} aria-atomic="true">{entry.message}</div>)}
    </div>
    <IconButton aria-label={t("review.dismissNotice")} onClick={() => review.clearFeedback(true)}><X aria-hidden="true" /></IconButton>
  </div>;
}
