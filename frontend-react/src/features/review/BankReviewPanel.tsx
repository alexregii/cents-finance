import {canSyncConnection} from "../../shared/adapters/bankConnection";
import {useMemo, useState} from "react";
import {AlertTriangle, RefreshCw} from "lucide-react";
import {displayEuro, formatDateTimeShort} from "../../format";
import {useRequestScope} from "../../shared/hooks/useLatestRead";
import type {Connection} from "../../shared/model/accounts";
import {Button, IconButton} from "../../ui/controls/Button";
import {BankTransferLinkPanel, UnlinkedTransferRows} from "./BankTransferLinkPanel";
import {reviewAlertSummary, toPreparedBankReview} from "./adapters/bankReviewAdapter";
import {hasWarning} from "./ReviewList";
import type {TransferLink} from "./ReviewActions";
import {useReviewQueue, type ReviewOptions} from "./useReviewQueue";
import {useI18n} from "../../shared/i18n/catalog";

export function useBankQueue(options: ReviewOptions, connections: Connection[]) {
  const {bank, bankDraftById} = options.review;
  const accounts = useMemo(() => connections.flatMap((connection) => connection.accounts), [connections]);
  const pending = useMemo(() => bank?.rows.filter((row) => row.status === "pending") ?? [], [bank]);
  const base = useMemo(() => pending.map((row) => toPreparedBankReview(row, undefined, bank?.categories, accounts)!),
    [pending, bank?.categories, accounts]);
  const entries = useMemo(() => pending.map((row, index) => {
    const edit = bankDraftById[row.id];
    return edit ? toPreparedBankReview(row, edit.draft, bank?.categories, accounts)! : base[index];
  }), [pending, base, bankDraftById, bank?.categories, accounts]);
  const queue = useReviewQueue("bank", entries, options);
  return {...queue, bankRows: pending};
}

type BankQueue = ReturnType<typeof useBankQueue>;

export function useTransferLink(queue: BankQueue): TransferLink {
  const {review, privateAmounts} = queue;
  const {bank, submit} = review;
  const unlinked = bank?.unlinked_transfers ?? [];
  const [activeId, setActiveId] = useState<number | null>(null);
  const focus = useRequestScope();
  const origin = bank?.rows.find((row) => row.id === activeId) ?? unlinked.find((row) => row.id === activeId);

  function show(id: number) {
    focus.invalidate();
    setActiveId(id);
    requestAnimationFrame(() => {
      const panel = document.getElementById(`bank-transfer-link-panel-${id}`);
      if (panel && !panel.closest("[inert]")) panel.scrollIntoView?.({block: "nearest"});
    });
  }

  function close(id: number) {
    const current = focus.begin();
    setActiveId(null);
    requestAnimationFrame(() => {
      if (!current() || document.activeElement !== document.body) return;
      const workspace = document.getElementById("review-workspace");
      if (!workspace || workspace.closest("[inert]")) return;
      const opener = document.getElementById(`bank-transfer-open-${id}`)
        ?? document.querySelector<HTMLElement>(`[data-review-item="bank:${id}"] .review-identity`)
        ?? document.querySelector<HTMLElement>("[data-bank-transfer-open]")
        ?? document.getElementById("main-content");
      opener?.focus({preventScroll: true});
    });
  }

  const panel = origin && <BankTransferLinkPanel key={origin.id} origin={origin} isActive={review.isActive} disabled={queue.batchDisabled}
    privateAmounts={privateAmounts} onCancel={() => close(origin.id)}
    onConfirm={(input) => submit({source: "bank", kind: "transfer", sourceId: origin.id, input}, (removed) => queue.finish(removed, removed))}
  />;
  return {id: origin?.id ?? null, show, close, panel};
}

export function UnlinkedTransfers({queue, transfer}: {queue: BankQueue; transfer: TransferLink}) {
  const rows = queue.review.bank?.unlinked_transfers ?? [];
  if (!rows.length || queue.selectionMode) return null;
  return <>
    <UnlinkedTransferRows rows={rows} activeId={transfer.id} privateAmounts={queue.privateAmounts} onLink={transfer.show} />
    {rows.some((row) => row.id === transfer.id) && transfer.panel}
  </>;
}

