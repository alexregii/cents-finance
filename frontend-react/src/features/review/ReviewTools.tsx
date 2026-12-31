import {useContext, useLayoutEffect, useRef, useSyncExternalStore} from "react";
import {CheckCheck, Ellipsis, FileUp, Files, ListChecks, RefreshCw, Search, WandSparkles} from "lucide-react";
import {SectionTools, SectionToolsHost, SelectionHeader} from "../../shared/components/SectionTools";
import {Button, IconButton, TextButton} from "../../ui/controls/Button";
import {SegmentedControl, SegmentedItem} from "../../ui/controls/SegmentedControl";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {ReviewSelectionActions, SafeReviewAction} from "./ReviewActions";
import type {ReviewQueue} from "./useReviewQueue";
import {t, useI18n} from "../../shared/i18n/catalog";

const desktop = "(min-width: 45rem)";
function onResize(notify: () => void) {
  const size = window.matchMedia?.(desktop);
  size?.addEventListener?.("change", notify);
  return () => size?.removeEventListener?.("change", notify);
}
const isWide = () => window.matchMedia?.(desktop)?.matches ?? false;

export type ReviewFilter = "all" | "bank" | "csv";
export type ReviewSheet = "menu" | "actions" | "upload" | "batches" | "sync" | "safe" | "rules" | "suggestion" | null;
const sources = {
  get all() { return t("common.all"); },
  get bank() { return t("review.bank"); },
  get csv() { return t("review.csv"); },
} as const;

