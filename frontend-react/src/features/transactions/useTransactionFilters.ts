import {useEffect, useEffectEvent, useMemo, useState} from "react";
import {ensureCurrentHistoryEntryId, historyEntryId, navigateRoute, useRouteKey} from "../../shared/lib/navigation";
import {formatDate, formatMonth} from "../../format";
import type {BootstrapPayload} from "../../shared/model/bootstrap";
import type {LedgerActiveFilter, LedgerFilterField} from "../../ui/finance/LedgerFilterStrip";
import type {TransactionListPayload} from "./types";
import type {Category} from "../../shared/model/categories";
import {
  availableAttribution, buildTransactionParams, categoryFamilyTokens, emptyTransactionFilters, readTransactionFiltersFromUrl,
  type TransactionFilterKey, type TransactionUrlFilters,
} from "./transactionModel";
import {t} from "../../shared/i18n/catalog";

export function useTransactionFilters({isActive, routeKey, categories}: {
  isActive: boolean;
  routeKey?: string;
  categories: readonly Category[];
}) {
  const url = new URL(useRouteKey(routeKey));
  url.searchParams.delete("__appEntry");
  const search = url.search;
  const filters = useMemo(() => readTransactionFiltersFromUrl(new URLSearchParams(search)), [search]);

  // Another local filter may replace the URL while the user is typing.
  // Leaving the screen or replacing the query supersedes the pending edit.
  const [typing, setTyping] = useState<{entry: string; from: string; value: string} | null>(null);
  const draft = isActive && typing?.entry === historyEntryId() && typing.from === filters.query ? typing : null;
  if (typing && !draft) setTyping(null);
  const query = draft?.value ?? filters.query;

  function apply(patch: Partial<TransactionUrlFilters>, paging = false) {
    if (!isActive) return;
    // The period control can change several fields in one event. Read the
    // last committed URL each time so later changes include earlier ones.
    const current = readTransactionFiltersFromUrl();
    const next = {...current, page: 1, ...patch};
    if (!paging && next.statisticsAttribution && availableAttribution(next, categories) !== next.statisticsAttribution) {
      next.statisticsAttribution = "";
    }
    const search = buildTransactionParams(next, {compact: true, forRoute: true});
    if (search.toString() === buildTransactionParams(current, {compact: true, forRoute: true}).toString()) return false;
    navigateRoute({tab: "transactions", search, history: "replace"});
    return true;
  }

  const submitQuery = useEffectEvent(() => {
    if (!draft || draft.entry !== historyEntryId()) return;
    setTyping(null);
    apply({query: draft.value});
  });
  useEffect(() => {
    if (!draft) return;
    const timer = window.setTimeout(submitQuery, 250);
    return () => window.clearTimeout(timer);
  }, [draft]);

  const changeFilter = (key: TransactionFilterKey, value: string) => {
    if (key === "query") {
      setTyping(value === filters.query ? null : {entry: ensureCurrentHistoryEntryId(), from: filters.query, value});
      return;
    }
    if (key === "refundDate") return apply({statisticsAttribution: value ? availableAttribution({...filters, query}, categories) : ""});
    if (key === "category") {
      const family = value.startsWith("family:");
      return apply({category: family ? "" : value, categoryFamily: family ? value.slice("family:".length) : ""});
    }
    if ((filters[key] ?? "") !== value) apply({[key]: value});
  };
  const clearFilters = () => {
    setTyping(null);
    apply({...emptyTransactionFilters, hasAttachment: ""});
  };
  const setPage = (page: number) => apply({page}, true);
  const applyFilters = (criteria: Partial<TransactionUrlFilters>) => {
    setTyping(null);
    return apply({...criteria, query: criteria.query ?? query});
  };
  return {filters, query, setPage, changeFilter, clearFilters, applyFilters};
}

