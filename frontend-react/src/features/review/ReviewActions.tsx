import {Check, X} from "lucide-react";
import {type ReactNode, useEffect, useState} from "react";
import {importsApi} from "../../shared/api/imports";
import {useLatestRead} from "../../shared/hooks/useLatestRead";
import {Button} from "../../ui/controls/Button";
import {useI18n} from "../../shared/i18n/catalog";
import type {PreparedReview, ReviewPreparedAction} from "./adapters/reviewAdapterTypes";
import type {ReviewQueue} from "./useReviewQueue";

export function SafeReviewAction({queue, file}: {queue: ReviewQueue; file?: {count: number; pending: number}}) {
  const {t} = useI18n();
  const count = file?.count ?? queue.selectable.size;
  const pending = file?.pending ?? queue.rows.filter(row => row.decision === "pending").length;
  if (queue.selectionMode || !count) return null;
  const disabled = queue.batchDisabled || queue.review.csvBulkBusy || queue.review.bankActions.has("batch");
  return <>
    {pending > count && <p>{t("review.individualReview")} · {pending - count}</p>}
    <Button variant="secondary" aria-disabled={disabled || undefined} aria-busy={queue.batchBusy || undefined}
      onClick={() => !disabled && queue.submit("import_safe", queue.selectable.keys(), {expectedCount: count})}>
      {t(queue.source === "csv" ? "review.confirmSafeBatch" : "review.confirmSafe", {count})}
    </Button>
  </>;
}

export function WholeFileAction({queue, batchId}: {queue: ReviewQueue; batchId: number}) {
  const {t} = useI18n();
  const message = t("review.countCsvError");
  const {read, error, loading} = useLatestRead(message, true);
  const [file, setFile] = useState<{count: number; pending: number}>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    void read(async (signal) => {
      const {batch, safe_count} = await importsApi.previewSafeBatch(batchId, signal);
      if (batch?.id !== batchId || !Number.isSafeInteger(safe_count) || safe_count < 0 ||
          !Number.isSafeInteger(batch.pending_count) || safe_count > batch.pending_count) throw new Error(message);
      return {count: safe_count, pending: batch.pending_count};
    }, setFile);
  }, [batchId, read, message, retry]);
  if (error) return <>
    <p role="alert" className="message error">{message}</p>
    <Button onClick={() => setRetry(retry + 1)}>{t("common.retry")}</Button>
  </>;
  if (loading || !file) return <p role="status">{t("review.countingCsv")}</p>;
  return file.count ? <SafeReviewAction queue={queue} file={file} /> : <p role="status">{t("review.noSafeCsv")}</p>;
}

export function ReviewSelectionActions({queue}: {queue: ReviewQueue}) {
  const {t} = useI18n();
  if (!queue.selected.size) return null;
  const csv = queue.source === "csv";
  return <>
    <Button variant="secondary" aria-disabled={queue.batchDisabled || undefined} aria-busy={queue.batchBusy || undefined}
      onClick={() => queue.submit("confirm", queue.selected)}>{t(csv ? "review.importSelectedFem" : "review.importSelectedMasc")}</Button>
    <Button variant="secondary" aria-disabled={queue.batchDisabled || undefined} aria-busy={queue.batchBusy || undefined}
      onClick={() => queue.submit("skip", queue.selected)}>{t(csv ? "review.skipSelectedFem" : "review.skipSelectedMasc")}</Button>
  </>;
}

export type TransferLink = {id: number | null; show: (id: number) => void; close: (id: number) => void; panel: ReactNode};

