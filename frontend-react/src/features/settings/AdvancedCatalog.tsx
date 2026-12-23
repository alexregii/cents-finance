import {useMemo, useRef, useState} from "react";
import {useReducedMotion} from "motion/react";
import {useI18n} from "../../shared/i18n/catalog";
import {CatalogFeedback} from "./CatalogFeedback";
import type {Category} from "../../shared/model/categories";
import type {CategoryRule} from "./types";
import {CatalogMaintenancePanel} from "./CatalogMaintenancePanel";
import {CatalogToolbar} from "./CatalogToolbar";
import {CatalogCategoryRow} from "./CatalogCategoryRow";
import {CatalogEmbeddedRules} from "./CatalogEmbeddedRules";
import {CategoryMergeSheet} from "./CategoryMergeSheet";
import {useCatalogActions} from "./useCatalogActions";
import {buildCatalogGroups, filterCatalogCategories, movableNeighbors, type CatalogFilters, type CatalogGroup} from "./catalogModel";

type AdvancedCatalogProps = {
  categories: Category[];
  rules: CategoryRule[];
  onRefresh: (activation?: Category) => Promise<void>;
  onCategoryUpdated?: (category: Category) => void;
  setStatus: (value: string) => void;
  showRules?: boolean;
  onCreateCategory?: (parentId?: number | null) => void;
  onEditCategory?: (category: Category) => void;
  onViewCategory?: (id: number) => void;
  onLocateCategory?: (id: number) => void;
  focusCategoryId?: number | null;
};

export function AdvancedCatalog({
  categories, rules, onRefresh, onCategoryUpdated, setStatus, showRules = true, onViewCategory, onLocateCategory,
  onCreateCategory = () => undefined, onEditCategory = () => undefined, focusCategoryId = null,
}: AdvancedCatalogProps) {
  const {t} = useI18n();
  const [mergeSource, setMergeSource] = useState<Category | null>(null);
  const [filters, setFilters] = useState<CatalogFilters>({query: "", filter: "active", kindFilter: "all"});
  const [reorderMode, setReorderMode] = useState(false);
  const [order, setOrder] = useState<{source: Category[]; sorted: Category[]} | null>(null);
  const tree = useRef<HTMLElement>(null);
  const reduceMotion = Boolean(useReducedMotion());

  // A fresh catalog owns both its parent links and its order.
  const ordered = order?.source === categories ? order.sorted : categories;
  const eligible = useMemo(() => {
    const parents = new Set(ordered.filter((item) => item.active).map((item) => item.parent_id));
    const peers = {income: 0, expense: 0};
    for (const item of ordered) if (item.active && !item.merged_into) peers[item.kind]++;
    return (item: Category) => item.active && !item.merged_into && !parents.has(item.id) && peers[item.kind] > 1;
  }, [ordered]);
  const names = useMemo(() => new Map(ordered.map((item) => [item.id, item.name])), [ordered]);
  const {visibleIds, groups, neighbors} = useMemo(() => {
    const visible = filterCatalogCategories(ordered, {...filters, focusCategoryId});
    const visibleIds = new Set(visible.map((item) => item.id));
    const groups = buildCatalogGroups(visible, visibleIds);
    return {visibleIds, groups, neighbors: movableNeighbors(visible)};
  }, [ordered, filters, focusCategoryId]);

  const actions = useCatalogActions({
    categories: ordered, visibleIds, filters, tree, onRefresh, onCategoryUpdated,
    setOrder: (sorted) => setOrder(sorted && {source: categories, sorted}),
  });

  const renderCategoryRow = (item: Category, group?: CatalogGroup) => (
    <CatalogCategoryRow
      key={item.id}
      item={item}
      group={group}
      parentName={item.parent_id ? names.get(item.parent_id) ?? t("settings.cat.otherCategory") : null}
      neighbors={neighbors.get(item.id)}
      reorderMode={reorderMode}
      focusCategoryId={focusCategoryId}
      reduceMotion={reduceMotion}
      actions={actions}
      onView={onViewCategory && (() => onViewCategory(item.id))}
      onMerge={eligible(item) ? () => setMergeSource(item) : undefined}
      onEdit={() => onEditCategory(item)}
      onCreateChild={group && !item.parent_id ? () => onCreateCategory(item.id) : undefined}
    />
  );

  return (
    <div className={`catalog-manager ${actions.drag ? "is-reordering-drag" : ""}`}>
      <CatalogToolbar
        filters={filters}
        change={(patch) => setFilters((current) => ({...current, ...patch}))}
        reorderMode={reorderMode}
        onToggleReorderMode={() => setReorderMode((value) => !value)}
        onCreateCategory={onCreateCategory}
        visibleCount={visibleIds.size}
        groupCount={groups.length}
      />
      {actions.orderSaving ? <div className="catalog-order-status" role="status">{t("settings.cat.savingOrder")}</div> : null}
      <div className="catalog-layout">
        <section
          ref={tree}
          className="catalog-tree"
          tabIndex={-1}
          aria-label={t("settings.cat.treeAria")}
        >
          {groups.length ? (
            <div key="groups" className="catalog-groups">
              {groups.map((group) => (
                <div key={group.root.id} className={`catalog-group ${group.children.length ? "has-children" : ""}`}>
                  {renderCategoryRow(group.root, group)}
                  {group.children.length > 0 && (
                    <div className="catalog-group-children">
                      {group.children.map((child) => renderCategoryRow(child))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state empty-state--plain">{t("settings.cat.emptyFilter")}</div>
          )}
          <CatalogFeedback className="catalog-tree-feedback" feedback={actions.catalogFeedback} reduceMotion={reduceMotion} />
        </section>
        <CatalogMaintenancePanel reduceMotion={reduceMotion} onLocate={onLocateCategory} categories={categories} />
        {mergeSource && <CategoryMergeSheet source={mergeSource} categories={categories} onRefresh={onRefresh}
          onClose={() => {
            if (!tree.current?.querySelector(`[data-category-id="${mergeSource.id}"]`)) tree.current?.focus({preventScroll: true});
            setMergeSource(null);
          }} />}
      </div>
      {showRules ? <CatalogEmbeddedRules rules={rules} onRefresh={onRefresh} setStatus={setStatus} /> : null}
    </div>
  );
}
