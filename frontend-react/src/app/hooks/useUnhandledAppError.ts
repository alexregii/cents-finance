import {useEffect} from "react";
import {errorMessage} from "../../shared/lib/errors";
import {t} from "../../shared/i18n/catalog";

export function useUnhandledAppError(reportError: (message: string) => void) {
  useEffect(() => {
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (!(event.reason instanceof Error)) return;
      event.preventDefault();
      reportError(errorMessage(event.reason, t("app.operationFailed")));
    };
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    return () => window.removeEventListener("unhandledrejection", onUnhandledRejection);
  }, [reportError]);
}
