import {useLayoutEffect, useMemo, useState} from "react";
import type {ImportRow} from "../../shared/model/imports";
import type {PreparedReview, ReviewAdapterSource} from "./adapters/reviewAdapterTypes";
import type {ReviewData} from "./useReviewData";

export type ReviewEntry = PreparedReview | ImportRow;
const entryId = (row: ReviewEntry) => "sourceId" in row ? row.sourceId : row.id;
type Exit = {cards: Map<number, PreparedReview>; order: Map<number, number>; focus: string[]};
const none = new Map<number, PreparedReview>();

// Follow the visual order, including a neighbour from the other source.
function focusOrder(leaving: PreparedReview[]) {
  const keys = new Set(leaving.map((row) => row.item.id));
  const order = Array.from(document.querySelectorAll<HTMLElement>("#review-workspace [data-review-item]"),
    (element) => element.dataset.reviewItem!);
  const position = order.findIndex((key) => keys.has(key));
  return [...order.slice(position + 1), ...order.slice(0, Math.max(0, position)).reverse()].filter((key) => !keys.has(key));
}

export function useReviewExitQueue(source: ReviewAdapterSource, entries: ReviewEntry[],
  page: ReviewData["query"], isActive: boolean, beforeExit?: () => void) {
  const [exit, setExit] = useState<Exit | null>(null);
  const exiting = exit?.cards ?? none;
  const {rows, display} = useMemo(() => {
    const display = exit ? entries.filter((row) => !exit.cards.has(entryId(row))) : entries;
    const rows = display.filter((entry) => "sourceId" in entry);
    if (exit?.cards.size) {
      const rank = (row: ReviewEntry) => exit.order.get(entryId(row)) ?? exit.order.size;
      display.push(...exit.cards.values());
      display.sort((a, b) => rank(a) - rank(b));
    }
    return {display, rows};
  }, [entries, exit]);

  useLayoutEffect(() => {setExit(null);}, [page, isActive]);
  useLayoutEffect(() => {
    if (!exit || !isActive) return;
    const workspace = document.getElementById("review-workspace");
    // Filtering the list during an exit unmounts the card and its transition listener.
    if (exit.cards.size) {
      const hidden = [...exit.cards.keys()].filter((id) => !workspace?.querySelector(`[data-review-item="${source}:${id}"]`));
      if (hidden.length) {
        const cards = new Map(exit.cards);
        for (const id of hidden) cards.delete(id);
        setExit({...exit, cards});
      }
      return;
    }
    const frame = requestAnimationFrame(() => {
      setExit(null);
      if (workspace?.closest("[inert]") || (document.activeElement && document.activeElement !== document.body &&
          !document.activeElement.closest("[data-review-exiting], .app-selection-header, .review-tools"))) return;
      for (const key of exit.focus) {
        const card = workspace?.querySelector(`[data-review-item="${key}"]:not([data-review-exiting])`);
        const target = card?.querySelector<HTMLElement>("[data-review-decision-action]:enabled")
          ?? card?.querySelector<HTMLElement>(".review-category button:enabled, input:enabled, button:enabled");
        if (target) return target.focus({preventScroll: true});
      }
      (workspace?.querySelector<HTMLElement>("#review-empty") ?? workspace)?.focus({preventScroll: true});
    });
    return () => cancelAnimationFrame(frame);
  });

  function beginExit(candidates: readonly number[], result: readonly number[]) {
    const allowed = new Set(candidates);
    const ids = new Set(result.filter((id) => allowed.has(id)));
    const leaving = rows.filter((row) => ids.has(row.sourceId));
    if (!leaving.length) return;
    beforeExit?.();
    const focus = focusOrder(leaving);
    const order = new Map(display.map((row, index) => [entryId(row), index]));
    setExit((current) => {
      const cards = new Map(current?.cards);
      for (const row of leaving) cards.set(row.sourceId, row);
      return {cards, order, focus};
    });
  }

  function completeExit(id: number) {
    setExit((current) => {
      if (!current?.cards.has(id)) return current;
      const cards = new Map(current.cards);
      cards.delete(id);
      return {...current, cards};
    });
  }
  return {rows, display, exiting, beginExit, completeExit};
}