export function BankReviewPanel({connections, queue, onOpenBankConnections}: {
  connections: Connection[];
  queue: BankQueue;
  onOpenBankConnections?: () => void;
}) {
  const {t} = useI18n();
  const {review, privateAmounts, bankRows} = queue;
  const {bank, syncingBankIds, bankSyncErrors, syncBankConnection} = review;
  const unlinked = bank?.unlinked_transfers ?? [];
  const duplicates = bankRows.filter((row) => row.possible_duplicate).length;
  const independent = bankRows.filter((row) => row.possibly_independent).length;
  const transfers = bankRows.filter((row) => row.possible_transfer).length + unlinked.length;
  const warnings = bank?.summary?.warnings ?? queue.rows.filter(hasWarning).length;
  const alerts = reviewAlertSummary(duplicates, transfers, independent);
  const net = bank?.summary?.net;
  const summary: Array<[string, React.ReactNode]> = [
    [t("review.pending"), bankRows.length],
    [t("review.netImpact"), net === undefined ? "—" : displayEuro(net, privateAmounts)],
    [t("review.suggestions"), bank?.summary?.suggestions ?? bankRows.filter((row) => row.suggested_category || row.prediction).length],
    [t("review.alerts"), <>{warnings + unlinked.length}{alerts && <span className="sr-only">{alerts}</span>}</>],
  ];

  return <div className="bank-review-summary">
    <dl className="review-summary-strip" aria-label={t("review.bankQueueSummary")}>
      {summary.map(([label, value]) => <div key={label}>
        <dt>{label}</dt>
        <dd>{bank ? value : "—"}</dd>
      </div>)}
    </dl>
    {connections.length ? connections.map((connection) => {
      const syncing = syncingBankIds.has(connection.id) || connection.sync_status === "syncing";
      const needsReconnect = ["needs_reconnect", "reconnect_required", "disconnected"].includes(connection.status);
      const hasError = needsReconnect || Boolean(connection.last_error) || ["error", "failed"].includes(connection.sync_status);
      const canSync = canSyncConnection(connection);
      const syncState = syncing ? "syncing" : hasError ? "error" : connection.last_synced_at ? "synced" : "idle";
      const syncLabel = {
        syncing: review.retryNotice(connection.id) || t("accounts.syncing"),
        error: t(needsReconnect ? "review.connInterrupted" : "review.syncProblem"),
        synced: t("review.bankSynced"),
        idle: t("review.notSynced"),
      }[syncState];
      const syncAction = t("accounts.syncNamed", {name: connection.bank_name});
      return <div key={connection.id} className="review-sync-bar" data-review-sync-state={syncState}>
        <span className="review-sync-state" aria-live="polite">
          {syncState === "error" ? <AlertTriangle aria-hidden="true" /> : <i aria-hidden="true" />}
          <span><strong>{connection.bank_name} · {syncLabel}</strong>
            {connection.last_synced_at && Number.isFinite(Date.parse(connection.last_synced_at)) && <small><span className="sr-only">{t("review.lastSyncSr")}: </span>{formatDateTimeShort(new Date(connection.last_synced_at))}</small>}
          </span>
        </span>
        {canSync ? <IconButton
          variant="subtle"
          aria-label={syncAction}
          title={syncAction}
          aria-disabled={syncing || undefined}
          aria-busy={syncing || undefined}
          onClick={(event) => {
            if (syncing) return;
            event.currentTarget.focus({preventScroll: true});
            void syncBankConnection(connection.id);
          }}
        ><RefreshCw aria-hidden="true" className={syncing ? "spin" : undefined} /></IconButton>
          : needsReconnect && onOpenBankConnections ? <Button variant="secondary" onClick={onOpenBankConnections}>{t("review.checkConnection")}</Button> : null}
        {bankSyncErrors[connection.id] ? <p className="review-sync-error" role="alert">{bankSyncErrors[connection.id]}</p> : null}
      </div>;
    }) : <span className="review-sync-meta">{t("review.noBankConnections")}</span>}
  </div>;
}
