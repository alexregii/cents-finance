import {t} from "../../shared/i18n/catalog";
import {useCallback, useEffect, useState} from "react";
import {useLatestTask} from "../../shared/hooks/useLatestRead";
import {readErrorMessage} from "../../shared/lib/errors";
import {importsApi} from "../../shared/api/imports";
import type {ImportPayload} from "../../shared/model/imports";

export function useSettingsData(enabled: boolean) {
  const [imports, setImports] = useState<ImportPayload | null>(null);
  const [error, setError] = useState("");
  const {loading, read} = useLatestTask(enabled);

  const load = useCallback(() => read(async (current, signal) => {
    setError("");
    try {
      const payload = await importsApi.imports({signal});
      if (!Array.isArray(payload?.profiles)) throw new TypeError();
      if (current()) setImports(payload);
    } catch (reason) {
      if (!current()) return;
      if (imports) throw reason;
      setError(readErrorMessage(reason, t("settings.csv.loadError")));
    }
  }), [read, imports]);

  useEffect(() => {if (enabled && !imports) void load();}, [enabled, imports, load]);
  return {imports, error, loading, load};
}
