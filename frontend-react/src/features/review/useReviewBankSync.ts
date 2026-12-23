import {useRowActions} from "../../shared/hooks/useAsyncAction";
import {useBankSyncPolling} from "../../shared/hooks/useBankSyncPolling";
import {useState} from "react";
import {bankingApi} from "../../shared/api/banking";
import type {Connection} from "../../shared/model/accounts";
import {t} from "../../shared/i18n/catalog";

export function useReviewBankSync({connections, isActive, refreshConnections, refreshReview, pollBank}: {
  connections: Connection[];
  isActive: boolean;
  refreshConnections?: () => Promise<void>;
  refreshReview: (id: number) => Promise<void>;
  pollBank: () => Promise<void>;
}) {
  const [pending, runSync] = useRowActions<number>();
  const [bankSyncErrors, setBankSyncErrors] = useState<Record<number, string>>({});

  const {waiting, retry, retryNotice} = useBankSyncPolling(connections, pollBank, isActive && Boolean(refreshConnections));
  const syncingBankIds = new Set([...pending, ...waiting]);

  const syncBankConnection = (id: number) => runSync(id, async () => {
    setBankSyncErrors((current) => ({...current, [id]: ""}));
    try {
      await bankingApi.syncBank(id);
      await Promise.all([refreshReview(id), refreshConnections?.().catch(() => retry(id))]);
    } catch (exc) {
      setBankSyncErrors((current) => ({...current, [id]: exc instanceof Error ? exc.message : t("review.bankSyncStartError")}));
    }
  });

  return {syncingBankIds, bankSyncErrors, syncBankConnection, retryNotice};
}
