import {useDesktop} from "../../shared/hooks/useDesktop";
import {useCallback, useLayoutEffect, useRef, useState, type ReactNode} from "react";
import {ArrowLeft, Bot, ChevronRight, Database, FileSpreadsheet, Shield, Tag} from "lucide-react";
import {LoadingPanel, StatusBanner} from "../../shared/components/ui";
import {useRetryFocus} from "../../shared/hooks/useRetryFocus";
import {ViewLoadError} from "../../shared/components/ViewLoadError";
import {AdvancedCatalog} from "./AdvancedCatalog";
import {AutomationsView} from "./AutomationsView";
import {CategoryEditor, useCategoryEditor} from "./CategoryEditor";
import {CsvProfilesPanel} from "./CsvProfilesPanel";
import {McpPanel} from "./McpPanel";
import {OfflineDataPanel} from "./OfflineDataPanel";
import {RecoveryPanel} from "./RecoveryPanel";
import {SecurityPanel} from "./SecurityPanel";
import {useSettingsData} from "./useSettingsData";
import type {Category} from "../../shared/model/categories";
import type {Account, Connection} from "../../shared/model/accounts";
import {QuickPreferences, type GlobalPreferencesPanelProps} from "./GlobalPreferencesPanel";
import {Button} from "../../ui/controls/Button";
import {SegmentedControl, SegmentedItem} from "../../ui/controls/SegmentedControl";
import {visibleSectionsFor, visit, type ClassificationView, type SettingsSection} from "./settingsRoute";
import {useSettingsCategories} from "./useSettingsCategories";
import {OperationalStatusPanel} from "./OperationalStatusPanel";
import {useI18n} from "../../shared/i18n/catalog";

type SettingsViewProps = {
  isActive?: boolean;
  demoMode?: boolean;
  categories?: Category[];
  accounts?: Account[];
  connections?: Connection[];
  routeKey?: string;
  navigateSettings?: (search: URLSearchParams, history?: "push" | "replace") => void;
  onReviewRule?: (id: number) => void;
  onViewCategory?: (id: number) => void;
  onImport?: () => void;
  onCategoriesChanged?: () => Promise<void>;
  globalPreferences?: GlobalPreferencesPanelProps;
};

const sectionIcons = {classification: Tag, imports: FileSpreadsheet, data: Database, security: Shield, mcp: Bot};
const noCategories: Category[] = [];
const hidden = (value: boolean) => ({hidden: value, "aria-hidden": value, inert: value});

function CategoryCatalog({catalog, setStatus, onViewCategory, navigateSettings, visible}: Pick<SettingsViewProps, "onViewCategory" | "navigateSettings"> & {catalog: ReturnType<typeof useSettingsCategories>; visible: boolean; setStatus: (value: string) => void}) {
  const {categories, refresh, categoryId} = catalog;
  const editor = useCategoryEditor({categories, load: () => refresh(), setStatus});
  return <>
    {visible && <CategoryEditor {...editor} />}
    <AdvancedCatalog
      categories={categories} onIncludeInactive={catalog.loadAll} catalogLoading={catalog.catalogLoading}
      onViewCategory={onViewCategory} onRefresh={refresh}
      onLocateCategory={navigateSettings && ((id) => navigateSettings(new URLSearchParams({category: String(id)}), "push"))}
      focusCategoryId={categoryId}
      onCreateCategory={(parentId) => editor.edit(undefined, parentId)}
      onEditCategory={editor.edit}
    />
  </>;
}

