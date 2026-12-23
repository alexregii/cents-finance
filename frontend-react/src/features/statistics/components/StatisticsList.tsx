import {useLayoutEffect, useRef, useState, type ReactNode} from "react";
import {TextButton} from "../../../ui/controls/Button";
import {useI18n} from "../../../shared/i18n/catalog";

export function StatisticsList<T>({items, pageSize, children, moreLabel, ...props}: {
  items: T[];
  pageSize: number;
  children: (item: T, index: number) => ReactNode;
  moreLabel?: (count: number) => string;
  className?: string;
  "data-wide"?: boolean;
}) {
  const {t} = useI18n();
  const [limit, setLimit] = useState(pageSize);
  const next = Math.min(pageSize, items.length - limit);
  const list = useRef<HTMLUListElement>(null);
  const firstAdded = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (firstAdded.current === null) return;
    const row = list.current?.children[firstAdded.current];
    firstAdded.current = null;
    if (row instanceof HTMLElement) {
      row.tabIndex = -1;
      row.focus();
    }
  }, [limit]);

  return <>
    <ul {...props} ref={list}>{items.slice(0, limit).map(children)}</ul>
    {next > 0 && <TextButton className="stats-more-rows" onClick={() => {
      firstAdded.current = limit;
      setLimit(limit + next);
    }}>{moreLabel ? moreLabel(next) : t("stats.viewMore", {count: next})}</TextButton>}
  </>;
}
