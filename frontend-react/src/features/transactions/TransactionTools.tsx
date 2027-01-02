import {useDesktop} from "../../shared/hooks/useDesktop";
import {Activity, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject} from "react";
import {ArrowLeft, ArrowLeftRight, Bookmark, Ellipsis, ListChecks, Plus, Rows3, Search, SlidersHorizontal, X} from "lucide-react";
import {SectionTools, SectionToolsHost, SelectionHeader} from "../../shared/components/SectionTools";
import type {BootstrapPayload} from "../../shared/model/bootstrap";
import {Button, IconButton, TextButton} from "../../ui/controls/Button";
import {isComposing} from "../../ui/foundations/isComposing";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {SavedTransactionViewsPanel} from "./SavedTransactionViewsPanel";
import {TransactionFilterSheet} from "./TransactionFilterSheet";
import {buildTransactionParams, type TransactionUrlFilters} from "./transactionModel";
import type {TransactionListPayload} from "./types";
import type {useTransactionFilters} from "./useTransactionFilters";
import type {useTransactionSelection} from "./useTransactionSelection";
import {useI18n} from "../../shared/i18n/catalog";

type Sheet = "menu" | "totals" | "filters" | "views" | "actions";
type ScrollMark = {id?: string; top: number; page: number; criteria: string};

function firstVisibleRow(results: HTMLElement | null) {
  const inset = document.querySelector(".app-header")?.getBoundingClientRect().bottom ?? 0;
  return Array.from(results?.querySelectorAll<HTMLElement>("[data-ledger-item-id]") ?? [])
    .find((element) => element.getBoundingClientRect().top >= inset);
}

function searchScope(filters: TransactionUrlFilters) {
  return buildTransactionParams({...filters, query: "", page: 1}).toString();
}

