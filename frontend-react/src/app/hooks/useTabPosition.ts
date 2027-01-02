import {useCallback, useLayoutEffect, useRef} from "react";
import {historyEntryId, parseRoute, subscribeRoute, type Tab} from "../../shared/lib/navigation";

type Position = {y: number; anchor?: {selector: string; top: number}; trigger?: string};

// Motion translates ledger rows while an insertion settles. A resize or a
// second update during that animation must not turn its offset into a scroll.
function restingTop(row: Element, top: number) {
  const transform = getComputedStyle(row).transform;
  return transform && transform !== "none" ? top - new DOMMatrixReadOnly(transform).m42 : top;
}

function capture(tab: Tab): Position {
  // Más locks the body at the reading position while the window itself is at zero.
  const {position, top} = document.body.style;
  const y = position === "fixed" ? -parseFloat(top) || 0 : window.scrollY;
  const trigger = document.activeElement?.getAttribute("data-history-focus");
  if (trigger) return {y, trigger};
  if (!y || (tab !== "transactions" && tab !== "review")) return {y};
  const key = tab === "transactions" ? "data-ledger-item-id" : "data-review-item";
  const inset = document.querySelector(".app-header")?.getBoundingClientRect().bottom ?? 0;
  for (const row of document.querySelectorAll(`[data-cached-tab="${tab}"] [${key}]`)) {
    const rect = row.getBoundingClientRect();
    if (rect.top >= window.innerHeight) break;
    const id = row.getAttribute(key);
    if (rect.bottom > inset && id) {
      return {y, anchor: {selector: `[${key}="${CSS.escape(id)}"]`, top: restingTop(row, rect.top)}};
    }
  }
  return {y};
}

function restore(tab: Tab, {y, anchor}: Position) {
  const page = anchor && document.querySelector(`[data-cached-tab="${tab}"]`);
  const align = () => {
    const row = anchor && page?.querySelector(anchor.selector);
    const rect = row?.getBoundingClientRect();
    const top = anchor && row && rect?.height ? window.scrollY + restingTop(row, rect.top) - anchor.top : y;
    if (Math.abs(window.scrollY - top) > 0.5) window.scrollTo({top, behavior: "instant"});
  };
  align();
  if (page) return followLayout(page, align);
}

// Retained lists and dashboard counts can refresh after a history change.
// Keep the target in view only until the next interaction.
function followLayout(page: Element, align: () => void, waiting = false) {
  const observer = new MutationObserver((changes) => {
    if (changes.some(({addedNodes, removedNodes}) =>
      [...addedNodes, ...removedNodes].some((node) => node instanceof Element))) align();
  });
  // Counts and wrapping can change the height again without adding any rows.
  const size = typeof ResizeObserver === "function" ? new ResizeObserver(align) : null;
  size?.observe(page);
  const input = new AbortController();
  const stop = () => {
    input.abort();
    observer.disconnect();
    size?.disconnect();
    clearTimeout(timeout);
  };
  // A pending action stops the observer itself as soon as the read resolves.
  const timeout = waiting ? undefined : window.setTimeout(stop, 3000);
  observer.observe(page, {childList: true, subtree: true});
  for (const event of ["pointerdown", "wheel", "keydown", "touchstart"]) {
    // The Enter that opened this destination may still be bubbling.
    window.addEventListener(event, stop, {signal: input.signal, passive: true, capture: true});
  }
  return stop;
}

// Settings unmounts between visits. A slow read can replace its loading panel
// with the requested action, a retry, or an empty list with only "New profile".
function focusAction(trigger: string, tab: Tab) {
  const key = CSS.escape(trigger);
  const find = () => {
    const action = document.querySelector<HTMLElement>(`[data-history-focus="${key}"]`) ??
      document.querySelector<HTMLElement>(`[data-focus-fallback~="${key}"] button`);
    return action?.closest("[hidden], [inert]") ? null : action;
  };
  let button = find();
  const container = button ?? (tab === "settings" && document.getElementById("main-content"));
  if (!container) return;
  container.focus({preventScroll: true});
  const align = () => {
    if (!button) {
      if (document.activeElement !== container) return stop();
      button = find();
      if (!button) return;
      stop();
      button.focus({preventScroll: true});
    }
    if (document.activeElement === button) button.scrollIntoView({block: "nearest", behavior: "instant"});
  };
  // Back can restore the old scroll position after popstate.
  const first = window.setTimeout(align);
  const stop = followLayout(container, align, !button);
  return () => {
    clearTimeout(first);
    stop();
  };
}

export function useTabPosition(activeTab: Tab) {
  const saved = useRef<Partial<Record<Tab, Position & {entry: string | null}>>>({});
  const pending = useRef<{tab: Tab; position: Position} | null>(null);
  const entry = historyEntryId();
  useLayoutEffect(() => {
    if (activeTab !== "review" && activeTab !== "transactions" && activeTab !== "settings") return;
    // History navigation bypasses preparePosition. Capture before the router
    // hides the old rows, including any reading since the last Back.
    return subscribeRoute(event => {
      if (event && parseRoute().tab !== activeTab) saved.current[activeTab] = {...capture(activeTab), entry};
    });
  }, [activeTab, entry]);
  useLayoutEffect(() => {
    const next = pending.current;
    pending.current = null;
    if (next?.tab === activeTab) {
      const restored = restore(activeTab, next.position);
      if (activeTab === "settings" && parseRoute().search.get("settings_section") === "imports") {
        return focusAction("csv-profiles", activeTab);
      }
      return restored;
    }
    // On Back the browser can restore the page before a retained list finishes
    // refreshing. Follow its row only for the exact entry we left.
    const previous = saved.current[activeTab];
    if (!previous?.entry || previous.entry !== historyEntryId()) return;
    if (previous.anchor) return restore(activeTab, previous);
    if (previous.trigger) return focusAction(previous.trigger, activeTab);
  }, [activeTab]);

  return useCallback((tab: Tab, resume: boolean) => {
    const previous = parseRoute().tab;
    if (tab === previous) return;
    saved.current[previous] = {...capture(previous), entry: historyEntryId()};
    pending.current = {tab, position: (resume && saved.current[tab]) || {y: 0}};
  }, []);
}
