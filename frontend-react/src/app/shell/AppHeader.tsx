import {useEffect, type ReactNode, type Ref} from "react";
import type {AppNavigation} from "../../shared/lib/navigation";
import {addMovementAction} from "../sections";
import {updateButtonProps, type PwaUpdate} from "./updateButton";
import {commandShortcut} from "./commandShortcut";
import {CircleAlert, Search, WifiOff} from "lucide-react";
import {IconButton} from "../../ui/controls/Button";
import {useI18n} from "../../shared/i18n/catalog";

export function AppHeader({toolsRef, activeLabel, navigation, sectionAction, offlineMessage, appError,
  pwaUpdate, openCommandPalette}: {
  toolsRef?: Ref<HTMLDivElement>;
  activeLabel: string;
  navigation: AppNavigation;
  sectionAction: ReactNode;
  offlineMessage: string;
  appError: string;
  pwaUpdate: PwaUpdate;
  openCommandPalette: () => void;
}) {
  const {t} = useI18n();
  const dashboard = navigation.activeTab === "dashboard";
  const updateButton = updateButtonProps(pwaUpdate);
  useEffect(() => {
    const previous = document.title;
    document.title = `${activeLabel} · ${t("brand.name")}`;
    return () => { document.title = previous; };
  }, [activeLabel, t]);
  return (
    <header className="app-header">
      <div className="app-header-line">
        <div className="app-header-context">
          {dashboard && <button className="brand-button" type="button" onClick={() => navigation.navigate("dashboard")} aria-label={t("nav.goToDashboard")}>
            <span className="brand-icon" aria-hidden="true"><img src="/brand/logo.svg?v=3" alt="" /></span>
          </button>}
          <h1 id="app-section-title" className="app-header-context-label" tabIndex={-1}>{activeLabel}</h1>
        </div>
        <div className="header-actions">
          {sectionAction}
          <div className="app-section-tools" ref={toolsRef} />
          <IconButton id="app-command-trigger" variant="subtle" className="app-command-trigger" aria-label={t("nav.searchAndRun")}
            aria-haspopup="dialog" aria-keyshortcuts="Control+k Meta+k"
            title={t("nav.searchAndRunShortcut", {shortcut: commandShortcut()})}
            onClick={event => {
              event.currentTarget.focus({preventScroll: true});
              openCommandPalette();
            }}><Search aria-hidden="true" /></IconButton>
          {dashboard && <IconButton variant="subtle" className="app-movement-trigger" aria-label={addMovementAction.label}
            onClick={navigation.openNewMovement}><addMovementAction.Icon aria-hidden="true" /></IconButton>}
        </div>
      </div>
      <div className="app-header-status">
        {appError ? <span className="app-offline-indicator app-global-error-indicator" role="alert" aria-label={appError} aria-atomic="true" title={appError}>
          <CircleAlert aria-hidden="true" />
          <span className="app-offline-indicator-label">{t("common.errorInApp")}</span>
          <span className="sr-only">{appError}</span>
        </span> : offlineMessage ? <span className="app-offline-indicator app-connection-state ui-pill" role="status" aria-label={offlineMessage} title={offlineMessage}>
          <WifiOff aria-hidden="true" />
          <span className="app-offline-indicator-label">{t("common.offline")}</span>
        </span> : null}
      </div>
      {pwaUpdate.updateAvailable ? <span id="pwa-update-status" className="sr-only" role="status" aria-live="polite" aria-atomic="true">{updateButton.title}</span> : null}
    </header>
  );
}