export function ReviewTools({bank, csv, visibleQueues, history, sheet, show, select, filter, onFilter, warningsOnly, onWarnings,
  total, warnings}: {
  bank: ReviewQueue;
  csv: ReviewQueue;
  visibleQueues: ReviewQueue[];
  history: boolean;
  sheet: ReviewSheet;
  show: (sheet: ReviewSheet) => void;
  select: (selecting: boolean) => void;
  filter: ReviewFilter;
  onFilter: (source: ReviewFilter) => void;
  warningsOnly: boolean;
  onWarnings: (active: boolean) => void;
  total?: number;
  warnings?: number;
}) {
  const {t: tr} = useI18n();
  const host = useContext(SectionToolsHost);
  const wide = useSyncExternalStore(onResize, isWide, () => false);
  const {review, selectionMode} = bank;
  const wasSelecting = useRef(selectionMode);
  const menuButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (wasSelecting.current !== selectionMode && review.isActive && !document.querySelector("[data-review-exiting]")) {
      const next = selectionMode ? document.querySelector<HTMLElement>(".app-selection-header button") : menuButton.current;
      next?.focus({preventScroll: true});
    }
    wasSelecting.current = selectionMode;
  }, [selectionMode, review.isActive]);
  const count = bank.selected.size + csv.selected.size;
  const close = () => show(null);
  const safeCount = visibleQueues.reduce((sum, queue) => sum + queue.selectable.size, 0);
  const canSelect = !warningsOnly && safeCount > 0;
  const later = (action: () => void) => {close(); action();};
  const begin = () => later(() => select(true));
  const segments = <SegmentedControl aria-label={tr("review.filterLabel")} className="review-segments">
    <SegmentedItem selected={!warningsOnly} onClick={() => onWarnings(false)}>
      {tr(history ? "common.allFeminine" : "review.pending")} {total !== undefined && <span>{total}</span>}
    </SegmentedItem>
    <SegmentedItem selected={warningsOnly} onClick={() => onWarnings(true)}>{tr("review.withWarning")} {warnings !== undefined && <span>{warnings}</span>}</SegmentedItem>
  </SegmentedControl>;
  const busy = bank.batchBusy || csv.batchBusy;
  return <>
    <SectionTools active={review.isActive}>
      {selectionMode ? <SelectionHeader count={count} pending={busy} onCancel={() => select(false)} onActions={() => show("actions")} /> :
        <div className="review-tools">
          {wide && segments}
          <TextButton className="review-rules-trigger" aria-haspopup="dialog" aria-expanded={sheet === "rules"}
            onClick={(event) => {event.currentTarget.focus({preventScroll: true}); show("rules");}}>
            {wide && <WandSparkles aria-hidden="true" />}{tr("review.rules")}
          </TextButton>
          {wide && <TextButton disabled={!canSelect} onClick={begin}><ListChecks aria-hidden="true" />{tr("tx.select")}</TextButton>}
          <IconButton ref={menuButton} aria-label={tr("review.moreOptions")} aria-haspopup="dialog" aria-expanded={sheet === "menu"}
            data-filtered={filter !== "all" || undefined}
            onClick={(event) => {event.currentTarget.focus({preventScroll: true}); show("menu");}}><Ellipsis aria-hidden="true" /></IconButton>
        </div>}
    </SectionTools>
    {!wide && !selectionMode && segments}
    {!selectionMode && canSelect && <div className="review-primary-bar" role="region" aria-label={tr("review.quickConfirm")}>
      <span className="review-primary-bar__copy">
        <strong>{tr(safeCount === 1 ? "review.readyOne" : "review.readyMany", {count: safeCount})}</strong>
      </span>
      <Button variant="primary" className="review-primary-bar__action" disabled={busy} aria-busy={busy || undefined} onClick={() => show("safe")}>
        <CheckCheck aria-hidden="true" />{tr("common.confirm")}
      </Button>
    </div>}
    {sheet === "menu" && <ActionSheet title={tr("nav.review")} onClose={close}>
      <SegmentedControl aria-label={tr("tx.source")} className="review-segments">
        {(["all", "bank", "csv"] as const).map((value) => <SegmentedItem key={value} selected={filter === value}
          onClick={() => later(() => onFilter(value))}>{sources[value]}</SegmentedItem>)}
      </SegmentedControl>
      <div className="ui-sheet__menu">
        {!wide && <Button disabled={!canSelect} onClick={begin}><ListChecks aria-hidden="true" />{tr("tx.select")}</Button>}
        <Button disabled={csv.batchBusy} onClick={() => show("upload")}><FileUp aria-hidden="true" />{tr("nav.importCsv")}</Button>
        <Button onClick={() => show("batches")}><Files aria-hidden="true" />{tr("review.csvBatches")}</Button>
        <Button onClick={() => show("sync")}><RefreshCw aria-hidden="true" />{tr("review.syncBank")}</Button>
        {canSelect && <Button onClick={() => show("safe")}><CheckCheck aria-hidden="true" />{tr("review.confirmReady")}</Button>}
        {host && <Button onClick={() => later(host.openCommandPalette)}><Search aria-hidden="true" />{tr("common.search")}</Button>}
      </div>
    </ActionSheet>}
    {sheet === "actions" && count > 0 && <ActionSheet title={tr("review.selectionActions")} onClose={close}>
      {visibleQueues.filter((queue) => queue.selected.size).map((queue) =>
        <section className="review-batch-actions" key={queue.source} aria-label={sources[queue.source]}>
          <strong>{sources[queue.source]} · {queue.selected.size}</strong>
          <div className="inline-actions"><ReviewSelectionActions queue={queue} /></div>
          <ActionError queue={queue} />
        </section>)}
    </ActionSheet>}
    {sheet === "safe" && <ActionSheet title={tr("review.confirmReady")} onClose={close}>
      {visibleQueues.filter((queue) => queue.selectable.size).map((queue) =>
        <section className="review-batch-actions" key={queue.source}>
          <strong>{queue.source === "bank" ? tr("review.bank") : review.rows?.batch.filename}</strong>
          <p>{tr("review.onlyNoWarnings")}</p>
          <SafeReviewAction queue={queue} />
          <ActionError queue={queue} />
        </section>)}
    </ActionSheet>}
  </>;
}

function ActionError({queue}: {queue: ReviewQueue}) {
  const {review} = queue;
  const feedback = queue.source === "bank" ? review.bankActionFeedback : review.csvActionFeedback;
  const error = feedback?.kind === "error" ? feedback.message : review.error;
  return error ? <p role="alert" className="message error">{error}</p> : null;
}
