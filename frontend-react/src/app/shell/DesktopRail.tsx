import {type CSSProperties, useEffect, useLayoutEffect, useRef, useState} from "react";
import {Eye, EyeOff, LogOut, Menu, RefreshCw, Search, WifiOff} from "lucide-react";
import type {AppNavigationState, SectionDefinition} from "../contracts";
import {addMovementAction, primarySections, secondarySections, sectionById} from "../sections";
import {NavigationItem} from "./NavigationItem";
import {commandShortcut} from "./commandShortcut";
import {updateButtonProps, type PwaUpdate} from "./updateButton";
import {useI18n} from "../../shared/i18n/catalog";

const otherSections = secondarySections.filter(({id}) => id !== "settings");

function useRailHint() {
  const [hint, setHint] = useState<{label: string; privacy: boolean; top: number; left: number; keyboard: boolean} | null>(null);
  const hide = () => setHint(null);
  const show = (target: EventTarget | null, keyboard = false) => {
    if (!(target instanceof Element) || target.closest(".rail-hint")) return;
    const button = target.closest("button");
    if (!button || (keyboard && !button.matches(":focus-visible"))) return hide();
    if (keyboard) button.scrollIntoView?.({block: "nearest", behavior: "instant"});
    if (!button.dataset.tooltip) return hide();
    const rect = button.getBoundingClientRect();
    setHint({label: button.dataset.tooltip, privacy: button.classList.contains("rail-privacy"),
      left: rect.right, top: rect.top + rect.height / 2, keyboard});
  };
  const onScroll = (rail: HTMLElement) => {
    // Tabbing can scroll the rail after focus has already moved.
    const active = document.activeElement;
    if (!hint?.keyboard || !active || !rail.contains(active)) return hide();
    const rect = active.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight) return hide();
    setHint({...hint, left: rect.right, top: rect.top + rect.height / 2});
  };

  useEffect(() => {
    if (!hint) return;
    const dismiss = (event: KeyboardEvent) => {if (event.key === "Escape") setHint(null);};
    window.addEventListener("keydown", dismiss);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("keydown", dismiss);
      window.removeEventListener("resize", hide);
    };
  }, [hint]);
  return {hint, hide, show, onScroll};
}