export function prepareLedgerFilters(filters: TransactionUrlFilters, query: string, bootstrap: BootstrapPayload, payload: TransactionListPayload | null) {
  const {month, dateFrom, dateTo, kind, account, category, source, analytics, categoryFamily, exactDescription = "", statisticsAttribution} = filters;
  const categoryValue = categoryFamily ? `family:${categoryFamily}` : category;
  const values = {query, month, dateFrom, dateTo, kind, account, category: categoryValue, source, analytics};
  const categoryOptions = [
    {value: "family:uncategorized", label: t("tx.uncategorized")},
    ...bootstrap.categories.map((item) => ({
      value: item.parent_id == null && (statisticsAttribution === "purchase" || String(item.id) === categoryFamily)
        ? `family:${item.id}` : String(item.id),
      label: item.parent_id == null ? t("tx.andSubcategories", {name: item.display_name}) : item.display_name,
    })),
  ];
  const direct = statisticsAttribution === "purchase" && bootstrap.categories.find((item) => String(item.id) === category && item.parent_id == null);
  if (direct) categoryOptions.unshift({value: category, label: t("tx.noSubcategory", {name: direct.display_name})});
  const categoryName = (id: string) => bootstrap.categories.find((item) => String(item.id) === id)?.display_name || `#${id}`;
  const familyLabel = categoryFamilyTokens(categoryFamily).map((token) =>
    token === "uncategorized" ? t("tx.uncategorized") : t("tx.andSubcategories", {name: categoryName(token)})
  ).join(", ");
  const categoryLabel = categoryFamily ? [category && categoryName(category), familyLabel].filter(Boolean).join(" · ")
    : categoryOptions.find(({value}) => value === category)?.label || (category ? categoryName(category) : "");
  if (categoryValue && !categoryOptions.some(({value}) => value === categoryValue)) {
    categoryOptions.unshift({value: categoryValue, label: categoryLabel});
  }
  const options = {
    kinds: payload?.filters.kinds || [],
    accounts: bootstrap.accounts.map((item) => ({value: String(item.id), label: item.name})),
    categories: categoryOptions,
    sources: payload?.filters.sources || [],
  };
  const mode = statisticsAttribution || availableAttribution({...filters, query}, bootstrap.categories);
  const refundLabel = t(mode === "income" ? "tx.refundExcessIncome" : "tx.refundPurchaseDate");
  const fields: LedgerFilterField<TransactionFilterKey>[] = [
    {key: "exactDescription", label: t("tx.exactConcept"), value: exactDescription},
    {key: "refundDate", label: t("stats.refunds"), value: statisticsAttribution, options: [
      {value: "", label: t("tx.refundTxDate")},
      {value: mode || "purchase", label: refundLabel, disabled: !mode},
    ]},
  ];
  const activeFilters: LedgerActiveFilter<TransactionFilterKey>[] = [
    query ? {key: "query", label: t("tx.searchLabel"), value: query} : null,
    month ? {key: "month", label: t("stats.col.month"), value: formatMonth(month).replace(/^./, (letter) => letter.toUpperCase())} : null,
    dateFrom ? {key: "dateFrom", label: t("stats.from"), value: formatDate(dateFrom)} : null,
    dateTo ? {key: "dateTo", label: t("stats.to"), value: formatDate(dateTo)} : null,
    kind ? {key: "kind", label: t("tx.type"), value: options.kinds.find((item) => item.value === kind)?.label || kind} : null,
    account ? {key: "account", label: t("dashboard.activationStepAccount"), value: options.accounts.find((item) => item.value === account)?.label || account} : null,
    categoryValue ? {key: "category", label: t("tx.categoryLabel"), value: categoryLabel} : null,
    exactDescription.trim() ? {key: "exactDescription", label: t("tx.exactConcept"), value: exactDescription.trim()} : null,
    filters.hasAttachment ? {key: "hasAttachment", label: t("tx.attachmentsFilter"), value: t("tx.onlyWithReceipt")} : null,
    source ? {key: "source", label: t("tx.source"), value: options.sources.find((item) => item.value === source)?.label || source} : null,
    analytics !== "all" ? {key: "analytics", label: t("tx.basisShort"), value: t(analytics === "included" ? "tx.analyticsOnly" : "tx.excludedOnly")} : null,
    statisticsAttribution ? {key: "refundDate", label: t("stats.refunds"), value: refundLabel} : null,
  ].filter((item): item is LedgerActiveFilter<TransactionFilterKey> => item !== null);

  return {values, options, fields, activeFilters};
}
