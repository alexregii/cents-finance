import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useState} from "react";
import {HardDriveDownload, Trash2} from "lucide-react";
import {clearOfflineData} from "../../shared/api/client";
import {ConfirmDialog} from "../../shared/components/ConfirmDialog";
import {SectionHeader} from "../../shared/components/ui";
import {Button} from "../../ui/controls/Button";
import {clearOpenRuleDrafts} from "./categoryRuleDraftStorage";
import {useI18n} from "../../shared/i18n/catalog";

export function OfflineDataPanel({setStatus}: {setStatus: (message: string) => void}) {
  const {t} = useI18n();
  const [clearing, clear] = useAsyncAction();
  const [confirmingClear, setConfirmingClear] = useState(false);

  return (
    <section className="settings-offline-data">
      <SectionHeader title={t("settings.offline.title")} detail={t("settings.offline.detail")} />
      <div className="stack-list">
        <div className="inline-actions">
          <Button
            variant="secondary"
            disabled={clearing}
            onClick={(event) => {event.currentTarget.focus({preventScroll: true}); setConfirmingClear(true);}}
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
          onCancel={() => setConfirmingClear(false)}
          onConfirm={() => clear(async () => {
            try {
              clearOpenRuleDrafts();
              const cleared = await clearOfflineData();
              setStatus(t(cleared !== false ? "settings.offline.cleared" : "settings.offline.partial"));
            } catch {
              setStatus(t("settings.offline.error"));
            }
          })}
        />
      ) : null}
    </section>
  );
}
