import type {CSSProperties, DragEvent} from "react";
import {motion} from "motion/react";
import {ArrowDown, ArrowUp, GitMerge, GripVertical, List, Pencil, Plus, RotateCcw, Star, X} from "lucide-react";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import type {Category} from "../../shared/model/categories";
import {useI18n} from "../../shared/i18n/catalog";
import {joinClasses} from "../../ui/controls/joinClasses";
import {CatalogFeedback, countLabel} from "./CatalogFeedback";
import {Button, IconButton} from "../../ui/controls/Button";
import {OverflowMenu, OverflowMenuItem} from "../../ui/controls/OverflowMenu";
import type {CatalogGroup, MovableNeighbors} from "./catalogModel";
import type {useCatalogActions} from "./useCatalogActions";

type CatalogCategoryRowProps = {
  item: Category;
  group?: CatalogGroup;
  parentName: string | null;
  neighbors?: MovableNeighbors;
  reorderMode: boolean;
  focusCategoryId: number | null;
  reduceMotion: boolean;
  actions: ReturnType<typeof useCatalogActions>;
  onView?: () => void;
  onMerge?: () => void;
  onEdit: () => void;
  onCreateChild?: () => void;
};

function dropPositionAt(event: DragEvent<HTMLDivElement>) {
  event.preventDefault();
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientY > rect.top + rect.height / 2 ? "after" : "before";
}

// The preview belongs to this opening of the menu. Escape unmounts its button and lock.
function PreviewAction({item, actions}: Pick<CatalogCategoryRowProps, "item" | "actions">) {
  const {t} = useI18n();
  const [pending, run] = useAsyncAction();
  return <OverflowMenuItem keepOpen aria-disabled={pending || undefined} aria-busy={pending || undefined}
    onClick={(event) => {
      const control = event.currentTarget;
      void run(() => actions.previewDeactivation(item, control));
    }}>
    <X aria-hidden="true" />{t(pending ? "settings.cat.calculatingImpact" : "settings.cat.deactivate")}
  </OverflowMenuItem>;
}

