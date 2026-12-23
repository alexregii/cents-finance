import {canSyncConnection} from "../../shared/adapters/bankConnection";
import {useNamedAction, useRowActions} from "../../shared/hooks/useAsyncAction";
import {useBankSyncPolling} from "../../shared/hooks/useBankSyncPolling";
import {useLayoutEffect, useRef, useState} from "react";
import {errorMessage} from "../../shared/lib/errors";
import {captureAnchor} from "./scrollAnchor";
import {bankingApi} from "../../shared/api/banking";
import type {Connection} from "../../shared/model/accounts";
import {t} from "../../shared/i18n/catalog";

export function useBankConnectionSync({connections, refresh, setStatus, status}: {
  connections: Connection[];
  refresh: () => Promise<void>;
  setStatus: (value: string) => void;
  status: string;
}) {
  const [syncingIds, runSync] = useRowActions<number>();
  const [reconnectingId, request] = useNamedAction<number | null>(null);
  const [errors, setErrors] = useState<Record<number, string>>({});
  const anchors = useRef(new Map<number, () => void>());
  const setError = (id: number, message: string) => setErrors((current) => ({...current, [id]: message}));

  const {waiting, retry, retryNotice} = useBankSyncPolling(connections, refresh);
  const isSyncing = (connection: Connection) => syncingIds.has(connection.id) || waiting.includes(connection.id) || connection.sync_status === "syncing";
  const requestSync = async (id: number) => {
    await bankingApi.syncBank(id);
    await refresh().catch(() => retry(id));
  };

  useLayoutEffect(() => {
    for (const [id, anchor] of anchors.current) {
      anchor();
      const backgroundSyncing = connections.some((connection) => connection.id === id && connection.sync_status === "syncing");
      if (!syncingIds.has(id) && !waiting.includes(id) && !backgroundSyncing) anchors.current.delete(id);
    }
  }, [connections, errors, status, syncingIds, waiting]);

  const sync = (connection: Connection, trigger: HTMLElement) => runSync(connection.id, async () => {
    const {id} = connection;
    if (isSyncing(connection) || !canSyncConnection(connection)) return;
    anchors.current.set(id, captureAnchor(trigger));
    setError(id, "");
    try {
      await requestSync(id);
      setStatus(t("accounts.syncRequested"));
    } catch (reason) {
      setError(id, errorMessage(reason, t("accounts.syncError")));
    }
  });

  const reconnect = (id: number, open: (id: number) => Promise<void>) => request(id, async () => {
    setError(id, "");
    try {
      await open(id);
    } catch (reason) {
      setError(id, errorMessage(reason, t("accounts.reconnectError")));
    }
  });

  return {errors, isSyncing, sync, requestSync, retryNotice, reconnectingId, reconnect};
}
