import {useCallback, useEffect, useLayoutEffect, useMemo, useState} from "react";
import {useLatestTask, useRequestScope} from "../../shared/hooks/useLatestRead";
import type {Category} from "../../shared/model/categories";
import {settingsApi} from "./api";

type Lookup = {id: number; categories: Category[] | null};

function useCategorySearchRoute(id: number | null | undefined, bootstrap: Category[]) {
  const requested = id && !bootstrap.some((category) => category.id === id) ? id : null;
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const request = useRequestScope();

  const retry = useCallback(async () => {
    setLookup(null);
    if (!requested) return;
    const current = request.begin();
    const result = await settingsApi.categories({cache: "no-store"}).catch(() => null);
    if (current()) setLookup({id: requested, categories: result?.categories ?? null});
  }, [requested, request]);

  useEffect(() => {
    void retry();
    return request.invalidate;
  }, [retry, request]);

  const result = lookup?.id === requested ? lookup.categories : undefined;
  const found = result?.some((category) => category.id === id);
  const categories = useMemo(() => {
    if (!result || !found) return bootstrap;
    const byId = new Map(bootstrap.map((category) => [category.id, category]));
    for (const category of result) byId.set(category.id, category);
    return [...byId.values()];
  }, [bootstrap, found, result]);

  if (id === undefined) return {categories, categoryId: null, status: "idle", retry};
  if (id && (!requested || found)) return {categories, categoryId: id, status: "resolved", retry};
  const status = !id || result ? "missing" : result === null ? "error" : "loading";
  return {categories, categoryId: null, status, retry};
}

export function useSettingsCategories(id: number | null | undefined, bootstrap: Category[], reload: () => Promise<void>) {
  const {categories, ...route} = useCategorySearchRoute(id, bootstrap);
  const [active, setActive] = useState(new Map<number, boolean>());
  const {loading, read} = useLatestTask();

  useLayoutEffect(() => {
    if (loading || !active.size) return;
    const pending = new Map(active);
    for (const category of categories) {
      if (pending.get(category.id) === category.active) pending.delete(category.id);
    }
    if (pending.size !== active.size) setActive(pending);
  }, [categories, active, loading]);

  // Only an activation command can change the flag. Older edits or favorite
  // responses may have been produced before the activation was committed.
  const refresh = (activation?: Category) => {
    if (!activation && !active.size) return reload();
    return read(async (current) => {
      if (typeof activation?.active === "boolean") setActive((flags) => new Map(flags).set(activation.id, activation.active));
      try {
        await reload();
      } finally {
        if (current()) {
          const fresh = await settingsApi.categories({cache: "no-store"});
          if (current()) setActive((flags) => new Map(fresh.categories
            .filter(({id}) => flags.has(id))
            .map(({id, active}) => [id, active])));
        }
      }
    });
  };

  const effective = useMemo(() => active.size
    ? categories.map((item) => active.has(item.id) ? {...item, active: active.get(item.id)!} : item)
    : categories, [categories, active]);
  return {...route, categories: effective, refresh};
}
