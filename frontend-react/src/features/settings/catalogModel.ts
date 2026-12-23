import type {Category} from "../../shared/model/categories";

export type CatalogStatusFilter = "all" | "active" | "inactive" | "favorite" | "unused";
export type CatalogKindFilter = "all" | "expense" | "income";
export type CatalogFilters = {query: string; filter: CatalogStatusFilter; kindFilter: CatalogKindFilter};
export type CatalogGroup = {
  root: Category;
  children: Category[];
  totalTransactions: number;
  isOrphanChild: boolean;
};
export type MovableNeighbors = {previous?: number; next?: number};

function byParent(categories: Category[]) {
  const groups = new Map<number | null, Category[]>();
  for (const item of categories) {
    const siblings = groups.get(item.parent_id);
    if (siblings) siblings.push(item);
    else groups.set(item.parent_id, [item]);
  }
  return groups;
}

const displayOrder = (a: Category, b: Category) => a.sort_order - b.sort_order || a.display_name.localeCompare(b.display_name);
const siblingOrder = (a: Category, b: Category) => a.sort_order - b.sort_order || a.name.localeCompare(b.name);

export function sortCatalogItems(items: Category[]) {
  return items.slice().sort((a, b) => Number(b.is_favorite) - Number(a.is_favorite) || displayOrder(a, b));
}

export function sortMovableSiblings(categories: Category[], parentId: number | null) {
  return categories.filter((item) => item.parent_id === parentId && item.active).sort(siblingOrder);
}

export function movableNeighbors(categories: Category[]) {
  const neighbors = new Map<number, MovableNeighbors>();
  for (const [parentId, group] of byParent(categories)) {
    const active = sortMovableSiblings(group, parentId);
    for (const favorite of [true, false]) {
      const siblings = active.filter((item) => item.is_favorite === favorite);
      siblings.forEach((item, index) => {
        neighbors.set(item.id, {previous: siblings[index - 1]?.id, next: siblings[index + 1]?.id});
      });
    }
  }
  return neighbors;
}

export function filterCatalogCategories(categories: Category[], {query, filter, kindFilter, focusCategoryId}: CatalogFilters & {focusCategoryId: number | null}) {
  const term = query.trim().toLocaleLowerCase();
  const matches = categories.filter((item) => {
    if (item.id === focusCategoryId) return true;
    if (kindFilter !== "all" && kindFilter !== item.kind) return false;
    if (term && !`${item.display_name} ${item.name}`.toLocaleLowerCase().includes(term)) return false;
    return filter === "all"
      || (filter === "active" && item.active)
      || (filter === "inactive" && !item.active)
      || (filter === "favorite" && item.is_favorite)
      || (filter === "unused" && !(item.transaction_count || item.child_count));
  });
  return sortCatalogItems(matches);
}

export function buildCatalogGroups(visible: Category[], ids = new Set(visible.map((item) => item.id))): CatalogGroup[] {
  const groups = byParent(visible);
  const roots = visible.filter(({parent_id}) => parent_id === null || !ids.has(parent_id));
  return roots.map((root) => {
    const children = groups.get(root.id) ?? [];
    const totalTransactions = children.reduce((sum, item) => sum + (item.transaction_count ?? 0), root.transaction_count ?? 0);
    return {root, children, totalTransactions, isOrphanChild: root.parent_id !== null};
  });
}

export function reorderSiblingCategories(
  categories: Category[], draggedId: number, targetId: number, insertAfterTarget = false,
): {ok: true; categories: Category[]} | {ok: false; reason: "noop" | "cross_level" | "cross_favorite"} {
  const dragged = categories.find((item) => item.id === draggedId);
  const target = categories.find((item) => item.id === targetId);
  if (!dragged || !target || dragged === target) return {ok: false, reason: "noop"};
  if (dragged.parent_id !== target.parent_id) return {ok: false, reason: "cross_level"};
  if (dragged.is_favorite !== target.is_favorite) return {ok: false, reason: "cross_favorite"};

  const siblings = categories.filter((item) => item.parent_id === dragged.parent_id).sort(siblingOrder);
  const from = siblings.indexOf(dragged);
  siblings.splice(from, 1);
  const to = siblings.indexOf(target) + Number(insertAfterTarget);
  if (from === to) return {ok: false, reason: "noop"};
  siblings.splice(to, 0, dragged);
  const positions = new Map(siblings.map((item, index) => [item.id, index]));
  const reordered = categories.map((item) => {
    const sort_order = positions.get(item.id);
    return sort_order === undefined || sort_order === item.sort_order ? item : {...item, sort_order};
  });
  return {ok: true, categories: reordered};
}

export function buildCategoryOrderPayload(categories: Category[]) {
  return [...byParent(categories).values()].flatMap((siblings) =>
    siblings.sort(displayOrder).map(({id, parent_id}) => ({id, parent_id})));
}
