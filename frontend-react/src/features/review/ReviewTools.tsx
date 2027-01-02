import {canSyncConnection} from "../../shared/adapters/bankConnection";
import type {Connection} from "../../shared/model/accounts";
import {useDesktop} from "../../shared/hooks/useDesktop";
import {useCallback, useContext, useLayoutEffect, useRef, useState} from "react";
import {CheckCheck, ChevronRight, Ellipsis, FileUp, Files, ListChecks, RefreshCw, Search, WandSparkles} from "lucide-react";
import {SectionTools, SectionToolsHost, SelectionHeader} from "../../shared/components/SectionTools";
import {Button, IconButton, TextButton} from "../../ui/controls/Button";
import {SegmentedControl, SegmentedItem} from "../../ui/controls/SegmentedControl";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {ReviewSelectionActions, SafeReviewAction, WholeFileAction} from "./ReviewActions";
import type {ReviewQueue} from "./useReviewQueue";
import {t, useI18n} from "../../shared/i18n/catalog";

const desktop = () => window.matchMedia?.("(min-width: 45rem)").matches ?? false;

function useReviewLayout(menuOpen: boolean) {
  const [layout, setLayout] = useState<"inline" | "stacked" | "mobile">(() => desktop() ? "inline" : "mobile");
  const menuButton = useRef<HTMLButtonElement>(null);
  const selectButton = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef(-1);
  const measure = useCallback((tools: HTMLDivElement | null) => {
    if (!tools || typeof ResizeObserver === "undefined") return;
    const update = () => {
      if (!tools.clientWidth) return;
      // Measure the slot left by the title and rail, keeping Select available on desktop.
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const next = !desktop() ? "mobile" : tools.clientWidth >= 37 * rem ? "inline" : "stacked";
      if (next === "mobile" && selectButton.current && document.activeElement === selectButton.current) {
        menuButton.current?.focus({preventScroll: true});
      }
      if (Boolean(tools.querySelector("[data-review-filters]")) !== (next === "inline")) {
        const filters = document.querySelectorAll("[data-review-filters] button");
        pendingFocus.current = Array.from(filters).findIndex(button => button === document.activeElement);
      }
      setLayout(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(tools);
    return () => observer.disconnect();
  }, []);
  const inline = layout === "inline";
  useLayoutEffect(() => {
    if (pendingFocus.current < 0) return;
    document.querySelectorAll<HTMLButtonElement>("[data-review-filters] button")[pendingFocus.current]?.focus();
    pendingFocus.current = -1;
  }, [inline]);
  // Keep the action in the open dialog if the screen widens while it has focus.
  const [keepSelect, setKeepSelect] = useState(false);
  const selectInMenu = menuOpen && (layout === "mobile" || keepSelect);
  if (keepSelect !== selectInMenu) setKeepSelect(selectInMenu);
  return {measure, inline, wide: layout !== "mobile", menuButton, selectButton, selectInMenu};
}

export type ReviewFilter = "all" | "bank" | "csv";
export type ReviewSheet = "menu" | "actions" | "upload" | "batches" | "sync" | "safe" | "rules" | "suggestion" | null;
const sources = {
  get all() { return t("common.all"); },
  get bank() { return t("review.bank"); },
  get csv() { return t("review.csv"); },
} as const;

export function ReviewTools({connections, bank, csv, visibleQueues, history, sheet, show, select, filter, onFilter, warningsOnly, onWarnings,
  total, warnings}: {
  connections: Connection[];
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
  const isDesktop = useDesktop();
  const host = useContext(SectionToolsHost);
  const {measure, inline, wide, menuButton, selectButton, selectInMenu} = useReviewLayout(sheet === "menu");
  const {review, selectionMode} = bank;
  const wasSelecting = useRef(selectionMode);
  const reading = useRef<{row: Element; top: number} | null>(null);
  function changeSelection(active: boolean) {
    // Warning rows can change height when their buttons become individual-review labels.
    if (window.scrollY > 0) {
      const row = Array.from(document.querySelectorAll("#review-workspace [data-review-item]"))
        .find(item => item.getBoundingClientRect().bottom >= window.innerHeight / 2);
      if (row) reading.current = {row, top: row.getBoundingClientRect().top};
    }
    select(active);
  }
  useLayoutEffect(() => {
    const mark = reading.current;
    reading.current = null;
    if (wasSelecting.current !== selectionMode && review.isActive && !document.querySelector("[data-review-exiting]")) {
      const next = selectionMode ? document.querySelector<HTMLElement>(".app-selection-header button") : menuButton.current;
      next?.focus({preventScroll: true});
      if (mark?.row.isConnected) {
        const top = mark.row.getBoundingClientRect().top - mark.top;
        if (Math.abs(top) > 0.5) window.scrollBy({top, behavior: "instant"});
      }
    }
    wasSelecting.current = selectionMode;
  }, [selectionMode, review.isActive]);
  const count = bank.selected.size + csv.selected.size;
  const chosen = visibleQueues.filter(queue => queue.selected.size);
  const detail = chosen.map(queue => sources[queue.source] + (chosen.length > 1 ? " " + queue.selected.size : "")).join(" · ");
  const close = () => show(null);
  const togglePanel = (button: HTMLButtonElement, next: ReviewSheet) => {
    button.focus({preventScroll: true});
    show(sheet === next ? null : next);
  };
  const bankCount = visibleQueues.includes(bank) ? bank.selectable.size : 0;
  const csvCount = visibleQueues.includes(csv) ? csv.selectable.size : 0;
  const canSelect = !warningsOnly && bankCount + csvCount > 0;
  const file = visibleQueues.includes(csv) && !csv.categoriesOutdated && review.rows && review.rows.num_pages > 1 &&
    review.rows.batch.pending_count > 0 ? review.rows.batch : null;
  const ready = visibleQueues.filter((queue) => queue.selectable.size || (queue === csv && file));
  const canReview = !warningsOnly && ready.length > 0;
  const mixed = ready.length > 1;
  const syncable = connections.filter(canSyncConnection);
  const syncLabel = !isDesktop ? tr("review.syncBank") : !syncable.length ? tr("review.bankSummary")
    : syncable.length === 1 ? tr("review.syncNamed", {name: syncable[0].bank_name})
    : tr("review.syncConnections", {count: syncable.length});
  // A multi-page file has an exact count only after the preview has loaded.
  const safeCount = bankCount + csvCount;
  const checkLabel = !isDesktop ? tr("review.confirmReady") : file ? tr("review.checkFile")
    : tr(safeCount === 1 ? "review.checkOne" : "review.checkMany", {count: safeCount});
  const breakdown = file ? tr(mixed ? "review.bankAndFile" : "review.wholeFile", {bank: bankCount}) :
    mixed ? tr("review.readyBySource", {bank: bankCount, csv: csvCount}) : sources[bankCount ? "bank" : "csv"];
  const later = (action: () => void) => {close(); action();};
  const begin = () => later(() => changeSelection(true));
  const segments = <SegmentedControl data-review-filters aria-label={tr("review.filterLabel")} className="review-segments">
    <SegmentedItem selected={!warningsOnly} onClick={() => onWarnings(false)}>
      {tr(history ? "common.allFeminine" : "review.pending")} {total !== undefined && <span>{total}</span>}
    </SegmentedItem>
    <SegmentedItem selected={warningsOnly} onClick={() => onWarnings(true)}>{tr("review.withWarning")} {warnings !== undefined && <span>{warnings}</span>}</SegmentedItem>
  </SegmentedControl>;
  const sourceSelector = <SegmentedControl aria-label={tr("tx.source")} className="review-segments">
    {(["all", "bank", "csv"] as const).map((value) => <SegmentedItem key={value} selected={filter === value}
      onClick={() => later(() => onFilter(value))}>{sources[value]}</SegmentedItem>)}
  </SegmentedControl>;
  const busy = bank.batchBusy || csv.batchBusy;
  return <>
    <SectionTools active={review.isActive}>
      {selectionMode ? <SelectionHeader count={count} detail={detail} pending={busy} onCancel={() => changeSelection(false)} onActions={() => show("actions")} /> :
        <div className="review-tools" ref={measure}>
          {inline && segments}
          <TextButton className="review-rules-trigger" aria-haspopup="dialog" aria-expanded={sheet === "rules"}
            onClick={event => togglePanel(event.currentTarget, "rules")}>
            {wide && <WandSparkles aria-hidden="true" />}{tr("review.rules")}
          </TextButton>
          {wide && <TextButton ref={selectButton} disabled={!canSelect} onClick={begin}><ListChecks aria-hidden="true" />{tr("tx.select")}</TextButton>}
          <IconButton id="review-menu-trigger" ref={menuButton} aria-label={tr("review.moreOptions")} aria-haspopup="dialog" aria-expanded={sheet === "menu"}
            data-filtered={!isDesktop && filter !== "all" || undefined}
            onClick={event => togglePanel(event.currentTarget, "menu")}><Ellipsis aria-hidden="true" /></IconButton>
        </div>}
    </SectionTools>
    {!inline && !selectionMode && segments}
    {!selectionMode && isDesktop && <div className="review-sources">
      <span>{tr("tx.source")}</span>
      {sourceSelector}
      <TextButton disabled={csv.batchBusy} aria-haspopup="dialog" onClick={event => togglePanel(event.currentTarget, "upload")}><FileUp aria-hidden="true" />{tr("nav.importCsv")}</TextButton>
      <TextButton aria-haspopup="dialog" aria-expanded={sheet === "batches"} onClick={event => togglePanel(event.currentTarget, "batches")}><Files aria-hidden="true" />{tr("review.csvBatches")}</TextButton>
    </div>}
    {!selectionMode && canReview && <div className="review-primary-bar" role="region" aria-label={tr("review.quickConfirm")}>
      <span className="review-primary-bar__copy">
        <strong>{file ? tr("review.safeScope") :
          tr(bankCount + csvCount === 1 ? "review.readyOne" : "review.readyMany", {count: bankCount + csvCount})}</strong>
        <span>{breakdown}</span>
      </span>
      <Button variant="primary" className="review-primary-bar__action" disabled={busy} aria-busy={busy || undefined}
        aria-haspopup="dialog" aria-expanded={sheet === "safe"}
        onClick={(event) => {event.currentTarget.focus({preventScroll: true}); show("safe");}}>
        <span>{tr(mixed ? "review.bySource" : "review.reviewBatch")}</span><ChevronRight aria-hidden="true" />
      </Button>
    </div>}
    {sheet === "menu" && <ActionSheet title={tr("nav.review")} onClose={close}>
      {!isDesktop && sourceSelector}
      <div className="ui-sheet__menu">
        {selectInMenu && <Button disabled={!canSelect} onClick={begin}><ListChecks aria-hidden="true" />{tr("tx.select")}</Button>}
        {!isDesktop && <Button disabled={csv.batchBusy} onClick={() => show("upload")}><FileUp aria-hidden="true" />{tr("nav.importCsv")}</Button>}
        {!isDesktop && <Button onClick={() => show("batches")}><Files aria-hidden="true" />{tr("review.csvBatches")}</Button>}
        <Button onClick={() => show("sync")}><RefreshCw aria-hidden="true" />{syncLabel}</Button>
        {canReview && <Button onClick={() => show("safe")}><CheckCheck aria-hidden="true" />{checkLabel}</Button>}
        {host && <Button onClick={() => later(host.openCommandPalette)}><Search aria-hidden="true" />{tr(isDesktop ? "nav.searchAllApp" : "common.search")}</Button>}
      </div>
    </ActionSheet>}
    {sheet === "actions" && count > 0 && <ActionSheet className="review-batch-sheet" title={tr("review.selectionActions")} onClose={close}>
      {review.error && <p role="alert" className="message error">{review.error}</p>}
      {chosen.map((queue) =>
        <section className="review-batch-actions" key={queue.source} aria-label={sources[queue.source]}>
          <strong>{sources[queue.source]} · {queue.selected.size}</strong>
          {queue === csv && <p className="review-batch-note">{review.rows?.batch.filename}</p>}
          <div className="inline-actions"><ReviewSelectionActions queue={queue} /></div>
          <ActionError queue={queue} />
        </section>)}
    </ActionSheet>}
    {sheet === "safe" && <ActionSheet className="review-batch-sheet" title={tr("review.confirmReady")} onClose={close}>
      {mixed && <p className="review-batch-note" tabIndex={-1} data-initial-focus>{tr("review.separateSources")}</p>}
      {review.error && <p role="alert" className="message error">{review.error}</p>}
      {ready.map((queue) =>
        <section className="review-batch-actions review-safe-actions" key={queue.source} aria-label={sources[queue.source]}>
          <strong>{queue === bank ? tr("review.bank") : review.rows?.batch.filename}</strong>
          {queue === csv && file ? <>
            <p>{tr("review.wholeFile")}</p>
            <WholeFileAction key={file.id} queue={queue} batchId={file.id} />
          </> : <SafeReviewAction queue={queue} />}
          <ActionError queue={queue} />
        </section>)}
    </ActionSheet>}
  </>;
}

function ActionError({queue}: {queue: ReviewQueue}) {
  const {review} = queue;
  const feedback = queue.source === "bank" ? review.bankActionFeedback : review.csvActionFeedback;
  const error = feedback?.kind === "error" ? feedback.message : null;
  return error ? <p role="alert" className="message error">{error}</p> : null;
}