export function CatalogCategoryRow({
  item, group, parentName, neighbors, reorderMode,
  focusCategoryId, reduceMotion, actions, onView, onMerge, onEdit, onCreateChild,
}: CatalogCategoryRowProps) {
  const {t} = useI18n();
  const {actionMenu, drag, setDrag, orderSaving, reactivatingId, preview, deactivationSaving} = actions;
  const isGroupRoot = group && !group.isOrphanChild;
  const childCount = group?.children.length ?? 0;
  const shownTransactions = isGroupRoot ? group.totalTransactions : item.transaction_count || 0;
  const moves = [
    {label: t("settings.cat.moveUp"), Icon: ArrowUp, target: neighbors?.previous, after: false},
    {label: t("settings.cat.moveDown"), Icon: ArrowDown, target: neighbors?.next, after: true},
  ];
  const moveProps = (target: number | undefined, after: boolean) => ({
    disabled: orderSaving || target === undefined,
    onClick: () => {if (target !== undefined) void actions.moveTo(item.id, target, after);},
  });
  const isMenuOpen = actionMenu?.id === item.id;
  const dropPosition = drag?.target?.id === item.id ? drag.target.position : null;
  const rowSaving = actions.rowSaving.has(item.id);
  const favoriteLabel = t(item.is_favorite ? "settings.cat.removeFav" : "settings.cat.addFav", {name: item.name});
  const childLabel = t("settings.cat.addChildAria", {name: item.name});
  const canCreateChild = isGroupRoot && item.active && onCreateChild;
  const focused = focusCategoryId === item.id;
  const rowClasses = joinClasses(
    "catalog-row", isGroupRoot ? "catalog-row--root" : "catalog-row--child",
    !item.active && "is-inactive", drag?.id === item.id && "is-dragging", focused && "is-route-target",
    dropPosition ? `is-drop-${dropPosition}` : undefined, reorderMode && "is-reorder-mode",
  );

  return (
    <motion.div
      layout="position"
      layoutDependency={actions.rowLayout}
      transition={reduceMotion ? {duration: 0} : {layout: {duration: 0.18, ease: [0.16, 1, 0.3, 1]}}}
      className={rowClasses}
      data-category-id={item.id}
      aria-current={focused ? "location" : undefined}
      tabIndex={focused ? -1 : undefined}
      draggable={item.active && !orderSaving}
      onDragStart={() => setDrag({id: item.id})}
      onDragEnd={() => setDrag(null)}
      onDragOver={(event) => {
        const position = dropPositionAt(event);
        if (!drag || drag.id === item.id || position === dropPosition) return;
        setDrag({id: drag.id, target: {id: item.id, position}});
      }}
      onDragLeave={() => setDrag((current) => current?.target?.id === item.id ? {id: current.id} : current)}
      onDrop={(event) => {
        const position = dropPositionAt(event);
        if (drag) void actions.moveTo(drag.id, item.id, position === "after");
      }}
      style={{
        "--catalog-depth": isGroupRoot ? 0 : 1,
        ...(isMenuOpen ? {"--catalog-menu-max-height": `${actionMenu.maxHeight}px`} : {}),
      } as CSSProperties}
    >
      <div className="catalog-row-leading">
        {item.active ? (
          <span className="catalog-grip" aria-hidden="true" title={t("settings.cat.dragReorder")}>
            <GripVertical size={16} />
          </span>
        ) : null}
        <span
          className={`category-swatch ${isGroupRoot ? "category-swatch--root" : ""}`}
          style={{background: item.color}}
          aria-hidden="true"
        />
      </div>

      <div className="catalog-name">
        <div className="catalog-name-line">
          <strong>{item.name}</strong>
          {group ? (
            <span className={`catalog-kind-tag ${item.kind === "income" ? "is-income" : "is-expense"}`}>
              {t(item.kind === "income" ? "settings.cat.income" : "settings.cat.expense")}
            </span>
          ) : null}
          {item.exclude_from_analytics ? <span className="catalog-state-tag">{t("settings.cat.noAnalytics")}</span> : null}
        </div>
        <small className="catalog-meta">
          {!item.active ? t("settings.cat.inactivePrefix") : ""}
          {group?.isOrphanChild && parentName ? t("settings.cat.insideParent", {name: parentName}) : ""}
          {childCount > 0 && `${countLabel(childCount, t("settings.cat.subcategoryOne"), t("settings.cat.subcategoryMany"))} · `}
          {countLabel(shownTransactions, t("settings.cat.movementOne"), t("settings.cat.movementMany"))}
        </small>
      </div>

      <div className="catalog-row-actions" role="group" aria-label={t("settings.cat.actionsAria", {name: item.name})}>
        {reorderMode && item.active ? (
          <div className="catalog-quick-reorder">
            {moves.map(({label, Icon, target, after}) => {
              const name = `${label} ${item.name}`;
              return <IconButton key={label} variant="subtle" aria-label={name} title={name} {...moveProps(target, after)}>
                <Icon size={16} />
              </IconButton>;
            })}
          </div>
        ) : null}

        {canCreateChild && !reorderMode ? (
          <IconButton
            variant="subtle"
            className="catalog-add-child-trigger"
            aria-label={childLabel}
            title={childLabel}
            onClick={onCreateChild}
          >
            <Plus size={15} />
          </IconButton>
        ) : null}

        <IconButton
          variant="subtle"
          className={item.is_favorite ? "favorite-active" : ""}
          aria-label={favoriteLabel}
          title={favoriteLabel}
          aria-disabled={rowSaving || undefined}
          aria-busy={(rowSaving && reactivatingId !== item.id) || undefined}
          onClick={(event) => void actions.toggleFavorite(item, event.currentTarget)}
        >
          <Star size={16} fill={item.is_favorite ? "currentColor" : "none"} />
        </IconButton>

        <OverflowMenu
          label={t("settings.cat.actionsAria", {name: item.name})}
          compact
          open={isMenuOpen}
          onOpenChange={(open) => actions.setActionMenuOpen(item.id, open)}
          placement={isMenuOpen ? actionMenu.placement : "bottom"}
        >
          <OverflowMenuItem disabled={rowSaving} onClick={onEdit}>
            <Pencil aria-hidden="true" />{t("common.edit")}
          </OverflowMenuItem>
          {onView && <OverflowMenuItem onClick={onView}>
            <List aria-hidden="true" />{t("settings.cat.viewMovements")}
          </OverflowMenuItem>}
          {onMerge && <OverflowMenuItem onClick={onMerge}>
            <GitMerge aria-hidden="true" />{t("settings.cat.mergeWith")}
          </OverflowMenuItem>}
          {canCreateChild ? (
            <OverflowMenuItem onClick={onCreateChild}>
              <Plus aria-hidden="true" />{t("settings.cat.newSubcategory")}
            </OverflowMenuItem>
          ) : null}
          {item.active ? (
            <>
              {moves.map(({label, Icon, target, after}) => (
                <OverflowMenuItem key={label} {...moveProps(target, after)}>
                  <Icon aria-hidden="true" />{t("settings.cat.movePos", {label})}
                </OverflowMenuItem>
              ))}
              {isMenuOpen && <PreviewAction item={item} actions={actions} />}
            </>
          ) : (
            <OverflowMenuItem
              disabled={rowSaving || reactivatingId !== null}
              aria-busy={reactivatingId === item.id || undefined}
              onClick={(event) => {
                const trigger = event.currentTarget.closest(".catalog-row")?.querySelector<HTMLButtonElement>(".ui-overflow-menu__trigger");
                if (trigger) void actions.reactivate(item, trigger);
              }}
            >
              <RotateCcw aria-hidden="true" />{t(reactivatingId === item.id ? "settings.cat.reactivating" : "settings.cat.reactivate")}
            </OverflowMenuItem>
          )}
        </OverflowMenu>
      </div>

      <CatalogFeedback className="catalog-feedback" feedback={actions.rowFeedback[item.id]} reduceMotion={reduceMotion} />

      {preview?.id === item.id ? (
        <motion.div
          className="inline-confirm catalog-row-confirm"
          initial={reduceMotion ? false : {height: 0, opacity: 0}}
          animate={{height: "auto", opacity: 1}}
          transition={{duration: reduceMotion ? 0 : 0.16}}
          style={{overflow: "hidden"}}
        >
          <strong>{t("settings.cat.confirmDeactivate", {name: preview.name})}</strong>
          <span>
            {countLabel(preview.impact.transactions, t("settings.cat.movementOne"), t("settings.cat.movementMany"))} · {countLabel(preview.impact.budgets, t("settings.cat.budgetOne"), t("settings.cat.budgetMany"))} ·{" "}
            {countLabel(preview.impact.rules, t("settings.cat.ruleOne"), t("settings.cat.ruleMany"))} · {countLabel(preview.impact.imports, t("settings.cat.importOne"), t("settings.cat.importMany"))}
          </span>
          <div className="inline-actions">
            <Button variant="secondary" aria-disabled={deactivationSaving || undefined} onClick={actions.cancelDeactivation}>{t("common.cancel")}</Button>
            <Button variant="primary" aria-disabled={deactivationSaving || undefined} aria-busy={deactivationSaving || undefined} onClick={actions.confirmDeactivation}>
              {t(deactivationSaving ? "settings.cat.deactivating" : "settings.cat.confirmDeactivation")}
            </Button>
          </div>
          {preview.error && <CatalogFeedback className="catalog-inline-feedback" feedback={{kind: "error", message: preview.error}} reduceMotion={reduceMotion} />}
        </motion.div>
      ) : null}
    </motion.div>
  );
}
