import {useDesktop} from "../../shared/hooks/useDesktop";
import {Activity, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {ListPlus} from "lucide-react";
import {prepareRuleForMovement} from "../../shared/lib/categoryRuleDraftHandoff";
import {OverflowMenuItem} from "../../ui/controls/OverflowMenu";
import {displayEuro} from "../../format";
import {toLedgerItem} from "../../shared/adapters/transactionLedgerItem";
import {useRowActions} from "../../shared/hooks/useAsyncAction";
import {errorMessage} from "../../shared/lib/errors";
import type {Transaction} from "../../shared/model/transactions";
import type {TransactionRowAction} from "../../ui/finance/transactionActions";
import type {BootstrapPayload} from "../../shared/model/bootstrap";
import {CategoryCombobox} from "../../ui/finance/CategoryCombobox";
import {LedgerFilterStrip} from "../../ui/finance/LedgerFilterStrip";
import {LedgerArchetype} from "../../ui/finance/LedgerArchetype";
import {LedgerHeader} from "../../ui/finance/LedgerHeader";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {AnimatedNumber} from "../../ui/finance/AnimatedNumber";
import {LedgerEmptyState, LedgerErrorState, LedgerLoadingState} from "../../ui/finance/LedgerStates";
import {LedgerPagination} from "../../ui/finance/LedgerPagination";
import {SelectionToolbar} from "../../ui/finance/SelectionToolbar";
import {StatementLedger} from "../../ui/finance/StatementLedger";
import {Button} from "../../ui/controls/Button";
import {TransactionTools} from "./TransactionTools";
import type {TransactionFilterKey} from "./transactionModel";
import type {TransactionListPayload} from "./types";
import {prepareLedgerFilters, type useTransactionFilters} from "./useTransactionFilters";
import {useTransactionSelection} from "./useTransactionSelection";
import {transactionsApi as api} from "./api";
import {canCategorize, toLedgerCapabilities} from "./ledgerAdapter";
import {TransactionAttachmentsDialog} from "./TransactionAttachmentsDialog";
import {t, useI18n} from "../../shared/i18n/catalog";

const noResults: Transaction[] = [];

export function TransactionsLedgerSection({
  payload, bootstrap, privateAmounts, isActive, filterState, refresh, updating, loadError, onRetry, onManual, onAllocate, onNewRule, onOpenSavedView, onTransfer,
}: {
  payload: TransactionListPayload | null;
  bootstrap: BootstrapPayload;
  privateAmounts: boolean;
  isActive: boolean;
  updating: boolean;
  onTransfer: () => void;
  onManual: (draft?: {editing: Transaction} | {repeat: Transaction}) => void;
  onAllocate: (movement: Transaction) => void;
  filterState: ReturnType<typeof useTransactionFilters>;
  refresh: () => Promise<void>;
  loadError: string;
  onRetry: () => void;
  onNewRule?: () => void;
  onOpenSavedView?: (search: URLSearchParams) => void;
}) {
  const {t: tr, locale} = useI18n();
  const {filters, query, changeFilter, clearFilters, setPage} = filterState;
  const {statisticsAttribution} = filters;
  const [attachments, setAttachments] = useState<Transaction | null>(null);
  if (!isActive && attachments) setAttachments(null);
  const results = payload?.results ?? noResults;
  const resultsRef = useRef<HTMLDivElement>(null);
  const [actionFeedback, setActionFeedback] = useState<{id: string; kind: "status" | "error"; message: string; detached?: boolean} | null>(null);
  const reportFailure = (id: string, message: string) => {
    // The row may still exist after the user closes its detail, especially during Undo.
    const detail = resultsRef.current?.querySelector(`[data-ledger-item-id="${id}"] .ui-statement-ledger__detail`);
    setActionFeedback({id, kind: "error", message, detached: !detail});
  };
  // Independent writes can finish out of order. Only the last one started owns Undo.
  const latestAction = useRef(0);
  const [pendingActionIds, runRowAction] = useRowActions<string>();
  const items = useMemo(() => results.map(toLedgerItem), [results, locale]);
  const byId = useMemo(() => new Map(results.map((item) => [String(item.id), item])), [results]);

  const onAction = (id: string, action: TransactionRowAction) => {
    const movement = byId.get(id);
    if (!movement) return;
    if (action === "edit") return onManual({editing: movement});
    if (action === "repeat") return onManual({repeat: movement});
    if (action === "allocate") return onAllocate(movement);

    void runRowAction(id, async () => {
      latestAction.current++;
      setActionFeedback(null);
      setUndo(null);
      const archive = action === "archive";
      try {
        await (archive ? api.archiveTransaction : api.reopenTransaction)(movement.id);
      } catch (error) {
        const fallback = t(archive ? "tx.archiveError" : "tx.reopenError");
        reportFailure(id, errorMessage(error, fallback));
        return;
      }
      setActionFeedback({id, kind: "status", message: t(archive ? "tx.archived" : "tx.reopened")});
      try {
        await refresh();
      } catch {
        reportFailure(id, t(archive ? "tx.archivedRefreshError" : "tx.reopenedRefreshError"));
      }
    });
  };

  const [undo, setUndo] = useState<{id: number; description: string; category: number | null; newCategory: number} | null>(null);
  useEffect(() => {
    if (!undo) return;
    const timeout = window.setTimeout(() => setUndo(null), 10000);
    return () => window.clearTimeout(timeout);
  }, [undo]);
  const recategorize = (id: number, category: number | null, previous?: Transaction) => {
    const key = String(id);
    void runRowAction(key, async () => {
      const actionId = ++latestAction.current;
      setActionFeedback(null);
      setUndo(null);
      try {
        await api.bulkCategory([id], category, previous ? previous.category?.id ?? null : undo?.newCategory);
      } catch (error) {
        reportFailure(key, errorMessage(error, t("tx.categoryChangeError")));
        return;
      }
      if (latestAction.current === actionId) setActionFeedback({id: key, kind: "status", message: t(previous ? "tx.categoryUpdated" : "tx.categoryUndone")});
      try {
        await refresh();
      } catch {
        reportFailure(key, t("tx.categorySavedRefreshError"));
      }
      return actionId;
    }).then((actionId) => {
      // Start the full undo window only after the row lock has been released.
      if (actionId !== latestAction.current || !previous || category === null) return;
      if (previous.category && (!previous.category.active || previous.category.merged_into)) return;
      setUndo({id, category: previous.category?.id ?? null, description: previous.description, newCategory: category});
    });
  };
  const categoryEditor = (id: string) => {
    const movement = byId.get(id);
    if (!movement || !canCategorize(movement)) return null;
    const categories = bootstrap.categories.filter((entry) => entry.kind === movement.kind && entry.active && !entry.merged_into);
    return <select className="transaction-category-select" value={movement.category?.id ?? ""}
      aria-label={tr("tx.categoryOf", {description: movement.description})} disabled={pendingActionIds.has(id) || updating}
      onChange={(event) => {
        const category = Number(event.currentTarget.value);
        if (category && category !== movement.category?.id) recategorize(movement.id, category, movement);
      }}>
      {!movement.category && <option value="" disabled>{tr("tx.uncategorized")}</option>}
      {movement.category && !categories.some(({id}) => id === movement.category?.id) &&
        <option value={movement.category.id} disabled>{movement.category.display_name}</option>}
      {categories.map((entry) => <option key={entry.id} value={entry.id}>{entry.display_name}</option>)}
    </select>;
  };
  const announcement = actionFeedback && (actionFeedback.detached || !byId.has(actionFeedback.id)) ? actionFeedback : null;
  const contextDetail = (id: string) => {
    const row = byId.get(id);
    const attribution = row?.statistics_attribution;
    if (statisticsAttribution === "income" && row?.attributed_income != null) {
      const contribution = tr("tx.inThisIncomeCat", {amount: displayEuro(row.attributed_income, privateAmounts)});
      return attribution
        ? `${tr("tx.appliedToOriginal", {amount: displayEuro(attribution.applied_amount, privateAmounts)})} · ${contribution}`
        : contribution;
    }
    if (!statisticsAttribution || !attribution) return;
    return [
      tr("tx.appliedToOriginal", {amount: displayEuro(attribution.applied_amount, privateAmounts)}),
      attribution.extra_income ? tr("tx.treatedAsIncome", {amount: displayEuro(attribution.extra_income, privateAmounts)}) : "",
    ].filter(Boolean).join(" · ");
  };
  const strip = useMemo(() => prepareLedgerFilters(filters, query, bootstrap, payload), [filters, query, bootstrap, payload, locale]);
  const chips = strip.activeFilters.filter((item) => item.key !== "query");
  const filterCount = new Set(chips.map(({key}) => key === "dateFrom" || key === "dateTo" ? "month" : key)).size;
  const selection = useTransactionSelection(results, filters, refresh);
  const {active: selectionMode, feedback, category, pending} = selection;
  const searching = Boolean(query.trim());
  const countBySearch = searching && !chips.length && !selectionMode;
  const paginated = items.length > 0 && (payload?.num_pages ?? 0) > 1;
  const showCount = searching || chips.length > 0 || (updating && !items.length);
  const resultCount = (short: boolean) => {
    if (!payload) return;
    if (loadError) return items.length ? tr("tx.previousResults") : "";
    if (updating) return tr(short ? "common.updatingApp" : "tx.updatingResults");
    const key = short ? (payload.count === 1 ? "tx.matchOne" : "tx.matchMany")
      : (payload.count === 1 ? "tx.resultsCountOne" : "tx.resultsCountMany");
    return tr(key, {count: payload.count});
  };
  const [anchorTop, setAnchorTop] = useState<number | null>(null);
  if (!isActive && anchorTop !== null) setAnchorTop(null);
  useLayoutEffect(() => {
    if (selectionMode || !feedback || anchorTop === null) return;
    const firstRow = resultsRef.current?.querySelector<HTMLElement>(".ui-statement-ledger__row");
    if (firstRow) {
      const {top, height} = firstRow.getBoundingClientRect();
      const delta = top - anchorTop;
      if (height > 0 && Math.abs(delta) > 1) window.scrollBy(0, delta);
    }
    setAnchorTop(null);
  }, [anchorTop, feedback, selectionMode]);
  const filterSlot = <LedgerFilterStrip<TransactionFilterKey>
    values={strip.values}
    options={strip.options}
    activeOnly
    activeFilters={chips}
    onClearRange={() => filterState.applyFilters({dateFrom: "", dateTo: ""})}
    detail={statisticsAttribution === "income" ? tr("tx.incomeAttributionDetail")
      : statisticsAttribution ? tr("tx.refundAttributionDetail") : undefined}
    locked={selectionMode}
    onChange={changeFilter}
    onRemoveFilter={(key) => changeFilter(key, key === "analytics" ? "all" : "")}
    onClear={clearFilters}
  />;
  const attribution = statisticsAttribution ? payload?.statistics_attribution : undefined;
  const attributedAmounts: Array<[string, number | undefined]> = attribution ? [
    [tr("tx.grossExpense"), attribution.gross_expense],
    [tr("tx.refundsApplied"), attribution.refunds_applied],
    [tr("stats.col.netExpense"), attribution.net_expense],
    [tr("tx.extraIncome"), attribution.extra_income || undefined],
    [tr("tx.attributedIncome"), attribution.income],
    [tr("stats.col.result"), attribution.analytical_result],
  ] : [];
  const desktop = useDesktop();
  const selectionSlot = <SelectionToolbar
    selectionMode={selectionMode}
    selectionAvailable={Boolean(payload?.count)}
    onToggleSelection={desktop ? undefined : selection.toggle}
    selectedCount={selection.selectedIds.length}
    actions={selection.actions}
    feedback={feedback}
  >
    {category !== undefined ? <div className="ui-selection-toolbar__bulk-control" role="group" aria-label={tr("tx.categorizeSelection")}>
      <CategoryCombobox
        autoFocus
        allowUncategorized={false}
        categories={bootstrap.categories.filter((item) => item.kind === selection.kind && item.active && !item.merged_into)
          .map((item) => ({id: item.id, label: item.display_name}))}
        value={category}
        onChange={selection.setCategory}
        ariaLabel={tr("tx.categoryForSelected")}
      />
      <Button variant="primary" aria-disabled={!category || pending || undefined} aria-busy={pending || undefined} onClick={(event) => {
        event.currentTarget.focus({preventScroll: true});
        if (category && !pending) {
          setAnchorTop(resultsRef.current?.querySelector<HTMLElement>(".ui-statement-ledger__row")?.getBoundingClientRect().top ?? null);
          void selection.applyCategory();
        }
      }}>{tr("tx.applyCategory")}</Button>
    </div> : null}
  </SelectionToolbar>;
  const ledger = (
    <>
      {/* For paginated results the pager already announces the range and total. */}
      {payload && <span className={showCount ? "transactions-results-count" : "sr-only"}
        data-transaction-count data-count-by-search={countBySearch || undefined}
        aria-live={paginated && !updating ? "off" : "polite"} aria-atomic="true" aria-hidden={Boolean(loadError) || undefined}>
        {resultCount(false)}
      </span>}
      {!payload && !loadError ? <LedgerLoadingState /> : null}
      {payload && !items.length && !loadError && !updating ? <LedgerEmptyState title={tr("tx.empty")} action={query && !chips.length ? {label: tr("stats.clearFilters"), onAction: clearFilters} : undefined} /> : null}
      {payload && items.length ? <StatementLedger
        items={items}
        privateAmounts={privateAmounts}
        pendingActionIds={pendingActionIds}
        actionFeedback={announcement ? null : actionFeedback}
        onAction={onAction}
        capabilitiesFor={({id}) => toLedgerCapabilities(byId.get(id)!)}
        onOpenAttachments={(id) => setAttachments(byId.get(id) ?? null)}
        contextDetailFor={({id}) => contextDetail(id)}
        categoryEditorFor={({id}) => categoryEditor(id)}
        supplementaryDetailFor={({id}) => {
          const movement = byId.get(id);
          if (!movement) return;
          const {kind, description, category, account} = movement;
          const canCreateRule = onNewRule && (kind === "expense" || kind === "income") && account.active
            && category?.active && !category.merged_into && description.trim() && canCategorize(movement);
          return <>
            {movement.notes && <p className="transaction-note">{movement.notes}</p>}
            {movement.tags?.length ? <span>{movement.tags.map((tag) => "#" + tag).join(" · ")}</span> : null}
            {canCreateRule && <OverflowMenuItem aria-label={tr("tx.createRuleFor", {description})}
              aria-disabled={pendingActionIds.has(id) || undefined} onClick={() => {
                if (pendingActionIds.has(id)) return;
                if (prepareRuleForMovement({kind, description, category: category.id, account: account.id})) onNewRule();
                else reportFailure(id, t("tx.createRuleError"));
              }}><ListPlus aria-hidden="true" />{tr("tx.createRuleButton")}</OverflowMenuItem>}
          </>;
        }}
        keepActionMenuOpen
        selectionMode={selectionMode}
        selectedIds={selection.selectedIds}
        onSelect={selection.select}
      /> : null}
      {loadError ? <LedgerErrorState message={items.length ? tr("tx.keepPrevious", {error: loadError}) : loadError} onRetry={onRetry} /> : null}
    </>
  );
  const pagination = payload && paginated ? <LedgerPagination
    page={payload.page}
    numPages={payload.num_pages}
    itemFrom={payload.count ? (payload.page - 1) * payload.page_size + 1 : 0}
    itemTo={Math.min(payload.page * payload.page_size, payload.count)}
    totalItems={payload.count}
    hasPrevious={payload.has_previous}
    hasNext={payload.has_next}
    onPrevious={() => setPage(Math.max(1, payload.page - 1))}
    onNext={() => setPage(Math.min(payload.num_pages, payload.page + 1))}
    onPageChange={setPage}
  /> : null;

  const summary = payload?.summary ?? {income: 0, expense: 0, net: 0, excluded: 0};
  const ledgerSummary = {
    ...summary,
    expense: -summary.expense,
    excluded: privateAmounts || summary.excluded !== 0 ? summary.excluded : undefined,
  };
  return <>
    <div className="sr-status" role="status" aria-atomic="true">
      {pendingActionIds.size ? tr("tx.updatingRow")
        : announcement?.kind === "status" ? announcement.message : null}
    </div>
    {undo && (!byId.has(String(undo.id)) || byId.get(String(undo.id))?.category?.id === undo.newCategory) &&
      <div className="transaction-notice transaction-notice--undo" role="status">
        <span>{tr("tx.categoryChangedNotice", {description: undo.description})}</span>
        <Button onClick={() => recategorize(undo.id, undo.category)}>{tr("common.undo")}</Button>
        <Button onClick={() => setUndo(null)} aria-label={tr("tx.closeNotice")}>{tr("common.close")}</Button>
      </div>}
    {announcement?.kind === "error" ? <div className="transaction-notice transaction-notice--error" role="alert">
      <span>{announcement.message}</span>
      <Button onClick={() => setActionFeedback(null)} aria-label={tr("tx.closeNotice")}>{tr("common.close")}</Button>
    </div> : announcement && !undo && <p className="transaction-notice">{announcement.message}</p>}
    {attachments && <TransactionAttachmentsDialog movement={attachments} onClose={() => setAttachments(null)} />}
    {/* The shared header must leave with the route, even while the ledger is being hidden. */}
    <LedgerArchetype
      header={<TransactionTools filterState={filterState} payload={payload} bootstrap={bootstrap} isActive={isActive}
        onOpenSavedView={onOpenSavedView} onAdd={() => onManual()} onTransfer={onTransfer} selection={selection} selectionSlot={selectionSlot}
        resultsRef={resultsRef} updating={updating} filterCount={filterCount}
        searchCount={countBySearch ? resultCount(true) : undefined}
        totals={payload ? <LedgerHeader summary={ledgerSummary} privateAmounts={privateAmounts} details={attribution ? <>
        {attributedAmounts.map(([label, amount]) => amount == null ? null : <span key={label}>
          {label} <MoneyAmount value={amount} privateAmounts={privateAmounts} label={label} />
        </span>)}
        {!privateAmounts && "savings_rate" in attribution ? <span>
          {tr("stats.savingsRate")} {attribution.savings_rate == null ? tr("common.unavailable") : <AnimatedNumber value={attribution.savings_rate} format={{maximumFractionDigits: 1}} suffix=" %" />}
        </span> : null}
        </> : undefined} /> : null}
      />}
      selection={selectionMode && <span className="sr-only">{tr("tx.selectionLockedFilters")}</span>}
      filterSlot={filterSlot}
      results={<Activity mode={isActive ? "visible" : "hidden"}>{ledger}</Activity>}
      resultsRef={resultsRef}
      pagination={pagination}
    />
  </>;
}
