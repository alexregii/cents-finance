import {useEffect, useEffectEvent, useState} from "react";
import {t} from "../i18n/catalog";
import type {Connection} from "../model/accounts";
import {useAsyncAction} from "./useAsyncAction";

export function useBankSyncPolling(connections: Connection[], refresh: () => Promise<void>, enabled = true) {
  // An accepted sync may still look idle if its first status read failed.
  const [waiting, setWaiting] = useState<number[]>([]);
  const polling = enabled && connections.some(({id, sync_status}) => sync_status === "syncing" || waiting.includes(id));
  const [, run] = useAsyncAction();
  const poll = useEffectEvent(() => run(async () => {
    await refresh();
    if (waiting.length) setWaiting((ids) => ids.filter((id) => !waiting.includes(id)));
  }));
  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(() => {void poll().catch(() => undefined);}, 10_000);
    return () => window.clearInterval(timer);
  }, [polling]);

  const retry = (id: number) => setWaiting((ids) => [...ids, id]);
  const retryNotice = (id: number) => waiting.includes(id) ? t("shared.sync.requestedNotice") : "";
  return {waiting, retry, retryNotice};
}
