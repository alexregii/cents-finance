import {useEffect, useLayoutEffect, useState} from "react";

export type ComposerKind = "budget" | "recurring";
export type SavedResult = {kind: ComposerKind; id: number};

export function inViewport(target: HTMLElement | null | undefined) {
  const bounds = target?.getBoundingClientRect();
  return Boolean(bounds && bounds.width > 0 && bounds.height > 0 && bounds.bottom > 0 && bounds.top < window.innerHeight);
}

export function useSavedPlanningResult(isActive: boolean) {
  const [result, setResult] = useState<SavedResult | null>(null);
  // Restore focus after the form has restored its scroll anchor.
  useLayoutEffect(() => {
    if (!result) return;
    if (isActive) focusPlanningResult(result.kind, result.id);
    else setResult(null);
  }, [result, isActive]);
  return [result, setResult] as const;
}

function focusPlanningResult(kind: ComposerKind, id: number) {
  const result = document.getElementById(`planning-${kind}-${id}`);
  const trackingHeading = document.getElementById("planning-tracking-title");
  const nearbyAction = kind === "budget"
    ? document.querySelector<HTMLElement>("#planning-budgets .section-header .ui-button")
    : document.querySelector<HTMLElement>("#planning-recurring-rules .planning-empty .ui-text-button");
  const create = document.getElementById(`planning-new-${kind}`);
  if (result) {
    if (!inViewport(result)) result.scrollIntoView?.({block: "nearest"});
    result.focus({preventScroll: true});
    return;
  }
  if (trackingHeading?.closest('[data-section="closed"]')) {
    document.querySelector<HTMLElement>(".planning-calendar-day[tabindex='0']")?.focus();
    return;
  }
  const target = [trackingHeading, nearbyAction, create].find(inViewport) ?? create ?? trackingHeading;
  target?.focus({preventScroll: true});
}

export function useFocusPlanningRouteTarget(routeKey: string, isActive: boolean, renderedMonth?: string) {
  const {hash, searchParams} = new URL(routeKey || window.location.href, window.location.origin);
  const month = searchParams.get("plan_month");
  const ready = isActive && Boolean(renderedMonth) && (!month || renderedMonth === month);
  useEffect(() => {
    const recurring = /^#planning-recurring-\d+$/.test(hash);
    if (!ready || !(recurring || [
      "#planning-savings", "#planning-forecast", "#rules-expired", "#planning-budgets", "#planning-occurrences", "#planning-tracking-title",
      "#planning-recurring-rules", "#planning-calendar-title", "#planning-subscriptions", "#planning-recurring", "#planning-all", "#planning-candidates-heading", "#planning-savings-goal", "#planning-margin-title",
    ].includes(hash))) return;
    // A month change must not take focus from an editor or the native picker.
    if (document.activeElement?.closest(".planning-composers form, .planning-month-control")) return;
    const target = document.getElementById(hash.slice(1));
    target?.scrollIntoView?.({block: recurring ? "nearest" : "start"});
    if (!target?.contains(document.activeElement)) target?.focus({preventScroll: true});
  }, [ready, hash, routeKey]);
}
