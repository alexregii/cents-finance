import {t} from "../../shared/i18n/catalog";
import {useCallback, useEffectEvent, useLayoutEffect, useRef, useState} from "react";
import {useLatestTask, useRequestScope} from "../../shared/hooks/useLatestRead";
import {formatMonth} from "../../format";
import {readErrorMessage} from "../../shared/lib/errors";
import type {PlanningCalendarPayload, PlanningPayload} from "../../shared/model/planning";
import {planningApi as api} from "./api";
import {useSavedPlanningResult, type SavedResult} from "./focusPlanningResult";

type LoadOptions = {mode?: "reload" | "revalidate"; saved?: SavedResult};

// A committed change must not be sent again from a list that predates it.
export function usePlanRefresh(data: object, load: () => Promise<void>, setError: (message: string) => void, message: string) {
  const [outdated, setOutdated] = useState<object>();
  const refreshSaved = useCallback(async () => {
    try {
      await load();
      return true;
    } catch {
      setOutdated(data);
      setError(message);
      return false;
    }
  }, [data, load, setError, message]);
  return {needsRefresh: outdated === data, refreshSaved};
}

export function useMonthlyPlan(isActive: boolean, selectedMonth: string) {
  const [savedResult, setSavedResult] = useSavedPlanningResult(isActive);
  const currentMonth = useRef(selectedMonth);
  const preparedMonth = useRef<string | null>(null);

  const [{planning, calendar}, setView] = useState<{
    planning: PlanningPayload | null; calendar: PlanningCalendarPayload | null;
  }>({planning: null, calendar: null});
  const [error, setError] = useState("");
  const {loading, read, cancel, snapshot} = useLatestTask(true);
  const margin = useRequestScope();
  const appliedPlanRef = useRef<() => boolean>(() => false);

  const request = async ({mode, saved}: LoadOptions = {}) => {
    // A write started in another month can change rules in the visible plan.
    const month = currentMonth.current;
    setError("");
    await read(async (latest, signal) => {
      const current = () => latest() && currentMonth.current === month;
      // Saving the goal supersedes a pending plan, but the calendar is still needed.
      const sameMargin = margin.snapshot();
      const acceptPlan = () => current() && sameMargin();
      try {
        // Preparing may change balances even when created is zero. Let the POST invalidate the cache.
        if (mode !== "revalidate") {
          preparedMonth.current = null;
          // StrictMode can unmount the first visit before this turn commits.
          // Cancel discarded reads before starting a non-cancellable write.
          await Promise.resolve();
          if (!current()) return;
          const preparation = await api.prepare(month);
          if (!preparation?.ok) throw new TypeError();
          if (!current()) return;
          preparedMonth.current = month;
        }
        const plan = await api.planning(month, {signal, cache: mode ? "reload" : undefined}, acceptPlan);
        if (!current()) return;
        if (!plan?.period) throw new TypeError();
        const days = await api.calendar(month, signal, mode === "revalidate" ? "reload" : undefined);
        if (!current()) return;
        const publish = sameMargin();
        setView((current) => ({planning: publish ? plan : current.planning, calendar: days ?? null}));
        if (publish) {
          appliedPlanRef.current = current;
          if (saved) setSavedResult(saved);
        }
      } catch (reason) {
        if (!current()) return;
        setError(readErrorMessage(reason, t("planning.loadError", {month: formatMonth(month + "-01")})));
        throw reason;
      }
    });
  };

  const refreshMargin = async () => {
    const month = currentMonth.current;
    const sameLoad = snapshot();
    const latest = margin.begin();
    const current = () => sameLoad() && currentMonth.current === month;
    const accept = () => current() && latest();
    try {
      const plan = await api.planning(month, {cache: "reload", signal: margin.signal}, accept);
      if (accept()) {
        setView((current) => ({...current, planning: plan}));
        appliedPlanRef.current = current;
        return;
      }
    } catch (reason) {
      if (accept()) throw reason;
    }

    // Revalidate the winning load. Another prepare POST would erase its offline copy.
    while (latest()) {
      const target = currentMonth.current;
      const prepared = appliedPlanRef.current();
      const check = request({mode: prepared ? "revalidate" : "reload"});
      const stillChecking = snapshot();
      const failure = await check.catch((reason: unknown) => reason);
      if (target !== currentMonth.current) continue;
      if (!appliedPlanRef.current() && !(prepared && stillChecking())) {
        throw failure ?? new Error(t("planning.confirmError"));
      }
      setError("");
      return;
    }
  };

  const load = () => request();
  const reload = () => request({mode: "reload"});
  const retry = () => {
    // Retry both reads together without repeating a successful write on this visit.
    const mode = preparedMonth.current === currentMonth.current ? "revalidate" : "reload";
    void request({mode}).catch(() => undefined);
  };
  const loadMonth = useEffectEvent(() => {
    if (!isActive) return;
    const active = planning?.period.month === selectedMonth ? reload() : load();
    void active.catch(() => undefined);
  });
  useLayoutEffect(() => {
    currentMonth.current = selectedMonth;
    if (!isActive) {
      margin.invalidate();
      return;
    }
    setSavedResult(null);
    loadMonth();
    // Cancel automatic reads on exit. A committed edit can still request
    // a refresh of the last selected month without taking focus.
    return cancel;
  }, [selectedMonth, isActive, cancel, margin, setSavedResult]);
  const showSaved = (saved: SavedResult) => request({saved: selectedMonth === currentMonth.current ? saved : undefined})
    .catch(() => setSavedResult(null));
  return {planning, calendar, loading, error, setError, savedResult, setSavedResult, showSaved, retry, load, reload, refreshMargin};
}
