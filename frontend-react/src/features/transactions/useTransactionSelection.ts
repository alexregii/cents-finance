import {useCallback, useState} from "react";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {errorMessage} from "../../shared/lib/errors";
import type {Transaction} from "../../shared/model/transactions";
import type {SelectionToolbarAction} from "../../ui/finance/SelectionToolbar";
import {transactionsApi as api} from "./api";
import {canCategorize as allowsCategory} from "./ledgerAdapter";
import type {TransactionUrlFilters} from "./transactionModel";
import {t} from "../../shared/i18n/catalog";

type Selection = {filters: TransactionUrlFilters; ids: number[]; category?: string};

function toggleId(items: Transaction[], ids: number[], id: number, shiftKey: boolean) {
  if (shiftKey && ids.length) {
    const start = items.findIndex((item) => item.id === ids[ids.length - 1]);
    const end = items.findIndex((item) => item.id === id);
    if (start >= 0 && end >= 0) {
      const range = items.slice(Math.min(start, end), Math.max(start, end) + 1);
      return [...new Set([...ids, ...range.map((item) => item.id)])];
    }
  }
  return ids.includes(id) ? ids.filter((selectedId) => selectedId !== id) : [...ids, id];
}

export function useTransactionSelection(items: Transaction[], filters: TransactionUrlFilters, refresh: () => Promise<void>) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [feedback, setFeedback] = useState<{kind: "status" | "error"; message: string} | null>(null);
  const [pending, runBulk, isPending] = useAsyncAction();
  const ids = selection?.ids ?? [];
  const selected = items.filter((item) => ids.includes(item.id));
  if (selection && selection.filters !== filters) setSelection(null);
  else if (selection && ids.length !== selected.length) {
    setSelection({...selection, ids: selected.map(({id}) => id), category: undefined});
  }
  const kind = selected[0]?.kind;
  const canCategorize = selected.length > 0 && selected.every((item) => allowsCategory(item) && item.kind === kind);
  const toggle = () => {
    if (isPending()) return;
    setFeedback(null);
    setSelection(selection ? null : {filters, ids: []});
  };
  const select = useCallback((id: string, shiftKey = false) => {
    if (isPending()) return;
    setSelection((current) => current && {...current, ids: toggleId(items, current.ids, Number(id), shiftKey), category: undefined});
  }, [items, isPending]);
  const setCategory = (category: string) => {
    if (!isPending()) setSelection((current) => current && {...current, category});
  };
  const actions: SelectionToolbarAction[] = [
    {
      id: "categorise",
      label: t("tx.categorize"),
      available: canCategorize,
      reason: t("tx.categorizeDisabledReason"),
      onAction: () => setCategory(selection?.category ?? ""),
    },
    {
      id: "export",
      label: t("common.export"),
      available: true,
      onAction: () => { window.location.href = `/exportar/excel/?transaction_ids=${ids.join(",")}`; },
    },
  ];

  const applyCategory = () => runBulk(async () => {
    if (!selection?.category || !canCategorize) return;
    setFeedback(null);
    try {
      await api.bulkCategory(ids, Number(selection.category));
    } catch (error) {
      setFeedback({kind: "error", message: errorMessage(error, t("tx.bulkCategoryError"))});
      return;
    }
    setFeedback({kind: "status", message: t(ids.length === 1 ? "tx.bulkCategoryOne" : "tx.bulkCategoryMany", {count: ids.length})});
    setSelection((current) => current === selection ? null : current);
    try {
      await refresh();
    } catch {
      setFeedback({kind: "error", message: t("tx.bulkCategoryRefreshError")});
    }
  });

  return {active: Boolean(selection), selectedIds: ids.map(String), kind, category: selection?.category, toggle, select, setCategory, actions, applyCategory, pending, feedback};
}
