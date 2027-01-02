import {memo, Suspense, type MouseEvent} from "react";
import {RefreshCw, ShieldCheck} from "lucide-react";
import {ErrorBanner, LoadingPanel, Panel} from "../../shared/components/ui";
import {Button} from "../../ui/controls/Button";
import {errorMessage} from "../../shared/lib/errors";
import type {SectionContent, SectionRuntime} from "../contracts";
import type {Tab} from "../../shared/lib/navigation";
import type {AppBootstrapController} from "../hooks/useAppBootstrap";
import {sectionById} from "../sections";
import {isTransactionIntentHref} from "../../shared/lib/transactionIntent";
import {t, useI18n} from "../../shared/i18n/catalog";

// A filter change or opening the command palette should leave retained screens alone.
const AppSection = memo(function AppSection({tab, ...content}: SectionContent & {tab: Tab}) {
  return <Suspense fallback={<LoadingPanel label={t("common.loadingSection")} />}>
    {sectionById(tab).render(content)}
  </Suspense>;
});

function renderSection(tab: Tab, runtime: SectionRuntime, validatingCache = false) {
  const {activeTab, cachedRoutes, cachedTabs, preload, routeKey, newMovementToken, planningComposerToken, options, ...content} = runtime;
  return <AppSection {...content} tab={tab} isActive={activeTab === tab}
    validatingCache={tab === "dashboard" && validatingCache}
    routeKey={cachedRoutes[tab] ?? routeKey}
    options={tab === "transactions" ? options : null}
    newMovementToken={tab === "transactions" ? newMovementToken : 0}
    planningComposerToken={tab === "planning" ? planningComposerToken : 0}
  />;
}

export function AppContent({bootstrapState, runtime}: {
  bootstrapState: AppBootstrapController;
  runtime: SectionRuntime | null;
}) {
  const {t: tr} = useI18n();
  const {bootstrap, error, reload, reportError, clearError} = bootstrapState;
  const cachedTabs = runtime?.cachedTabs ?? [];
  const handleAppLink = (event: MouseEvent<HTMLElement>) => {
    if (!runtime || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    // Pointer activation in WebKit does not always focus the history trigger.
    const action = target.closest<HTMLElement>(":is(.dashboard-more-content, .stats-view, .planning-payment-actions) [data-history-focus]");
    action?.focus({preventScroll: true});
    const link = target.closest<HTMLAnchorElement>("a[href]");
    if (!link || link.target || link.hasAttribute("download")) return;
    const search = new URLSearchParams(link.search);
    const tab = search.get("tab");
    if (link.origin === location.origin && link.pathname === "/" &&
      (tab === "accounts" || (action && (tab === "planning" || tab === "review")))) {
      event.preventDefault();
      runtime.navigate(tab, {search, hash: link.hash});
    } else if (isTransactionIntentHref(link.href)) {
      event.preventDefault();
      runtime.openTransactionIntent(link.href);
    }
  };
  const refresh = async (): Promise<void> => {
    clearError();
    try {
      await reload();
      clearError();
    } catch (reason) {
      reportError(errorMessage(reason, tr("app.loadError")));
    }
  };
  return (
    <main id="main-content" className="app-shell" tabIndex={-1} onClickCapture={handleAppLink}>
      {error && !bootstrap ? <ErrorBanner message={error} /> : null}
      {!bootstrap ? (
        error ? (
          <Panel className="offline-empty">
            <ShieldCheck aria-hidden="true" />
            <h2>{navigator.onLine ? tr("app.loadErrorTitle") : tr("app.offlineNoDataTitle")}</h2>
            <p>{navigator.onLine ? tr("app.loadErrorDetail") : tr("app.offlineNoDataDetail")}</p>
            <Button variant="primary" onClick={refresh}>
              <RefreshCw aria-hidden="true" />
              {tr("common.retry")}
            </Button>
          </Panel>
        ) : <LoadingPanel label={tr("common.loadingApp")} />
      ) : null}
      {runtime && cachedTabs.length ? (
        <div className="database-screen-cache">
          {cachedTabs.map((tab) => {
            const hidden = tab !== runtime.activeTab;
            return (
              <div
                key={tab}
                className={`motion-page${hidden ? " database-screen-cache__inactive" : ""}`}
                data-cached-tab={tab}
                aria-hidden={hidden}
                inert={hidden}
              >
                {renderSection(tab, runtime)}
              </div>
            );
          })}
        </div>
      ) : null}
      {runtime && !cachedTabs.includes(runtime.activeTab) ? (
        <div key={runtime.activeTab} className="motion-page">
          {renderSection(runtime.activeTab, runtime, bootstrapState.validatingCache)}
        </div>
      ) : null}
    </main>
  );
}