export function TransactionTools({filterState, payload, bootstrap, isActive, onOpenSavedView, onAdd, onTransfer, selection,
  selectionSlot, totals, filterCount, searchCount, resultsRef, updating}: {
  filterState: ReturnType<typeof useTransactionFilters>;
  payload: TransactionListPayload | null;
  bootstrap: BootstrapPayload;
  isActive: boolean;
  onOpenSavedView?: (search: URLSearchParams) => void;
  onAdd: () => void;
  onTransfer: () => void;
  selection: ReturnType<typeof useTransactionSelection>;
  selectionSlot: ReactNode;
  totals: ReactNode;
  filterCount: number;
  searchCount?: string;
  resultsRef: RefObject<HTMLDivElement | null>;
  updating: boolean;
}) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const host = useContext(SectionToolsHost);
  const {query, filters, changeFilter, applyFilters, clearFilters} = filterState;
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const close = () => setSheet(null);
  const [finding, setFinding] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const beforeSearch = useRef<ScrollMark | null>(null);
  const pendingScroll = useRef<"top" | "restore" | null>(null);
  const previous = useRef({selecting: selection.active, query: filters.query, payload});
  const visibleSearch = finding || Boolean(query);
  const returnToSearch = useRef(false);
  if (!selection.active && sheet === "actions") close();

  const rememberPosition = () => {
    if (beforeSearch.current) return;
    const first = firstVisibleRow(resultsRef.current);
    beforeSearch.current = {id: first?.dataset.ledgerItemId, top: first?.getBoundingClientRect().top ?? 0,
      page: filters.page, criteria: searchScope(filters)};
  };
  const endSearch = () => {
    setFinding(false);
    if (query || filters.query) {
      if (applyFilters({query: "", page: beforeSearch.current?.page ?? 1})) pendingScroll.current = "restore";
      else beforeSearch.current = null;
    } else beforeSearch.current = null;
    returnToSearch.current = true;
  };

  useLayoutEffect(() => {
    if (!isActive) return;
    if (finding) search.current?.focus({preventScroll: true});
    if (returnToSearch.current && !visibleSearch) {
      returnToSearch.current = false;
      const button = findButton.current;
      (button?.getClientRects().length ? button : search.current)?.focus({preventScroll: true});
    }
  }, [finding, isActive, visibleSearch]);

  useLayoutEffect(() => {
    const prev = previous.current;
    previous.current = {selecting: selection.active, query: filters.query, payload: updating ? prev.payload : payload};
    if (!isActive) return;
    if (!prev.selecting && selection.active) {
      firstVisibleRow(resultsRef.current)?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus({preventScroll: true});
    }
    if (prev.selecting && !selection.active) menuButton.current?.focus({preventScroll: true});
    // A previous page and row only belong to the criteria the search started from.
    if (beforeSearch.current && beforeSearch.current.criteria !== searchScope(filters)) beforeSearch.current = null;
    if (prev.query !== filters.query) pendingScroll.current = filters.query ? "top" : "restore";
    if (prev.payload === payload || !pendingScroll.current || updating) return;
    const mark = pendingScroll.current === "restore" && beforeSearch.current;
    if (mark) {
      const row = resultsRef.current?.querySelector<HTMLElement>(`[data-ledger-item-id="${mark.id}"]`);
      if (row && row.getBoundingClientRect().height > 0) window.scrollBy({top: row.getBoundingClientRect().top - mark.top, behavior: "instant"});
      beforeSearch.current = null;
    } else if (window.scrollY > 0) {
      window.scrollTo({top: 0, behavior: "instant"});
    }
    pendingScroll.current = null;
  }, [filters, isActive, payload, selection.active, updating, resultsRef]);

  const open = (next: Sheet) => {
    setFinding(false);
    setSheet(next);
  };
  return <>
    <SectionTools active={isActive}>
      {selection.active ? <SelectionHeader count={selection.selectedIds.length} pending={selection.pending}
        onCancel={selection.toggle} onActions={() => open("actions")} /> :
        <div className="transactions-tools" data-finding={visibleSearch || undefined}>
          {searchCount && <span className="transactions-tools__count" aria-hidden="true">{searchCount}</span>}
          <IconButton className="transactions-tools__open" ref={findButton} aria-label={t("tx.searchMovements")}
            onClick={() => {rememberPosition(); setFinding(true);}}><Search aria-hidden="true" /></IconButton>
          <div className="transactions-tools__find" role="search">
            <IconButton className="transactions-tools__back" aria-label={t("tx.closeSearch")} onClick={endSearch}><ArrowLeft aria-hidden="true" /></IconButton>
            <label>
              <Search aria-hidden="true" />
              <input id="transactions-query" ref={search} type="search" autoComplete="off" enterKeyHint="search" aria-label={t("tx.searchLabel")}
                placeholder={t("tx.searchPlaceholder")} value={query}
                onChange={(event) => {
                  rememberPosition();
                  changeFilter("query", event.currentTarget.value);
                }}
                onKeyDown={(event) => {
                  if (isComposing(event.nativeEvent)) return;
                  if (event.key === "Escape") {event.preventDefault(); event.stopPropagation(); endSearch();}
                  if (event.key === "Enter") event.currentTarget.blur();
                }} />
              {query && <IconButton aria-label={t("tx.clearSearch")} onClick={endSearch}><X aria-hidden="true" /></IconButton>}
            </label>
          </div>
          <IconButton className="transactions-tools__filters" aria-label={filterCount ? t(filterCount === 1 ? "tx.filtersAppliedOne" : "tx.filtersAppliedMany", {count: filterCount}) : t("tx.filters")}
            aria-haspopup="dialog" aria-expanded={desktop ? sheet === "filters" : undefined} data-filtered={filterCount > 0 || undefined}
            onClick={event => {
              event.currentTarget.focus({preventScroll: true});
              if (sheet === "filters") close(); else open("filters");
            }}>
            <SlidersHorizontal aria-hidden="true" />
          </IconButton>
          <div className="transactions-tools__desktop">
            <TextButton disabled={!payload} aria-label={t("tx.viewTotals")} aria-haspopup="dialog"
              aria-expanded={desktop ? sheet === "totals" : undefined} onClick={event => {
                event.currentTarget.focus({preventScroll: true});
                if (sheet === "totals") close(); else open("totals");
              }}>
              <Rows3 aria-hidden="true" />{t("tx.totalsShort")}
            </TextButton>
            <TextButton aria-label={t("tx.savedViews")} aria-expanded={sheet === "views"} aria-haspopup="dialog" onClick={event => {
              event.currentTarget.focus({preventScroll: true});
              if (sheet === "views") close(); else open("views");
            }}>
              <Bookmark aria-hidden="true" />{t("tx.viewsShort")}
            </TextButton>
          </div>
          <IconButton id="transactions-menu-trigger" className="transactions-tools__menu" ref={menuButton} aria-label={t("tx.moreOptions")}
            aria-haspopup="dialog" aria-expanded={sheet === "menu"}
            onClick={event => {event.currentTarget.focus({preventScroll: true}); open("menu");}}><Ellipsis aria-hidden="true" /></IconButton>
        </div>}
    </SectionTools>
    <Activity mode={isActive ? "visible" : "hidden"}>
      {sheet === "menu" && <ActionSheet title={t("nav.transactions")} className="transactions-menu" onClose={close}>
        <div className="ui-sheet__menu">
          <Button disabled={!payload?.count} onClick={() => {close(); selection.toggle();}}><ListChecks aria-hidden="true" />{t("tx.select")}</Button>
          <Button variant="secondary" className="transactions-page__transfer-trigger" onClick={() => {close(); onTransfer();}}>
            <ArrowLeftRight aria-hidden="true" />{t("tx.registerTransfer")}
          </Button>
          <Button variant="secondary" className="transactions-tools__add" onClick={() => {close(); onAdd();}}><Plus aria-hidden="true" />{t("nav.addMovement")}</Button>
          <Button className="transactions-tools__compact" onClick={() => open("views")}><Bookmark aria-hidden="true" />{t("tx.savedViews")}</Button>
          <Button className="transactions-tools__compact" disabled={!payload} onClick={() => open("totals")}><Rows3 aria-hidden="true" />{t("tx.viewTotals")}</Button>
          {host && <Button onClick={() => {close(); host.openCommandPalette();}}><Search aria-hidden="true" />{t("nav.searchAllApp")}</Button>}
        </div>
      </ActionSheet>}
      {sheet === "filters" && <TransactionFilterSheet inline={desktop} initial={{...filters, query}} bootstrap={bootstrap} payload={payload}
        onApply={(criteria) => {
          if (applyFilters(criteria)) pendingScroll.current = "top";
          close();
        }}
        onClear={() => {clearFilters(); close();}} onClose={close} />}
      {sheet === "totals" && <ActionSheet inline={desktop} title={t("tx.viewTotals")} className="transactions-totals" onClose={close}>
        <span>{t((payload?.count ?? 0) === 1 ? "accounts.movementOne" : "accounts.movementMany", {count: payload?.count ?? 0})}</span>
        {totals}
      </ActionSheet>}
      {sheet === "actions" && selection.active && <ActionSheet title={t("common.actions")} onClose={close}>
        {selectionSlot}
      </ActionSheet>}
      <SavedTransactionViewsPanel filters={{...filters, query, statisticsAttribution: query.trim() ? "" : filters.statisticsAttribution}}
        bootstrap={bootstrap} isActive={isActive} onOpenView={onOpenSavedView} open={sheet === "views"} onClose={close} />
    </Activity>
    {selection.feedback && sheet !== "actions" && <div role="region" aria-label={t("tx.selectionRegion")}>
      <p className="transaction-notice" role={selection.feedback.kind === "error" ? "alert" : "status"}>{selection.feedback.message}</p>
    </div>}
  </>;
}
