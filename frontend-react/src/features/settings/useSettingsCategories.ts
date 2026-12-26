import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {useLatestTask} from "../../shared/hooks/useLatestRead";
import type {Category} from "../../shared/model/categories";
import {settingsApi} from "./api";

export function useSettingsCategories(id: number | null | undefined, bootstrap: Category[], reload: () => Promise<void>) {
  const requested = id && !bootstrap.some((category) => category.id === id) ? id : null;
  const [catalog, setCatalog] = useState<{source: Category[]; rows: Category[]; complete: boolean}>();
  const [failed, setFailed] = useState(false);
  const {loading, read, cancel} = useLatestTask();
  const latest = useRef(bootstrap);
  const refreshing = useRef<Promise<void> | null>(null);
  useLayoutEffect(() => { latest.current = bootstrap; }, [bootstrap]);

  const fetchCatalog = useCallback(async (current: () => boolean) => {
    const source = latest.current;
    setFailed(false);
    try {
      const result = await settingsApi.categories({cache: "no-store"});
      if (current()) setCatalog({source, rows: result.categories, complete: true});
    } catch (reason) {
      if (current()) {
        setFailed(true);
        throw reason;
      }
    }
  }, []);
  const retry = useCallback(() => read(fetchCatalog).catch(() => undefined), [read, fetchCatalog]);

  useEffect(() => {
    // A write can add or remove this deep link's row from bootstrap. Only
    // cancel lookups owned by the route, never the write's full catalog read.
    if (!requested || refreshing.current) return;
    void retry();
    return () => { if (!refreshing.current) cancel(); };
  }, [requested, retry, cancel]);

  // A full read supersedes the bootstrap it started with. A newer bootstrap
  // owns active rows but still omits inactive ones.
  const categories = useMemo(() => {
    if (!catalog) return bootstrap;
    const byId = new Map(bootstrap.map((category) => [category.id, category]));
    for (const item of catalog.rows) {
      if (catalog.source === bootstrap || (!item.active && !byId.has(item.id))) byId.set(item.id, item);
    }
    return [...byId.values()];
  }, [bootstrap, catalog]);

  const refresh = (activation?: Category) => {
    if (!activation && !catalog && !loading) return reload();
    // Only an activation command can change the flag before the next read.
    if (activation) setCatalog((previous) => ({
      source: bootstrap, complete: previous?.complete ?? false,
      rows: [...(previous?.source === bootstrap ? previous.rows : categories).filter((item) => item.id !== activation.id), activation],
    }));
    const pending = read(async (current) => {
      try {
        await reload();
      } finally {
        if (current()) await fetchCatalog(current);
      }
    });
    refreshing.current = pending;
    return pending.finally(() => {
      if (refreshing.current === pending) refreshing.current = null;
    });
  };

  const found = id && categories.some((category) => category.id === id);
  const status = id === undefined ? "idle" : found ? "resolved" : !id ? "missing"
    : failed ? "error" : loading || !catalog ? "loading" : "missing";
  return {
    categories, categoryId: found ? id : null, status, refresh, retry,
    loadAll: loading || catalog?.complete || failed ? undefined : retry,
    catalogError: failed && !requested,
    catalogLoading: loading && !catalog?.complete,
  };
}
