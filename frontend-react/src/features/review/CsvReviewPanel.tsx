import {useDesktop} from "../../shared/hooks/useDesktop";
import {useState} from "react";
import {ChevronLeft, ChevronRight, Trash2} from "lucide-react";
import {formatDate} from "../../format";
import {LoadingPanel} from "../../shared/components/ui";
import {errorMessage} from "../../shared/lib/errors";
import type {ImportBatch} from "../../shared/model/imports";
import {AnimatedNumber} from "../../ui/finance/AnimatedNumber";
import {SegmentedControl, SegmentedItem} from "../../ui/controls/SegmentedControl";
import {Button, IconButton} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import type {useCsvQueue} from "./CsvReviewControls";
import {useI18n} from "../../shared/i18n/catalog";

type Queue = ReturnType<typeof useCsvQueue>;

export function CsvReviewPanel({queue, onClose, onReview}: {queue: Queue; onClose: () => void; onReview: () => void}) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const {review, batchDisabled} = queue;
  const {imports, rows, query, selectCsvBatch, csvBulkBusy, deleteCsvBatch} = review;
  const selectedBatchId = query?.batchId ?? null;
  const [pendingDeletion, setPendingDeletion] = useState<ImportBatch | null>(null);
  const [deletionError, setDeletionError] = useState("");
  const cancel = () => {
    if (csvBulkBusy) return;
    setDeletionError("");
    setPendingDeletion(null);
  };
  const confirmation = pendingDeletion && <ActionSheet title={t("review.deleteBatchTitle", {name: pendingDeletion.filename})} onClose={cancel}>
    <p>{t("review.deleteBatchDesc")}</p>
    {deletionError && <p role="alert" className="message error">{deletionError}</p>}
    <div className="ui-sheet__actions">
      <Button variant="secondary" disabled={csvBulkBusy} onClick={cancel}>{t("common.cancel")}</Button>
      <Button variant="danger" loading={csvBulkBusy} onClick={async () => {
        try {
          await deleteCsvBatch(pendingDeletion.id);
          onClose();
        } catch (reason) {
          setDeletionError(errorMessage(reason, t("review.deleteBatchError")));
        }
      }}>{t("review.deleteBatch")}</Button>
    </div>
  </ActionSheet>;

  return <ActionSheet inline={desktop} className="review-batches" title={t("review.csvBatches")} onClose={onClose}>
    {rows && <SegmentedControl aria-label={t("review.filterCsvRows")} className="review-segments">
      {([
        ["pending", t("review.pending"), rows.batch.pending_count],
        ["all", t("common.allFeminine"), rows.batch.row_count],
      ] as const).map(([filter, label, count]) => (
        <SegmentedItem key={filter} selected={query?.filter === filter} disabled={csvBulkBusy}
          onClick={() => {selectCsvBatch(selectedBatchId, filter); onReview();}}>
          {label} <AnimatedNumber value={count} />
        </SegmentedItem>
      ))}
    </SegmentedControl>}
    {!imports ? <LoadingPanel /> : !imports.batches.length ? <p>{t("review.noCsvBatches")}</p> :
      <div className="csv-batch-stack">
        {imports.batches.map((batch) => (
          <div
            key={batch.id}
            className={`batch-card ${selectedBatchId === batch.id ? "selected" : ""}`}
          >
            <button
              type="button"
              className="batch-select-button" aria-pressed={selectedBatchId === batch.id}
              disabled={csvBulkBusy}
              onClick={() => {
                selectCsvBatch(batch.id, batch.pending_count ? "pending" : "all");
                onReview();
              }}
            >
              <strong>{batch.filename}</strong>
              <span>{batch.pending_count ? <><AnimatedNumber value={batch.pending_count} /> {t(batch.pending_count === 1 ? "review.pendingOne" : "review.pendingMany")}</> : t("review.viewHistory")} · {batch.account.name}</span>
              <small>{formatDate(batch.created_at.slice(0, 10))}{batch.profile && ` · ${batch.profile.name}`}</small>
            </button>
            <IconButton
              variant="subtle"
              aria-label={t("review.deleteBatchAria", {name: batch.filename})}
              title={t("review.deleteBatchAria", {name: batch.filename})}
              disabled={batchDisabled}
              onClick={(event) => {event.currentTarget.focus({preventScroll: true}); setPendingDeletion(batch);}}
            >
              <Trash2 aria-hidden="true" />
            </IconButton>
          </div>
        ))}

      </div>}
    {confirmation}
  </ActionSheet>;
}

export function CsvPager({queue}: {queue: Queue}) {
  const {t} = useI18n();
  const {rows, query, selectCsvBatch, csvBulkBusy, csvRowsPending} = queue.review;
  if (!rows || rows.num_pages <= 1 || !query) return null;
  const page = csvRowsPending ? query.page : rows.page;
  return <div className="pager">
    <IconButton aria-label={t("review.csvPrevPage")} disabled={csvBulkBusy || page <= 1}
      onClick={() => selectCsvBatch(query.batchId, query.filter, page - 1)}><ChevronLeft aria-hidden="true" /></IconButton>
    <span>{t("review.pageOf", {page, total: rows.num_pages})}</span>
    <IconButton aria-label={t("review.csvNextPage")} disabled={csvBulkBusy || page >= rows.num_pages}
      onClick={() => selectCsvBatch(query.batchId, query.filter, page + 1)}><ChevronRight aria-hidden="true" /></IconButton>
  </div>;
}
