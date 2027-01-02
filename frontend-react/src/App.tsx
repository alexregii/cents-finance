import {useCallback, useEffect, useLayoutEffect, useMemo, useState} from "react";
import {useAppBootstrap} from "./app/hooks/useAppBootstrap";
import {useAppNavigation} from "./app/hooks/useAppNavigation";
import {prefetchDatabaseScreen} from "./app/prefetchScreenData";
import {useMoreSheet} from "./app/hooks/useMoreSheet";
import {useOfflineStatus} from "./app/hooks/useOfflineStatus";
import {usePwaUpdate} from "./app/hooks/usePwaUpdate";
import {useUnhandledAppError} from "./app/hooks/useUnhandledAppError";
import {AuthGate} from "./app/auth/AuthGate";
import {useDesktop} from "./shared/hooks/useDesktop";
import {useStoredBoolean} from "./shared/hooks/useStoredBoolean";
import {setPrivacyMode} from "./format";
import {sectionById, sectionDefinitions} from "./app/sections";
import {parseRoute} from "./shared/lib/navigation";
import {isTransactionIntentHref} from "./shared/lib/transactionIntent";
import type {SectionRuntime} from "./app/contracts";
import {SectionToolsHost} from "./shared/components/SectionTools";
import {AppContent} from "./app/shell/AppContent";
import {AppHeader} from "./app/shell/AppHeader";
import {DesktopRail} from "./app/shell/DesktopRail";
import {MobileNavigation} from "./app/shell/MobileNavigation";
import {MoreSheet} from "./app/shell/MoreSheet";
import {CommandPalette} from "./app/shell/CommandPalette";
import {useInputModality} from "./ui/foundations/useInputModality";
import {readAppPreferences, writeAppPreferences} from "./shared/lib/appPreferences";
import {useI18n} from "./shared/i18n/catalog";

export function App() {
  return <AuthGate>{(logout, meta) => <AuthenticatedApp onLogout={logout} demoMode={Boolean(meta?.demoMode)} />}</AuthGate>;
}

