import {useEffect, useLayoutEffect, useRef, useState, type MouseEvent} from "react";
import type {AppNavigation} from "../../shared/lib/navigation";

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

export function focusPlanningControl(control: HTMLElement | null | undefined, top?: number) {
  if (!control) return;
  control.focus({preventScroll: true});
  const bounds = getComputedStyle(document.documentElement);
  const rect = control.getBoundingClientRect();
  const first = parseFloat(bounds.scrollPaddingTop) || 0;
  const last = window.innerHeight - (parseFloat(bounds.scrollPaddingBottom) || 0) - rect.height;
  // When the extra scroll padding won't fit, center the control between the bars.
  const target = last < first ? (first + last) / 2 : Math.max(first, Math.min(top ?? rect.top, last));
  const delta = rect.top - target;
  if (Math.abs(delta) > .5) window.scrollBy({top: delta, behavior: "instant"});
}

function restoreSectionLink(link: HTMLAnchorElement, top: number, fromHistory: boolean) {
  const previous = document.activeElement;
  function restore() {
    // Hiding a section may leave focus on the document before hashchange.
    const active = document.activeElement;
    if (active !== previous && active !== document.body && active !== document.getElementById(location.hash.slice(1))) return;
    focusPlanningControl(link, top);
  }
  if (!fromHistory) return restore();
  // Back restores the old scroll position and may focus the fragment after
  // popstate. Wait for that jump before focusing the section link once.
  window.addEventListener("hashchange", restore, {once: true});
  return () => window.removeEventListener("hashchange", restore);
}

function sectionInset(target: HTMLElement) {
  const period = document.getElementById("planning-section-period");
  if (!period || target.getAttribute("aria-describedby") !== period.id) return 0;
  const bounds = getComputedStyle(document.documentElement);
  const room = window.innerHeight - (parseFloat(bounds.scrollPaddingTop) || 0) - (parseFloat(bounds.scrollPaddingBottom) || 0);
  const heading = (target.querySelector("h2") ?? target).getBoundingClientRect();
  const {top} = target.getBoundingClientRect();
  // Keep the heading visible first. Include the month, return link and
  // creation controls above it whenever they fit in the same viewport.
  const destinations = target.closest(".planning-view")?.querySelector(":scope > .planning-sections");
  for (const start of [destinations, period.closest(".planning-tracking"), period.parentElement, period]) {
    const edge = start?.getBoundingClientRect().top;
    if (edge != null && heading.bottom - edge <= room) return top - edge;
  }
  // With enlarged text in landscape, only the heading may fit between the bars.
  return heading.bottom - top <= room ? 0 : top - heading.top + (room - heading.height) / 2;
}

export function useFocusPlanningRouteTarget(
  routeKey: string, isActive: boolean, renderedMonth?: string, navigate?: AppNavigation["navigate"],
) {
  const origin = useRef<{route: string; month: string; href: string; top: number} | null>(null);
  const visit = useRef<string | null>(null);
  const {hash, searchParams} = new URL(routeKey || window.location.href, window.location.origin);
  const destination = (searchParams.get("__appEntry") ?? "") + hash;
  const month = searchParams.get("plan_month");
  const ready = isActive && Boolean(renderedMonth) && (!month || renderedMonth === month);
  useEffect(() => {
    if (!ready || origin.current?.month !== renderedMonth) origin.current = null;
    if (!isActive) visit.current = null;
    if (!ready) return;
    // Changing the month replaces the same history entry. Completing that
    // read (including a retry) is not another request to focus the fragment.
    if (visit.current === destination) return;
    visit.current = destination;
    // On mobile the section links unmount on entry. Only restore one that opened this visit.
    const source = origin.current;
    const returning = source && (hash === "#planning-all" || routeKey === source.route);
    if (returning) origin.current = null;
    // A month change must not take focus from an editor or the native picker.
    if (document.activeElement?.closest(".planning-composers form, .planning-month-control")) return;
    if (returning) {
      const link = document.querySelector<HTMLAnchorElement>(`.planning-sections a[href="${source.href}"]`);
      if (link) return restoreSectionLink(link, source.top, routeKey === source.route);
    }
    const row = /^#planning-(recurring|budget)-\d+$/.test(hash);
    if (!(row || [
      "#planning-savings", "#planning-forecast", "#rules-expired", "#planning-budgets", "#planning-occurrences", "#planning-tracking-title",
      "#planning-recurring-rules", "#planning-calendar-title", "#planning-subscriptions", "#planning-recurring", "#planning-all", "#planning-candidates-heading", "#planning-savings-goal", "#planning-margin-title",
    ].includes(hash))) return;
    const target = document.getElementById(hash.slice(1)) ?? (hash.startsWith("#planning-budget-") ? document.getElementById("planning-budgets") : null);
    if (!target) return;
    // The browser may repeat the fragment jump after React has displayed
    // the section. Give both jumps the same starting position.
    const inset = sectionInset(target);
    if (inset) target.style.scrollMarginTop = `${inset}px`;
    target.scrollIntoView?.({block: row ? "nearest" : "start"});
    if (!target.contains(document.activeElement)) target.focus({preventScroll: true});
    return () => {if (inset) target.style.removeProperty("scroll-margin-top");};
  }, [isActive, ready, renderedMonth, hash, routeKey, destination]);

  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (!ready || !renderedMonth || event.defaultPrevented || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.currentTarget;
    if (link.hash === "#planning-all") {
      if (link.closest(".planning-sections")) {
        origin.current = null;
        return;
      }
      // A native fragment jump would steal focus from the remounted source link.
      if (origin.current && navigate) {
        event.preventDefault();
        navigate("planning", {hash: link.hash});
      }
      return;
    }
    origin.current = {route: routeKey, month: renderedMonth, href: link.hash, top: link.getBoundingClientRect().top};
  };
}