export function ReviewActions({prepared, queue, transfer, detailsId, open, onToggle, secondary = false, comparing = false, creatingCategory = false, children}: {
  prepared: PreparedReview;
  queue: ReviewQueue;
  transfer?: TransferLink;
  detailsId: string;
  open: boolean;
  onToggle: () => void;
  secondary?: boolean;
  comparing?: boolean;
  creatingCategory?: boolean;
  children?: ReactNode;
}) {
  const {t} = useI18n();
  const {sourceId: id, actions, attentionIssues, preservedAllocationLabels} = prepared;
  const {review, finish} = queue;
  const csv = prepared.source === "csv";
  const busy = queue.actions.has(id) || queue.batchBusy;
  const disabled = busy || queue.loading || queue.exiting.has(id) || undefined;
  const duplicate = attentionIssues.some(({code}) => code === "possible-duplicate");
  const comparisonPending = duplicate && queue.comparisonsStale;
  const suggested = attentionIssues.some(({code}) => code === "possible-transfer");
  const link = actions.transfer && transfer;
  const linking = link?.id === id;
  const {category, skip, confirm, force} = actions;
  const needsChoice = prepared.blockingIssues.some(({code}) => code === "csv-choice");
  const balanceConflict = attentionIssues.some(({code}) => code === "balance-after-conflicted");
  const label = preservedAllocationLabels?.length ? t("review.reconfirmSplit")
    : prepared.history === "reopened" ? t("review.confirmChanges") : t(csv ? "common.import" : "review.incorporate");

  function run(action: Exclude<ReviewPreparedAction, {kind: "transfer"}>, trigger: HTMLButtonElement) {
    if (disabled) return;
    trigger.focus({preventScroll: true});
    return review.submit(action, (removed) => finish([id], removed));
  }

  if (secondary) return <div className="review-secondary-actions">
    {children}
    {!comparing && link && <Button id={`bank-transfer-open-${id}`} data-bank-transfer-open
      variant={suggested ? "primary" : "secondary"} aria-expanded={linking}
      aria-controls={linking ? `bank-transfer-link-panel-${id}` : undefined}
      aria-disabled={disabled} onClick={() => !disabled && (linking ? link.close(id) : link.show(id))}>
      {t(linking ? "review.closeTransfer" : "review.linkTransfer")}
    </Button>}
    {!creatingCategory && skip && !comparisonPending && <Button variant={duplicate ? "primary" : "secondary"} aria-disabled={disabled} aria-busy={busy || undefined}
      onClick={(event) => run(skip, event.currentTarget)}>{t(duplicate ? "review.skipThisRow" : "review.skip")}</Button>}
    {!creatingCategory && force && !queue.comparisonsStale && <Button aria-disabled={disabled} aria-busy={busy || undefined}
      onClick={(event) => run(force, event.currentTarget)}>{t("review.anyway", {label})}</Button>}
    {!comparing && category && !needsChoice && (creatingCategory || prepared.draftIsDirty) &&
      <Button variant={creatingCategory ? "primary" : "secondary"} disabled={creatingCategory && !prepared.draft.new_category.trim()}
        aria-disabled={disabled} aria-busy={busy || undefined}
        onClick={(event) => run(category, event.currentTarget)}>{t("review.saveCategory")}</Button>}
  </div>;

  if (attentionIssues.length) return <Button className="review-warning" data-review-decision-action
    aria-expanded={open} aria-controls={open ? detailsId : undefined} onClick={onToggle}>
    <span>
      <small>{t(duplicate ? "review.possibleDup" : suggested ? "review.possibleTransfer" : balanceConflict ? "review.checkBalance" : "review.checkAlert")}</small>{" "}
      {t(open ? "common.close" : duplicate ? "review.compare" : "review.check")}
    </span>
    {open && <X aria-hidden="true" />}
  </Button>;

  if (!confirm && !needsChoice && prepared.blockingIssues.some(({code}) => code !== "category-missing")) return null;
  return <Button variant="primary" data-review-decision-action className="review-confirm"
    aria-label={label} disabled={!confirm} aria-disabled={disabled} aria-busy={busy || undefined}
    onClick={(event) => confirm && run(confirm, event.currentTarget)}>
    <Check aria-hidden="true" /> {prepared.history === "new" ? t("common.import") : label}
  </Button>;
}
