import {useCallback, useLayoutEffect, useRef} from "react";
import {parseRoute, type Tab} from "../../shared/lib/navigation";

type Position = {y: number; anchor?: {selector: string; top: number}};

function capture(tab: Tab): Position {
  // Más locks the body at the reading position while the window itself is at zero.
  const {position, top} = document.body.style;
  const y = position === "fixed" ? -parseFloat(top) || 0 : window.scrollY;
  if (!y || (tab !== "transactions" && tab !== "review")) return {y};
  const key = tab === "transactions" ? "data-ledger-item-id" : "data-review-item";
  const inset = document.querySelector(".app-header")?.getBoundingClientRect().bottom ?? 0;
  for (const row of document.querySelectorAll(`[data-cached-tab="${tab}"] [${key}]`)) {
    const rect = row.getBoundingClientRect();
    if (rect.top >= window.innerHeight) break;
    const id = row.getAttribute(key);
    if (rect.bottom > inset && id) {
      return {y, anchor: {selector: `[${key}="${CSS.escape(id)}"]`, top: rect.top}};
    }
  }
  return {y};
}

function restore(tab: Tab, {y, anchor}: Position) {
  const page = anchor && document.querySelector(`[data-cached-tab="${tab}"]`);
  const align = () => {
    const row = anchor && page?.querySelector(anchor.selector)?.getBoundingClientRect();
    const top = anchor && row?.height ? window.scrollY + row.top - anchor.top : y;
    if (Math.abs(window.scrollY - top) > 0.5) window.scrollTo({top, behavior: "instant"});
  };
  align();
  if (!page) return;

  // A retained list can refresh after it becomes visible. Follow the same row
  // through that update, but never interrupt a gesture or a new interaction.
  const observer = new MutationObserver((changes) => {
    if (changes.some(({addedNodes, removedNodes}) =>
      [...addedNodes, ...removedNodes].some((node) => node instanceof Element))) align();
  });
  const input = new AbortController();
  const stop = () => {
    input.abort();
    observer.disconnect();
    clearTimeout(timeout);
  };
  const timeout = window.setTimeout(stop, 3000);
  observer.observe(page, {childList: true, subtree: true});
  for (const event of ["pointerdown", "wheel", "keydown", "touchstart"]) {
    window.addEventListener(event, stop, {signal: input.signal, passive: true});
  }
  return stop;
}

export function useTabPosition(activeTab: Tab) {
  const saved = useRef<Partial<Record<Tab, Position>>>({});
  const pending = useRef<{tab: Tab; position: Position} | null>(null);
  useLayoutEffect(() => {
    const next = pending.current;
    pending.current = null;
    if (next?.tab === activeTab) return restore(activeTab, next.position);
  }, [activeTab]);

  return useCallback((tab: Tab, resume: boolean) => {
    const previous = parseRoute().tab;
    if (tab === previous) return;
    saved.current[previous] = capture(previous);
    pending.current = {tab, position: (resume && saved.current[tab]) || {y: 0}};
  }, []);
}
