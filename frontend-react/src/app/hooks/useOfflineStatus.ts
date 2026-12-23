import {useCallback, useEffect, useState} from "react";
import {formatDateTimeShort} from "../../format";
import {t} from "../../shared/i18n/catalog";

export function useOfflineStatus() {
  const [message, setMessage] = useState("");
  const clear = useCallback(() => setMessage(""), []);

  useEffect(() => {
    const onOfflineCache = (event: Event) => {
      const cacheDetail = (event as CustomEvent<{cachedAt?: string; stale?: boolean; reason?: "server_error"}>).detail;
      const cachedAt = cacheDetail?.cachedAt;
      const cachedDate = cachedAt ? new Date(cachedAt) : null;
      const date = cachedDate && Number.isFinite(cachedDate.getTime())
        ? t("app.offlineCachedDate", {date: formatDateTimeShort(cachedDate)})
        : "";
      const stale = cacheDetail?.stale ? t("app.offlineCachedStale") : "";
      setMessage(t(
        cacheDetail?.reason === "server_error" ? "app.offlineCachedServerError" : "app.offlineCachedOffline",
        {date, stale},
      ));
    };
    const onOffline = () => setMessage(t("app.offlineDevice"));
    const listeners = new AbortController();
    const {signal} = listeners;
    window.addEventListener("miscuentas:offline-cache", onOfflineCache, {signal});
    window.addEventListener("offline", onOffline, {signal});
    window.addEventListener("online", clear, {signal});
    if (!navigator.onLine) onOffline();
    return () => listeners.abort();
  }, [clear]);

  return {message, clear};
}
