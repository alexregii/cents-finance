import {useState} from "react";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {ArrowUpDown, SlidersHorizontal, Plus, Search, X} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import {Input} from "../../ui/controls/FormField";
import {SegmentedControl, SegmentedItem} from "../../ui/controls/SegmentedControl";
import {useI18n} from "../../shared/i18n/catalog";
import {countLabel} from "./CatalogFeedback";
import type {CatalogFilters, CatalogKindFilter, CatalogStatusFilter} from "./catalogModel";

const STATUS_OPTIONS: ReadonlyArray<{id: CatalogStatusFilter; labelKey: `settings.cat.filter.${CatalogStatusFilter}`}> = [
  {id: "active", labelKey: "settings.cat.filter.active"},
  {id: "inactive", labelKey: "settings.cat.filter.inactive"},
  {id: "favorite", labelKey: "settings.cat.filter.favorite"},
  {id: "unused", labelKey: "settings.cat.filter.unused"},
  {id: "all", labelKey: "settings.cat.filter.all"},
];

const KIND_OPTIONS: ReadonlyArray<{id: CatalogKindFilter; labelKey: `settings.cat.kind.${CatalogKindFilter}`}> = [
  {id: "all", labelKey: "settings.cat.kind.all"},
  {id: "expense", labelKey: "settings.cat.kind.expense"},
  {id: "income", labelKey: "settings.cat.kind.income"},
];

type CatalogToolbarProps = {
  filters: CatalogFilters;
  change: (patch: Partial<CatalogFilters>) => void;
  reorderMode: boolean;
  onToggleReorderMode: () => void;
  onCreateCategory: () => void;
  visibleCount: number;
  groupCount: number;
};

export function CatalogToolbar({
  filters, change, reorderMode, onToggleReorderMode, onCreateCategory, visibleCount, groupCount,
}: CatalogToolbarProps) {
  const {t} = useI18n();
  const {query, filter, kindFilter} = filters;
  const [filtering, setFiltering] = useState(false);
  const status = t(STATUS_OPTIONS.find(({id}) => id === filter)?.labelKey ?? "settings.cat.filter.all");
  const kind = t(KIND_OPTIONS.find(({id}) => id === kindFilter)?.labelKey ?? "settings.cat.kind.all");
  const catCount = countLabel(visibleCount, t("settings.cat.categoryOne"), t("settings.cat.categoryMany"));
  const items = <T extends string>(options: readonly {id: T; labelKey: Parameters<typeof t>[0]}[], selected: T, select: (id: T) => void) =>
    options.map(({id, labelKey}) => <SegmentedItem key={id} selected={selected === id} onClick={() => select(id)}>{t(labelKey)}</SegmentedItem>);
  return (
    <div className="catalog-toolbar">
      <div className="catalog-toolbar-primary">
        <div className="catalog-search">
          <Search size={17} aria-hidden="true" />
          <Input
            aria-label={t("settings.cat.searchAria")}
            placeholder={t("settings.cat.searchPlaceholder")}
            value={query}
            onChange={(event) => change({query: event.target.value})}
          />
          {query ? (
            <button
              type="button"
              className="catalog-search-clear"
              aria-label={t("settings.cat.clearSearch")}
              onClick={() => change({query: ""})}
            >
              <X size={15} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <Button variant="primary" className="catalog-create-button" aria-label={t("settings.cat.newCategory")} title={t("settings.cat.newCategory")} aria-haspopup="dialog" onClick={(event) => {
          event.currentTarget.focus({preventScroll: true});
          onCreateCategory();
        }}>
          <Plus size={16} aria-hidden="true" />
          <span>{t("settings.cat.newCategory")}</span>
        </Button>
      </div>

      <div className="catalog-toolbar-controls">
        <Button className="catalog-filter-trigger" aria-haspopup="dialog" aria-label={t("settings.cat.filtersAria")}
          onClick={(event) => {
            event.currentTarget.focus({preventScroll: true});
            setFiltering(true);
          }}>
          <SlidersHorizontal size={17} aria-hidden="true" />
          <span>{status}{kindFilter !== "all" ? ` · ${kind}` : ""}</span>
        </Button>
        <div className="catalog-view-actions">
          <Button
            className={`catalog-utility-button ${reorderMode ? "is-active" : ""}`}
            aria-pressed={reorderMode}
            onClick={onToggleReorderMode}
          >
            <ArrowUpDown size={15} aria-hidden="true" />
            <span>{t(reorderMode ? "settings.cat.done" : "settings.cat.reorder")}</span>
          </Button>
        </div>
      </div>
      {filtering && <ActionSheet className="catalog-filter-sheet" title={t("settings.cat.filtersAria")} closeLabel={t("settings.cat.closeFilters")} onClose={() => setFiltering(false)}>
        <h3>{t("settings.cat.status")}</h3>
        <SegmentedControl className="catalog-filters" aria-label={t("settings.cat.filterByStatus")}>
          {items(STATUS_OPTIONS, filter, (filter) => change({filter}))}
        </SegmentedControl>
        <h3>{t("settings.cat.type")}</h3>
        <SegmentedControl className="catalog-kind-filters" aria-label={t("settings.cat.filterByKind")}>
          {items(KIND_OPTIONS, kindFilter, (kindFilter) => change({kindFilter}))}
        </SegmentedControl>
        <Button variant="primary" onClick={() => setFiltering(false)}>{t("settings.cat.viewCount", {label: catCount})}</Button>
      </ActionSheet>}
      <div className="catalog-summary-line" aria-live="polite">
        <span>
          {catCount}
          {groupCount > 0 && groupCount !== visibleCount ? t("settings.cat.inGroups", {label: countLabel(groupCount, t("settings.cat.groupOne"), t("settings.cat.groupMany"))}) : ""}
        </span>
        {reorderMode ? (
          <span className="catalog-reorder-hint">{t("settings.cat.reorderHint")}</span>
        ) : null}
      </div>
    </div>
  );
}
