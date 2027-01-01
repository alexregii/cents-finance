import {newIdempotencyKey} from "../../shared/lib/idempotencyKey";
import {Activity, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useTransition, type FocusEvent} from "react";
import {parseRoute} from "../../shared/lib/navigation";
import {useLatestTask} from "../../shared/hooks/useLatestRead";
import {useRetryFocus} from "../../shared/hooks/useRetryFocus";
import {StatusBanner} from "../../shared/components/ui";
import {MoneyAmountPrivacy} from "../../ui/finance/MoneyAmount";
import {readErrorMessage} from "../../shared/lib/errors";
import {t} from "../../shared/i18n/catalog";
import type {BootstrapPayload, OptionsPayload} from "../../shared/model/bootstrap";
import {transactionsApi} from "./api";
import type {TransactionListPayload} from "./types";
import {TransactionComposers, type Composers} from "./TransactionComposers";
import {buildTransactionParams, readTransactionFiltersFromUrl, type TransactionUrlFilters} from "./transactionModel";
import {useTransactionFilters} from "./useTransactionFilters";
import {TransactionsLedgerSection} from "./TransactionsLedgerSection";

const resultsRegion = '.transactions-page [data-ledger-slot="results"]';

export function TransactionsView({
  options, bootstrap, onChanged, openComposerToken = 0, newMovementDate, privateAmounts = false, isActive = true, routeKey = "", onNewRule, onOpenSavedView,
}: {
  options: OptionsPayload;
  bootstrap: BootstrapPayload;
  onChanged: () => Promise<void>;
  openComposerToken?: number;
  newMovementDate?: string;
  privateAmounts?: boolean;
  isActive?: boolean;
  routeKey?: string;
  onNewRule?: () => void;
  onOpenSavedView?: (search: URLSearchParams) => void;
}) {
  const [page, setPage] = useState<{payload: TransactionListPayload; query: string} | null>(null);
  const payload = page?.payload ?? null;
  const filterState = useTransactionFilters({isActive, routeKey, categories: bootstrap.categories});
  const {filters} = filterState;
  const [composers, setComposers] = useState<Composers>({});
  const {manual, transfer, allocation, status} = composers;
  const [loadError, setLoadError] = useState("");
  const [isPending, startTransition] = useTransition();
  const {loading, read} = useLatestTask(true);
  // The field changes before the debounced URL and request. Never assign the old count to the new text.
  const updating = loading || isPending || Boolean(page && !loadError && page.query !== filterState.query.trim());
  const viewRef = useRef<HTMLDivElement>(null);
  const focusedRow = useRef<{id: string; index: number} | null>(null);

  const loadPage = (afterWrite?: TransactionUrlFilters, cache?: "reload") => read(async (current, signal) => {
    setLoadError("");
    try {
      const params = buildTransactionParams(afterWrite ?? filters);
      const data = await transactionsApi.transactions(params, {signal, cache});
      if (!current()) return;
      if (!Array.isArray(data?.results) || !Number.isSafeInteger(data.count) || data.count < 0) throw new TypeError();
      const result = {payload: data, query: params.get("q") ?? ""};
      if (afterWrite) setPage(result);
      else startTransition(() => setPage(result));
    } catch (reason) {
      if (!current()) return;
      setLoadError(readErrorMessage(reason, t(afterWrite ? "tx.refreshError" : "tx.loadError")));
      if (afterWrite) throw reason;
    }
  });
  const retry = useRetryFocus(() => void loadPage(undefined, "reload"), {
    active: isActive, loading: updating, pendingTarget: resultsRegion,
    target: loadError ? ".transactions-page .ui-ledger-state--error button" : resultsRegion,
  });
  const loadVisiblePage = useEffectEvent(() => {
    if (isActive || !payload) void loadPage();
  });
  useEffect(() => {loadVisiblePage();}, [filters, isActive]);
  const refresh = async () => {
    const view = viewRef.current;
    if (!view) return;
    // A write can outlive a filter change or the visit. Hidden ledgers refresh on return.
    const {tab, search} = parseRoute();
    const visible = tab === "transactions" && !view.closest("[inert]");
    await Promise.all([visible && loadPage(readTransactionFiltersFromUrl(search)), onChanged()]);
  };

  useEffect(() => {
    if (!openComposerToken) return;
    const key = newIdempotencyKey();
    setComposers((current) => current.manual ? current : {...current, manual: {key, date: newMovementDate}});
  }, [openComposerToken, newMovementDate]);
  const previous = useRef(composers);
  useLayoutEffect(() => {
    const closed = previous.current;
    previous.current = composers;
    const root = viewRef.current;
    if (!isActive || !root) return;
    if (closed.transfer && !transfer && !manual) {
      document.querySelector<HTMLButtonElement>(".transactions-tools__menu")?.focus({preventScroll: true});
    }
    const active = document.activeElement;
    if (closed.allocation && !allocation) {
      const row = root.querySelector(`[data-ledger-item-id="${closed.allocation.movement.id}"]`);
      if (active && active !== document.body && active.id !== "main-content" &&
          !(composers.status && row?.contains(active) && active.hasAttribute("data-transaction-allocate"))) return;
      const selector = ".ui-overflow-menu__trigger";
      const fallback = root.querySelector<HTMLElement>(".ui-statement-ledger__menu > .ui-overflow-menu__trigger") || document.getElementById("main-content");
      (row?.querySelector<HTMLElement>(selector) || fallback)?.focus({preventScroll: true});
    }
  }, [composers, isActive, allocation, manual, transfer]);

  const trackFocus = (event: FocusEvent<HTMLDivElement>) => {
    const id = event.target.closest<HTMLElement>("[data-ledger-item-id]")?.dataset.ledgerItemId;
    focusedRow.current = id && payload ? {id, index: payload.results.findIndex((item) => String(item.id) === id)} : null;
  };
  const trackBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof HTMLElement && next !== document.body && !event.currentTarget.contains(next)) focusedRow.current = null;
  };
  useLayoutEffect(() => {
    if (!isActive) focusedRow.current = null;
    const previous = focusedRow.current;
    if (!previous || !payload) return;
    const {results} = payload;
    const active = document.activeElement?.closest<HTMLElement>("[data-ledger-item-id]");
    if (active?.dataset.ledgerItemId === previous.id) {
      previous.index = results.findIndex((item) => String(item.id) === previous.id);
      return;
    }
    const next = results[Math.min(Math.max(previous.index, 0), results.length - 1)];
    const selector = next ? `[data-ledger-item-id="${next.id}"]` : ".ui-ledger-state--empty";
    viewRef.current?.querySelector<HTMLElement>(selector)?.focus({preventScroll: true});
  }, [payload, isActive]);

  return (
    <div ref={viewRef} onFocusCapture={trackFocus} onBlurCapture={trackBlur} className="view-stack transactions-page" aria-busy={updating} data-screen-ready={payload ? "true" : "false"}>
      {status ? <StatusBanner message={status} /> : null}
      <Activity mode={isActive ? "visible" : "hidden"}><MoneyAmountPrivacy value={privateAmounts}><TransactionComposers
        options={options}
        bootstrap={bootstrap}
        composers={composers}
        close={(editor, message) => setComposers((current) => current[editor] === composers[editor]
          ? {...current, [editor]: undefined, status: message ?? current.status}
          : current)}
        refresh={refresh}
      /></MoneyAmountPrivacy></Activity>
      <TransactionsLedgerSection
        payload={payload}
        bootstrap={bootstrap}
        privateAmounts={privateAmounts}
        isActive={isActive}
        filterState={filterState}
        refresh={refresh}
        updating={updating}
        loadError={loadError}
        onRetry={retry}
        onTransfer={() => setComposers({transfer: newIdempotencyKey()})}
        onManual={(draft) => {
          const key = newIdempotencyKey();
          setComposers((current) => ({...current, manual: {...draft, key}}));
        }}
        onAllocate={(movement) => setComposers({allocation: {movement, key: newIdempotencyKey()}})}
        onNewRule={onNewRule}
        onOpenSavedView={onOpenSavedView}
      />
    </div>
  );
}
