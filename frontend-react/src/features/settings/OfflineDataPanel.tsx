import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useRef, useState} from "react";
import {CircleAlert, CircleCheck, HardDriveDownload, Trash2} from "lucide-react";
import {clearOfflineData} from "../../shared/api/client";
import {ConfirmDialog} from "../../shared/components/ConfirmDialog";
import {SectionHeader} from "../../shared/components/ui";
import {Button} from "../../ui/controls/Button";
import {clearOpenRuleDrafts} from "./categoryRuleDraftStorage";
import {useI18n} from "../../shared/i18n/catalog";

type ClearResult = "settings.offline.cleared" | "settings.offline.partial" | "settings.offline.error";

export function OfflineDataPanel() {
  const {t} = useI18n();
  const [clearing, clear] = useAsyncAction();
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [result, setResult] = useState<ClearResult>();
  const notice = useRef<HTMLDivElement>(null);
  const confirmed = useRef(false);
  const cleared = result === "settings.offline.cleared";

  function focusAfterClear() {
    const message = notice.current;
    if (!confirmed.current || !message?.parentElement) return null;
    const bounds = getComputedStyle(document.documentElement);
    const room = window.innerHeight - (parseFloat(bounds.scrollPaddingTop) || 0) - (parseFloat(bounds.scrollPaddingBottom) || 0);
    // On short screens the action alone can fill the space between the two bars.
    if (message.parentElement.getBoundingClientRect().height > room) {
      message.scrollIntoView?.({block: "start", behavior: "instant"});
      return message;
    }
    message.parentElement.scrollIntoView?.({block: "nearest", behavior: "instant"});
    return null;
  }

  return (
    <section className="settings-offline-data">
      <SectionHeader title={t("settings.offline.title")} detail={t("settings.offline.detail")} />
      <div className="stack-list">
        {result && <div ref={notice} tabIndex={-1} className="settings-offline-result" role={cleared ? "status" : "alert"}>
          {cleared ? <CircleCheck aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}
          {t(result)}
        </div>}
        <div className="inline-actions">
          <Button
            variant="secondary"
            disabled={clearing}
            onClick={(event) => {
              event.currentTarget.focus({preventScroll: true});
              confirmed.current = false;
              setConfirmingClear(true);
            }}
          >
            {clearing ? <HardDriveDownload aria-hidden="true" className="spin" /> : <Trash2 aria-hidden="true" />}
            {t(clearing ? "settings.offline.clearing" : "settings.offline.clear")}
          </Button>
        </div>
      </div>
      {confirmingClear ? (
        <ConfirmDialog
          title={t("settings.offline.confirm")}
          description={t("settings.offline.confirmDesc")}
          confirmLabel={t("settings.offline.confirmButton")}
          returnFocusTarget={focusAfterClear}
          onCancel={() => setConfirmingClear(false)}
          onConfirm={() => clear(async () => {
            confirmed.current = true;
            setResult(undefined);
            try {
              clearOpenRuleDrafts();
              const complete = await clearOfflineData();
              setResult(complete !== false ? "settings.offline.cleared" : "settings.offline.partial");
            } catch {
              setResult("settings.offline.error");
            }
          })}
        />
      ) : null}
    </section>
  );
}