function AuthenticatedApp({onLogout, demoMode}: {onLogout: () => Promise<void>; demoMode: boolean}) {
  const {t} = useI18n();
  const offline = useOfflineStatus();
  const pwaUpdate = usePwaUpdate();
  const bootstrapState = useAppBootstrap(offline.clear);
  const {clearError, ensureOptions, reportError} = bootstrapState;
  const more = useMoreSheet();
  const onNavigate = useCallback(() => {
    clearError();
    more.close();
  }, [clearError, more.close]);
  const navigation = useAppNavigation({
    ready: Boolean(bootstrapState.bootstrap),
    onNavigate,
    onOpenNewMovement: more.close,
    onPreload: prefetchDatabaseScreen,
  });
  const movementsReady = navigation.cachedTabs.includes("transactions");
  useEffect(() => {
    if (!movementsReady) return;
    ensureOptions().catch((reason) => {
      if (navigation.activeTab !== "transactions" || reason?.name === "AbortError") return;
      reportError(reason instanceof Error ? reason.message : t("app.optionsLoadError"));
    });
  }, [ensureOptions, movementsReady, navigation.activeTab, reportError, t]);
  useUnhandledAppError(reportError);

  const inputModalityRef = useInputModality<HTMLDivElement>();
  const [railCollapsed, setRailCollapsed] = useStoredBoolean("app.desktop-rail.collapsed", false);
  const [appPreferences, setAppPreferences] = useState(() => readAppPreferences().preferences);
  const [savedPreferences, setSavedPreferences] = useState(appPreferences);
  const [toolsHost, setToolsHost] = useState<HTMLDivElement | null>(null);
  const openCommandPalette = useCallback(() => setCommandPaletteOpen(true), []);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const privacyMode = appPreferences.privacyMode;
  const desktop = useDesktop();
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previousTheme = root.getAttribute("data-theme");
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const previousColor = themeColor?.content;
    root.setAttribute("data-theme", appPreferences.theme);
    if (themeColor) themeColor.content = getComputedStyle(root).backgroundColor;
    return () => {
      if (themeColor && previousColor !== undefined) themeColor.content = previousColor;
      if (previousTheme === null) root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", previousTheme);
    };
  }, [appPreferences.theme, desktop]);
  const updateAppPreferences = useCallback((next: typeof appPreferences) => {
    const result = writeAppPreferences(next);
    setAppPreferences(next);
    if (result.persisted) setSavedPreferences(next);
    return result;
  }, []);
  setPrivacyMode(privacyMode);
  const togglePrivacyMode = () => updateAppPreferences({...appPreferences, privacyMode: !privacyMode});
  const activeSection = sectionById(navigation.activeTab);
  const persistentAppError = bootstrapState.bootstrap ? bootstrapState.error : "";
  const {bootstrap, options, reload} = bootstrapState;
  const pendingReviews = bootstrap?.review.total_pending_count ?? 0;
  const actionRuntime = useMemo(() => ({...navigation, reload}), [navigation, reload]);
  const runtime = useMemo<SectionRuntime | null>(() => bootstrap && ({
    ...actionRuntime, bootstrap, options, privacyMode, demoMode, appPreferences, savedPreferences, updateAppPreferences,
  }), [actionRuntime, bootstrap, options, privacyMode, demoMode, appPreferences, savedPreferences, updateAppPreferences]);
  const {action} = activeSection;
  const sectionAction = activeSection.id === "planning" || activeSection.id === "accounts" ? (
    <button className="app-section-action" type="button" onClick={async () => {
      more.close();
      try {
        await action.onClick(actionRuntime);
      } catch (reason) {
        reportError(reason instanceof Error ? reason.message : t("app.accountsRefreshError"));
      }
    }}>
      <action.Icon aria-hidden="true" />
      {action.label}
    </button>
  ) : null;
  const host = useMemo(() => ({element: toolsHost, openCommandPalette}), [toolsHost, openCommandPalette]);
  const logout = () => {
    void onLogout().catch((reason: unknown) => {
      bootstrapState.reportError(reason instanceof Error ? reason.message : t("app.logoutError"));
    });
  };

  return (
    <div ref={inputModalityRef} data-section={activeSection.id} data-theme={appPreferences.theme} className={`app-frame${railCollapsed ? " is-rail-collapsed" : ""}${privacyMode ? " is-privacy-mode" : ""}`}>
      <a className="skip-link" href="#main-content">{t("common.skipToContent")}</a>
      <DesktopRail
        offlineMessage={offline.message}
        pwaUpdate={pwaUpdate}
        navigation={navigation}
        pendingReviews={pendingReviews}
        collapsed={railCollapsed}
        toggleCollapsed={() => setRailCollapsed((current) => !current)}
        openCommandPalette={openCommandPalette}
        privacyMode={privacyMode}
        privacyPending={privacyMode !== savedPreferences.privacyMode}
        togglePrivacyMode={togglePrivacyMode}
        onLogout={logout}
      />
      <AppHeader
        offlineMessage={offline.message}
        pwaUpdate={pwaUpdate}
        activeLabel={activeSection.label}
        navigation={navigation}
        sectionAction={sectionAction}
        appError={persistentAppError}
        toolsRef={setToolsHost}
        openCommandPalette={openCommandPalette}
      />
      <SectionToolsHost value={host}>
        <AppContent bootstrapState={bootstrapState} runtime={runtime} />
      </SectionToolsHost>
      <MobileNavigation updateAvailable={pwaUpdate.updateAvailable} navigation={navigation} pendingReviews={pendingReviews} more={more} />
      <MoreSheet more={more} pwaUpdate={pwaUpdate} navigation={navigation} sectionAction={sectionAction} privacyMode={privacyMode} togglePrivacyMode={togglePrivacyMode} onLogout={logout} />
      <CommandPalette
        demoMode={demoMode}
        open={commandPaletteOpen}
        onOpen={openCommandPalette}
        onClose={() => setCommandPaletteOpen(false)}
        sections={sectionDefinitions}
        runtime={actionRuntime}
        privacyMode={privacyMode}
        togglePrivacyMode={togglePrivacyMode}
        onOpenHref={(href) => {
          if (isTransactionIntentHref(href)) {
            navigation.openTransactionIntent(href, {history: parseRoute().tab === "transactions" ? "replace" : "push"});
            return;
          }
          const route = new URL(href, window.location.origin);
          const target = parseRoute(route).tab;
          const categoryDeepLink = target === "settings" && route.searchParams.has("category");
          navigation.navigate(target, {search: route.searchParams, hash: route.hash, history: categoryDeepLink || target !== navigation.activeTab ? "push" : "replace"});
        }}
      />
      <div className="sr-status" aria-live="polite" aria-atomic="true">
        {bootstrapState.bootstrap ? t("common.appLoaded") : t("common.loading")}
      </div>
    </div>
  );
}
