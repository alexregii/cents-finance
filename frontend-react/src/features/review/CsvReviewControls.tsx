import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {toPreparedCsvReview} from "./adapters/csvReviewAdapter";
import {useReviewQueue, type ReviewOptions} from "./useReviewQueue";

function restoreScroll(drift: number) {
  if (Math.abs(drift) > 0.5) window.scrollTo({top: Math.max(0, window.scrollY + drift), behavior: "instant"});
}

export function useCsvQueue(options: ReviewOptions) {
  const {rows, csvDrafts, query, isActive} = options.review;
  const base = useMemo(() => rows?.results.map((row) =>
    toPreparedCsvReview(row, rows.batch, undefined, rows.categories) ?? row) ?? [], [rows]);
  const entries = useMemo(() => rows?.results.map((row, index) => {
    const edit = csvDrafts[row.id];
    return edit ? toPreparedCsvReview(row, rows.batch, edit.draft, rows.categories) ?? row : base[index];
  }) ?? [], [base, rows, csvDrafts]);
  const detailRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<{
    page: typeof query; top: number; minHeight: number; scrollHeight: number; marginBlockStart?: number; adjusted?: boolean;
  }>();
  const queue = useReviewQueue("csv", entries, options, () => {
    const rect = detailRef.current?.getBoundingClientRect();
    if (rect) setAnchor({page: query, top: rect.top, minHeight: rect.height, scrollHeight: document.documentElement.scrollHeight});
  });

  // Independent requests can empty the page together. Only the rendered list knows what remains.
  const remaining = queue.display.length - queue.exiting.size;
  useLayoutEffect(() => {
    if (!anchor) return;
    if (remaining || anchor.page !== query || !isActive) return setAnchor(undefined);
    const detail = detailRef.current;
    if (!detail) return;
    // At the top of the page, scrolling cannot absorb the disappearing quick-confirm bar.
    const gap = anchor.top - detail.getBoundingClientRect().top - window.scrollY;
    if (gap > 0.5 && !anchor.marginBlockStart) return setAnchor({...anchor, marginBlockStart: gap});
    if (queue.display.length) return;
    const restore = () => restoreScroll(detail.getBoundingClientRect().top - anchor.top);
    // A clipped container may never increase document height. Compensate only once per exit.
    if (anchor.adjusted) return restore();
    const timer = window.setTimeout(() => {
      const missing = anchor.scrollHeight - document.documentElement.scrollHeight;
      if (missing > 0.5) setAnchor({...anchor, minHeight: anchor.minHeight + missing, adjusted: true});
      else restore();
    }, 50);
    return () => window.clearTimeout(timer);
  }, [query, remaining, queue.display.length, anchor, isActive]);

  const emptyStyle = anchor && !remaining ? {minHeight: anchor.minHeight, marginBlockStart: anchor.marginBlockStart} : undefined;
  return {...queue, detailRef, emptyStyle};
}