export function DesktopRail({navigation, pendingReviews, offlineMessage, pwaUpdate, collapsed, toggleCollapsed, openCommandPalette,
  privacyMode, privacyPending, togglePrivacyMode, onLogout}: {
  navigation: AppNavigationState;
  pendingReviews: number;
  offlineMessage: string;
  pwaUpdate: PwaUpdate;
  collapsed: boolean;
  toggleCollapsed: () => void;
  openCommandPalette: () => void;
  privacyMode: boolean;
  privacyPending: boolean;
  togglePrivacyMode: () => void;
  onLogout: () => void;
}) {
  const {t} = useI18n();
  const {hint, show, hide, onScroll} = useRailHint();
  const toggleLabel = t(collapsed ? "nav.expandRail" : "nav.collapseRail");
  const privacyAction = t(privacyMode ? "common.showAmounts" : "common.hideAmounts");
  const privacyStatus = privacyPending
    ? t(privacyMode ? "settings.hiddenTemporary" : "settings.visibleTemporary")
    : t(privacyMode ? "nav.amountsHidden" : "nav.amountsVisible");
  const PrivacyIcon = privacyMode ? EyeOff : Eye;
  const privacyAnchor = useRef<{button: HTMLButtonElement; top: number} | null>(null);
  useLayoutEffect(() => {
    // Keep the action under the pointer when the temporary status appears or clears.
    const anchor = privacyAnchor.current;
    privacyAnchor.current = null;
    if (!anchor || anchor.button !== document.activeElement) return;
    const rail = anchor.button.closest(".desktop-rail");
    if (rail) rail.scrollTop += anchor.button.getBoundingClientRect().top - anchor.top;
  }, [privacyMode]);
  const updateButton = updateButtonProps(pwaUpdate);
  const explainBlock = collapsed && updateButton.disabled;
  const renderSection = (section: SectionDefinition) => (
    <NavigationItem key={section.id} section={section} navigation={navigation} collapsed={collapsed} pendingReviews={pendingReviews} />
  );

  return (
    <aside id="desktop-rail" className="desktop-rail"
      onPointerOver={(event) => {if (!hint?.keyboard && event.pointerType === "mouse") show(event.target);}}
      onPointerMove={(event) => {
        if (hint?.keyboard && event.pointerType === "mouse" && (event.movementX || event.movementY)) show(event.target);
      }}
      onPointerLeave={hide} onFocus={(event) => show(event.target, true)} onBlur={hide} onClick={hide}
      onKeyDown={event => {
        if (hint && event.key === "Escape") {
          event.stopPropagation();
          hide();
        }
      }}
      onScroll={(event) => onScroll(event.currentTarget)}>
      <div className="rail-head">
        <button className="rail-collapse-toggle" type="button" onClick={(event) => {
          event.currentTarget.focus({preventScroll: true});
          toggleCollapsed();
        }} aria-controls="desktop-rail" aria-expanded={!collapsed} aria-label={toggleLabel} data-tooltip={toggleLabel}>
          <Menu aria-hidden="true" />
        </button>
        {!collapsed && <button className="rail-brand" type="button" onClick={() => navigation.navigate("dashboard")} aria-label={t("nav.goToDashboard")}>
          <img src="/brand/logo.svg?v=3" alt="" />
          {t("brand.name")}
        </button>}
      </div>
      <nav className="rail-nav" aria-label={t("nav.desktopNav")}>
        <div className="rail-nav-group">{primarySections.map(renderSection)}</div>
        <div className="rail-nav-group">{otherSections.map(renderSection)}</div>
        <button className="rail-new-movement" type="button" onClick={navigation.openNewMovement}
          aria-label={addMovementAction.label} data-tooltip={collapsed ? addMovementAction.label : undefined}>
          <addMovementAction.Icon aria-hidden="true" />
          <span className="nav-label">{addMovementAction.label}</span>
        </button>
        <button id="rail-command-trigger" className="rail-search" type="button" aria-haspopup="dialog" aria-keyshortcuts="Control+k Meta+k"
          aria-label={t("nav.searchAndRun")} data-tooltip={collapsed ? t("nav.searchAndRun") : undefined}
          onClick={(event) => {
            event.currentTarget.focus({preventScroll: true});
            openCommandPalette();
          }}>
          <Search aria-hidden="true" />
          <span className="nav-label">{t("common.search")}<kbd>{commandShortcut()}</kbd></span>
        </button>
        <span id="rail-amount-status" className={privacyPending && !collapsed ? "rail-privacy-note" : "sr-only"}
          aria-live={navigation.activeTab === "settings" ? undefined : "polite"} aria-atomic="true">{privacyStatus}</span>
        <button className="rail-privacy" type="button" aria-label={privacyAction} aria-describedby="rail-amount-status"
          data-masked={privacyMode || undefined} data-tooltip={collapsed ? privacyAction : undefined}
          onClick={event => {
            event.currentTarget.focus({preventScroll: true});
            if (collapsed) {
              event.stopPropagation();
              show(event.currentTarget, event.detail === 0);
            } else {
              privacyAnchor.current = {button: event.currentTarget, top: event.currentTarget.getBoundingClientRect().top};
            }
            togglePrivacyMode();
          }}>
          <PrivacyIcon aria-hidden="true" />
          <span className="nav-label">{privacyAction}</span>
          {collapsed && privacyPending && <span className="nav-count" aria-hidden="true">!</span>}
        </button>
        {renderSection(sectionById("settings"))}
      </nav>
      <div className="rail-actions">
        {offlineMessage && <div className="rail-offline-indicator" role="status" aria-label={offlineMessage} title={offlineMessage}>
          <WifiOff aria-hidden="true" />
          <span className="nav-label">{t("common.offline")}</span>
        </div>}
        {pwaUpdate.updateAvailable && <button className="rail-pwa-update-action" type="button" {...updateButton}
          disabled={updateButton.disabled && !collapsed}
          data-tooltip={collapsed ? (explainBlock ? t(pwaUpdate.hint) : updateButton["aria-label"]) : undefined}
          onClick={explainBlock ? (event) => {
            event.stopPropagation();
            show(event.currentTarget);
          } : updateButton.onClick}>
          <RefreshCw aria-hidden="true" className={pwaUpdate.applying ? "spin" : undefined} />
          <span className="nav-label">{t(pwaUpdate.applying ? "common.updatingApp" : "common.updateApp")}
            {pwaUpdate.hasDirtyForm && <small className="pwa-update-hint">{t(pwaUpdate.hint)}</small>}
          </span>
        </button>}
        <button type="button" aria-label={t("common.logout")} data-tooltip={collapsed ? t("common.logout") : undefined} onClick={onLogout}>
          <LogOut aria-hidden="true" />
          <span className="nav-label">{t("common.logout")}</span>
        </button>
      </div>
      {hint && <div className="rail-hint" data-keyboard={hint.keyboard} aria-hidden="true"
        style={{left: hint.left, "--rail-hint-y": `${hint.top}px`} as CSSProperties}>
        <span>{hint.privacy ? <>{privacyAction}<small>{privacyStatus}</small></> : hint.label}</span>
      </div>}
    </aside>
  );
}