export function SettingsView({
  categories = noCategories, accounts = [], connections = [], routeKey, navigateSettings, isActive = true, demoMode = false,
  onReviewRule, onViewCategory, onImport, onCategoriesChanged = async () => undefined, globalPreferences,
}: SettingsViewProps) {
  const {t} = useI18n();
  const [compact, setCompact] = useState(false);
  const desktop = useDesktop() && !compact;
  const measure = useCallback((view: HTMLDivElement | null) => {
    if (!view || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (view.clientWidth) setCompact(view.clientWidth < 42 * parseFloat(getComputedStyle(document.documentElement).fontSize));
    });
    observer.observe(view);
    return () => observer.disconnect();
  }, []);
  const visibleSections = visibleSectionsFor(demoMode);
  const source = routeKey || window.location.href;
  const [page, setPage] = useState(() => visit(source, undefined, source, demoMode));
  if (page.source !== source || page.demoMode !== demoMode) setPage(visit(source, page.visited, source, demoMode));
  const {section, classification, visited} = page;
  const previous = useRef(section);
  const layout = useRef(desktop);
  const navigationFocus = useRef<HTMLElement | null>(null);
  const [status, setStatus] = useState("");
  const {imports, error, loading, load} = useSettingsData(visited.has("imports"));
  const retryImports = useRetryFocus(load, {
    active: isActive && section === "imports", loading,
    target: error ? ".load-error-panel button" : ".settings-import-profiles .section-header button",
  });
  const catalog = useSettingsCategories(page.categoryId, categories, onCategoriesChanged);
  const unavailable = catalog.status === "missing" || catalog.status === "error";

  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = section;
    const resized = layout.current !== desktop;
    layout.current = desktop;
    if (section !== from) setStatus("");
    if (desktop && section !== from && isActive) window.scrollTo({top: 0, behavior: "instant"});
    if (resized && section === from) {
      const last = navigationFocus.current;
      if (!isActive || !last || (document.activeElement !== last && document.activeElement !== document.body)) return;
      const id = last.dataset.settingsSection ?? last.dataset.settingsIndexSection ?? section ?? "appearance";
      const target = desktop ? `[data-settings-section="${id}"]` : section ? ".settings-back"
        : id === "appearance" ? ".settings-theme" : `[data-settings-index-section="${id}"]`;
      document.querySelector<HTMLElement>(target)?.focus();
      return;
    }
    if (catalog.categoryId !== null) {
      document.querySelector<HTMLElement>(`.catalog-row[data-category-id="${catalog.categoryId}"]`)?.focus();
      return;
    }
    const focus = (selector: string) => {
      const target = document.querySelector<HTMLElement>(selector);
      target?.focus({preventScroll: true});
      target?.scrollIntoView?.({block: "nearest", behavior: "instant"});
    };
    if (unavailable) focus("[data-category-route-recovery]");
    else if (section !== from && catalog.status === "idle") {
      if (desktop) focus(`[data-settings-section="${section ?? "appearance"}"]`);
      else if (!section) focus(`[data-settings-index-section="${from}"]`);
      else if (!document.querySelector(".settings-secondary-nav")?.getClientRects().length) focus(".settings-back");
      else if (!from) focus(`[data-settings-section="${section}"]`);
    }
  }, [page.href, section, catalog.categoryId, catalog.status, unavailable, desktop, isActive]);

  const go = (next: SettingsSection | null, view: ClassificationView = "categories") => {
    const url = new URL(source);
    url.search = "";
    if (next) url.searchParams.set("settings_section", next);
    if (view === "rules") url.searchParams.set("focus", "rules");
    setPage(visit(source, visited, url.href, demoMode));
    navigateSettings?.(url.searchParams, section ? "replace" : "push");
  };

  const sectionLink = ({id, title, description}: typeof visibleSections[number], index: boolean) => {
    const Icon = sectionIcons[id];
    const label = <><strong>{title}</strong><small>{description}</small></>;
    return index
      ? <Button key={id} className="settings-index-link" data-settings-index-section={id} onClick={() => go(id)}>
          <Icon aria-hidden="true" /><span>{label}</span><ChevronRight aria-hidden="true" />
        </Button>
      : <button type="button" key={id} data-settings-section={id} aria-current={section === id ? "page" : undefined} onClick={() => go(id)}>
          {label}
        </button>;
  };

  const panels: Record<SettingsSection, ReactNode> = {
    classification: <>
      <SegmentedControl className="settings-classification-switch" aria-label={t("settings.classificationViews")}>
        <SegmentedItem selected={classification === "categories"} onClick={() => go("classification")}>{t("settings.categories")}</SegmentedItem>
        <SegmentedItem selected={classification === "rules"} onClick={() => go("classification", "rules")}>{t("settings.rules")}</SegmentedItem>
      </SegmentedControl>
      {visited.has("categories") && (
        <div className="settings-catalog-context" {...hidden(classification !== "categories")}>
          <h2 className="sr-status">{t("settings.categories")}</h2>
          {catalog.status === "loading" && <p className="sr-status" role="status">{t("settings.loadingCategory")}</p>}
          {catalog.catalogError && <div role="alert" className="inline-confirm">
            <p>{t("settings.cat.loadError")}</p>
            <Button variant="secondary" onClick={catalog.retry}>{t("common.retry")}</Button>
          </div>}
          {unavailable && <div role="alert" className="inline-confirm">
            <p>{t(catalog.status === "missing" ? "settings.categoryNotFound" : "settings.categoryCheckError")}</p>
            <div className="inline-actions">
              {catalog.status === "error" && <Button variant="secondary" onClick={catalog.retry}>{t("common.retry")}</Button>}
              <Button data-category-route-recovery variant="primary" onClick={() => {
                go("classification");
                document.querySelector<HTMLElement>(".catalog-tree")?.focus({preventScroll: true});
              }}>{t("settings.backToCatalog")}</Button>
            </div>
          </div>}
          <CategoryCatalog visible={isActive && section === "classification" && classification === "categories"} navigateSettings={navigateSettings} onViewCategory={onViewCategory} catalog={catalog} setStatus={setStatus} />
        </div>
      )}
      {visited.has("rules") && (
        <div {...hidden(classification !== "rules")}>
          <AutomationsView
            categories={catalog.categories} accounts={accounts} routeKey={source}
            visible={isActive && section === "classification" && classification === "rules"}
            privateAmounts={globalPreferences?.preferences.privacyMode}
            onReviewRule={onReviewRule} onCategoriesChanged={onCategoriesChanged}
          />
        </div>
      )}
    </>,
    imports: imports
      ? <CsvProfilesPanel visible={isActive && section === "imports"} onImport={onImport} imports={imports} load={load} setStatus={setStatus} />
      : error ? <ViewLoadError title={t("settings.csvImport")} message={error} onRetry={retryImports} /> : <LoadingPanel label={t("settings.loadingCsvProfiles")} />,
    data: <>
      <OperationalStatusPanel connections={connections} />
      {section === "data" && <OfflineDataPanel />}
      <RecoveryPanel />
    </>,
    security: isActive && section === "security" ? <SecurityPanel setStatus={setStatus} /> : null,
    mcp: isActive && section === "mcp" && !demoMode ? <McpPanel /> : null,
  };

  return (
    <div ref={measure} className="view-stack settings-view" data-desktop={desktop || undefined} aria-busy={section === "imports" && loading}
      onFocusCapture={event => {
        navigationFocus.current = event.target.closest("[data-settings-section], [data-settings-index-section], .settings-back");
      }}>
      {status && <StatusBanner message={status} />}
      {desktop && <nav className="settings-secondary-nav" aria-label={t("settings.navLabel")}>
        <h2>{t("settings.management")}</h2>
        <button type="button" data-settings-section="appearance" aria-current={!section ? "page" : undefined} onClick={() => go(null)}>
          <strong>{t("settings.appearancePrivacy")}</strong>
        </button>
        {visibleSections.map((entry) => sectionLink(entry, false))}
      </nav>}
      <div className="settings-index" {...hidden(section !== null)}>
        {globalPreferences && <QuickPreferences {...globalPreferences} active={isActive && section === null} />}
        {!desktop && <nav aria-label={t("settings.navLabel")}>
          <h2 className="settings-compact-title">{t("settings.preferences")}</h2>
          <hgroup className="settings-wide-heading">
            <h2>{t("settings.management")}</h2>
            <p>{t("settings.managementHelp")}</p>
          </hgroup>
          <div className="settings-options">
            {visibleSections.map((entry) => sectionLink(entry, true))}
          </div>
        </nav>}
        <section className="settings-credits">
          <h2>{t("settings.credits")}</h2>
          <p>Cents {t("brand.footer")}</p>
          <a href="https://github.com/alexregii/cents-finance" rel="noreferrer" target="_blank">GitHub</a>
        </section>
      </div>
      <div className="settings-detail-shell" {...hidden(section === null)}>
        <Button variant="secondary" className="settings-back" onClick={() => go(null)}>
          <ArrowLeft aria-hidden="true" />{t("settings.backToSettings")}
        </Button>
        <div className="settings-detail-layout">
          {!desktop && <nav className="settings-secondary-nav" aria-label={t("settings.navLabel")}>
            {visibleSections.map((entry) => sectionLink(entry, false))}
          </nav>}
          <div className="settings-detail-content">
            {visibleSections.map(({id, title}) => visited.has(id) && (
              <section key={id} aria-label={title} data-focus-fallback={id === "imports" ? "csv-import csv-profiles" : undefined}
                {...hidden(section !== id)}>{panels[id]}</section>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
