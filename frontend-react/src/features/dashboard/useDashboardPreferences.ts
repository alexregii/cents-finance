import {useMemo, useState, useSyncExternalStore, type SetStateAction} from "react";
import {dashboardApi as api} from "./api";
import type {BootstrapPayload} from "../../shared/model/bootstrap";
import type {DashboardDensity, DashboardPreferences} from "../../shared/model/dashboard";
import {previewCount} from "./widgets/RecentMovements";
import {defaultDashboardPreferences, dashboardData, dashboardWidgetOrder, dashboardWidgetMoveTarget, canMoveDashboardWidget, isDashboardWidgetVisible} from "./dashboardModel";
import {t} from "../../shared/i18n/catalog";

// Navigation unmounts Resumen but retains the same bootstrap. Keep edits and
// their write order only for that snapshot, never across sessions or reloads.
const edits = new WeakMap<BootstrapPayload, ReturnType<typeof createPreferences>>();

function createPreferences(data: BootstrapPayload) {
  let value = data.preferences || defaultDashboardPreferences();
  const listeners = new Set<() => void>();
  return {
    pending: Promise.resolve(),
    saved: value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {listeners.delete(listener);};
    },
    get: () => value,
    set(next: SetStateAction<DashboardPreferences>) {
      value = typeof next === "function" ? next(value) : next;
      for (const listener of listeners) listener();
    },
  };
}

export function useDashboardPreferences(data: BootstrapPayload) {
  const store = edits.get(data) ?? createPreferences(data);
  if (!edits.has(data)) edits.set(data, store);
  const preferences = useSyncExternalStore(store.subscribe, store.get);
  const setPreferences = store.set;
  const [error, setError] = useState("");
  const dashboard = dashboardData(data);
  const order = useMemo(() => dashboardWidgetOrder(preferences), [preferences]);
  const hidden = preferences.hidden_widgets;
  const editorOrder = order.filter((id) =>
    isDashboardWidgetVisible({id, hidden: [], data, dashboard}),
  );
  const visible = editorOrder.filter((id) =>
    isDashboardWidgetVisible({id, hidden, data, dashboard}),
  );
  // The four latest movements stay in the overview. Only the remainder can move.
  const movable = visible.filter((id) => id !== "recent" || data.recent.length > previewCount);

  const persist = (next?: Partial<DashboardPreferences>) => {
    setError("");
    if (next) setPreferences((current) => ({...current, ...next}));
    const queued = store.pending.then(async () => {
      const write = next ? api.updateDashboardPreferences(next) : api.resetDashboardPreferences();
      const response = await write.catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : t("dashboard.prefsSaveError"));
        return api.dashboardPreferences().catch(() => null);
      });
      if (response) store.saved = response.preferences;
      if (store.pending !== queued) return;
      // Saving the monthly close is independent of the preference queue.
      const {last_snapshot_month} = store.get();
      setPreferences(response && preferences.last_snapshot_month === last_snapshot_month
        ? store.saved : {...store.saved, last_snapshot_month});
    });
    store.pending = queued;
    return queued;
  };

  const move = (id: string, direction: -1 | 1) => {
    const next = [...order];
    const index = next.indexOf(id);
    const target = next.indexOf(movable[dashboardWidgetMoveTarget({order: movable, id, direction})]);
    if (index < 0 || target < 0) return;
    [next[index], next[target]] = [next[target], next[index]];
    void persist({widget_order: next});
  };

  const toggle = (id: string) => {
    const next = hidden.includes(id)
      ? hidden.filter((item) => item !== id)
      : [...hidden, id];
    void persist({hidden_widgets: next});
  };

  const setDensity = (density: DashboardDensity) => void persist({density});
  const canMove = (id: string, direction: -1 | 1) =>
    canMoveDashboardWidget({order: movable, id, direction});

  const reset = () => persist();

  return {
    dashboard,
    canMove,
    error,
    hidden,
    move,
    order: editorOrder,
    preferences,
    reset,
    setError,
    setDensity,
    setPreferences,
    toggle,
    visible,
  };
}
