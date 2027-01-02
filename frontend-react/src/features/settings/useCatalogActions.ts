import {useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject} from "react";
import {useAsyncAction, useNamedAction, useRowActions} from "../../shared/hooks/useAsyncAction";
import {t} from "../../shared/i18n/catalog";
import type {Category} from "../../shared/model/categories";
import {settingsApi as api} from "./api";
import {buildCategoryOrderPayload, reorderSiblingCategories, type CatalogFilters} from "./catalogModel";
import type {Feedback} from "./CatalogFeedback";

type Preview = {id: number; name: string; impact: Record<string, unknown>; error?: string};
type Drag = {id: number; target?: {id: number; position: "before" | "after"}};
type Menu = {id: number; filters: CatalogFilters; placement: "top" | "bottom"; maxHeight: number};
type Tree = RefObject<HTMLElement | null>;
type Removal = {trigger: HTMLButtonElement; filters: CatalogFilters; finish: () => void};

function visibleBounds(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);
  const bounds = element?.getBoundingClientRect();
  return element && bounds?.height && getComputedStyle(element).display !== "none" ? bounds : null;
}

function useCatalogMenu(tree: Tree, filters: CatalogFilters, visibleIds: Set<number>) {
  const [menu, setMenu] = useState<Menu | null>(null);
  const setOpen = (id: number, open: boolean) => {
    if (open) setMenu({id, filters, placement: "bottom", maxHeight: window.innerHeight});
    else setMenu((current) => current?.id === id ? null : current);
  };

  useLayoutEffect(() => {
    if (!menu) return;
    const root = tree.current?.querySelector<HTMLElement>(".ui-overflow-menu.is-open");
    const trigger = root?.querySelector<HTMLButtonElement>(".ui-overflow-menu__trigger");
    const panel = root?.querySelector<HTMLElement>(".ui-overflow-menu__panel");
    const close = () => {
      setMenu(null);
      if (document.activeElement instanceof HTMLElement && root?.contains(document.activeElement)) document.activeElement.blur();
    };
    if (menu.filters !== filters || !visibleIds.has(menu.id) || !trigger || !panel) return close();
    // A partially visible item can keep focus below the menu edge in Firefox.
    // Scroll only the menu so the trigger stays put for Escape.
    const reveal = (event: FocusEvent) => {
      const item = event.target;
      if (!(item instanceof HTMLElement) || item === panel || !item.matches(":focus-visible")) return;
      const bounds = panel.getBoundingClientRect();
      const row = item.getBoundingClientRect();
      if (row.top < bounds.top + 4) panel.scrollTop += row.top - bounds.top - 4;
      else if (row.bottom > bounds.bottom - 4) panel.scrollTop += row.bottom - bounds.bottom + 4;
    };
    const measure = () => {
      const rect = trigger.getBoundingClientRect();
      const bottom = visibleBounds(".bottom-nav")?.top ?? window.innerHeight;
      const top = visibleBounds(".app-header")?.bottom ?? 0;
      if (rect.top < top || rect.bottom > bottom) return close();
      const below = Math.max(0, bottom - rect.bottom - 4);
      const above = Math.max(0, rect.top - top - 4);
      const placement = panel.scrollHeight <= below || below >= above ? "bottom" : "top";
      const maxHeight = placement === "bottom" ? below : above;
      if (placement !== menu.placement || maxHeight !== menu.maxHeight) {
        setMenu((current) => current === menu ? {...menu, placement, maxHeight} : current);
      }
    };
    measure();
    panel.addEventListener("focusin", reveal);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      panel.removeEventListener("focusin", reveal);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [menu, tree, filters, visibleIds]);

  return {actionMenu: menu, setActionMenuOpen: setOpen};
}

function reactivationAnchor(tree: HTMLElement, trigger: HTMLButtonElement) {
  const rows = Array.from(tree.querySelectorAll<HTMLElement>(".catalog-row"));
  const index = rows.findIndex((row) => row.contains(trigger));
  const survivor = [rows[index + 1], rows[index - 1]].find((row) => {
    const bounds = row?.getBoundingClientRect();
    return bounds && bounds.top >= 0 && bounds.bottom <= window.innerHeight;
  });
  const anchor = survivor ?? tree;
  const destination = survivor?.querySelector<HTMLButtonElement>(".ui-overflow-menu__trigger") ?? tree;
  const top = anchor.getBoundingClientRect().top;
  const {scrollY} = window;
  const {scrollTop} = tree;
  return (restoreFocus: boolean) => {
    if (!anchor.isConnected || Math.abs(window.scrollY - scrollY) > 1 || tree.scrollTop !== scrollTop) return;
    const delta = anchor.getBoundingClientRect().top - top;
    if (delta) window.scrollBy(0, delta);
    if (restoreFocus && document.activeElement === document.body) destination.focus({preventScroll: true});
  };
}

type Params = {
  categories: Category[];
  visibleIds: Set<number>;
  filters: CatalogFilters;
  tree: Tree;
  onRefresh: (activation?: Category) => Promise<void>;
  setOrder: (next: Category[]) => void;
};

export function useCatalogActions({categories, visibleIds, filters, tree, onRefresh, setOrder}: Params) {
  const menu = useCatalogMenu(tree, filters, visibleIds);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const draggedId = drag?.id;
  const [orderSaving, saveOrder] = useAsyncAction();
  const [reactivatingId, runReactivation] = useNamedAction<number | null>(null);
  const [rowSaving, saveRow] = useRowActions<number>();
  const [deactivationSaving, deactivate, isDeactivating] = useAsyncAction();
  const [rowFeedback, setRowFeedback] = useState<Record<number, Feedback | undefined>>({});
  // A sibling can move this row. Showing the whole catalog again should not animate it.
  const rowLayout = useMemo(() => ({visibleIds, rowFeedback, preview}), [visibleIds, rowFeedback, preview]);
  const [catalogFeedback, report] = useState<Feedback | null>(null);
  const removals = useRef(new Map<number, Removal>());
  const row = (id: number, value?: Feedback) => setRowFeedback((current) => ({...current, [id]: value}));
  const status = (message: string) => report({kind: "status", message});
  const error = (message: string) => report({kind: "error", message});
  const refresh = async (message: string, activation?: Category) => {
    try {await onRefresh(activation);} catch {error(message);}
  };

  useEffect(() => {
    if (draggedId === undefined) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setDrag(null);
      status(t("settings.cat.reorderCancelled"));
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [draggedId]);

  useLayoutEffect(() => {
    if (preview && !visibleIds.has(preview.id)) setPreview(null);
    for (const [id, removal] of removals.current) {
      if (removal.filters === filters && removal.trigger.isConnected && rowSaving.has(id)) continue;
      removals.current.delete(id);
      if (removal.filters === filters && !removal.trigger.isConnected) removal.finish();
    }
  }, [preview, visibleIds, filters, rowSaving]);

  const moveTo = (source: number, target: number, after = false) => saveOrder(async () => {
    setDrag(null);
    const outcome = reorderSiblingCategories(categories, source, target, after);
    if (!outcome.ok) {
      if (outcome.reason === "cross_level") error(t("settings.cat.errCrossLevel"));
      if (outcome.reason === "cross_favorite") error(t("settings.cat.errCrossFavorite"));
      return;
    }
    report(null);
    setOrder(outcome.categories);
    try {
      await api.categoryOrder(buildCategoryOrderPayload(outcome.categories));
    } catch {
      setOrder(categories);
      error(t("settings.cat.errSaveOrder"));
      return;
    }
    status(t("settings.cat.orderSaved"));
    await refresh(t("settings.cat.errRefreshOrder"));
  });

  const toggleFavorite = ({id, is_favorite}: Category, trigger: HTMLButtonElement) => saveRow(id, async () => {
    trigger.focus({preventScroll: true});
    report(null);
    row(id);
    const response = await api.updateCategory(id, {is_favorite: !is_favorite}).catch(() => null);
    if (!response) return row(id, {kind: "error", message: t("settings.cat.errFav")});
    const message = t(is_favorite ? "settings.cat.favRemoved" : "settings.cat.favAdded");
    if (filters.filter === "favorite" && is_favorite) {
      removals.current.set(id, {trigger, filters, finish: () => {
        row(id);
        report((current) => ({kind: "status", message: [current?.message, message].filter(Boolean).join(" ")}));
        if (document.activeElement === document.body) tree.current?.focus({preventScroll: true});
      }});
    }
    row(id, {kind: "status", message});
    try {
      await onRefresh();
    } catch {
      removals.current.delete(id);
      row(id, {kind: "error", message: t("settings.cat.errRefreshUpdated")});
    }
  });

  const previewDeactivation = async ({id, name}: Category, control: HTMLButtonElement) => {
    const trigger = control.closest(".ui-overflow-menu")?.querySelector<HTMLButtonElement>(".ui-overflow-menu__trigger");
    control.focus({preventScroll: true});
    report(null);
    row(id);
    const result = await api.previewDeactivateCategory(id).catch(() => null);
    if (!control.isConnected || document.activeElement !== control) return;
    if (result) setPreview({id, name, impact: result.impact});
    else row(id, {kind: "error", message: t("settings.cat.errPreviewDeactivate")});
    menu.setActionMenuOpen(id, false);
    trigger?.focus({preventScroll: true});
  };

  const confirmDeactivation = () => deactivate(async () => {
    if (!preview) return;
    const origin = document.activeElement;
    if (preview.error) setPreview({...preview, error: undefined});
    const response = await api.deactivateCategory(preview.id).catch(() => null);
    if (!response) {
      setPreview((current) => current?.id === preview.id
        ? {...current, error: t("settings.cat.errDeactivate")} : current);
      return;
    }
    if (origin === document.activeElement && tree.current?.contains(origin)) tree.current.focus({preventScroll: true});
    setPreview(null);
    status(t("settings.cat.deactivated"));
    await refresh(t("settings.cat.errRefreshDeactivated"), response.category);
  });

  const reactivate = ({id, is_favorite}: Category, trigger: HTMLButtonElement) => saveRow(id, () => runReactivation(id, async () => {
    const restore = filters.filter === "inactive" && tree.current ? reactivationAnchor(tree.current, trigger) : null;
    row(id);
    report(null);
    const response = await api.updateCategory(id, {active: true, is_favorite}).catch(() => null);
    if (!response) return row(id, {kind: "error", message: t("settings.cat.errReactivate")});
    if (restore) {
      const focused = document.activeElement === trigger;
      removals.current.set(id, {trigger, filters, finish: () => restore(focused)});
    }
    status(t("settings.cat.reactivated"));
    await refresh(t("settings.cat.errRefreshReactivated"), response.category);
  }));

  return {
    ...menu, preview, deactivationSaving, drag, setDrag, orderSaving, reactivatingId, rowSaving,
    rowLayout, rowFeedback, catalogFeedback, moveTo, toggleFavorite, previewDeactivation, confirmDeactivation, reactivate,
    cancelDeactivation: () => {if (!isDeactivating()) setPreview(null);},
  };
}
