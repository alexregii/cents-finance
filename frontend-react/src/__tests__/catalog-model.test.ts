import {describe, expect, it} from "vitest";
import type {Category} from "../shared/model/categories";
import {
  buildCatalogGroups,
  buildCategoryOrderPayload,
  filterCatalogCategories,
  movableNeighbors,
  reorderSiblingCategories,
  sortCatalogItems,
  sortMovableSiblings,
} from "../features/settings/catalogModel";

const category = (id: number, overrides: Partial<Category> = {}): Category => ({
  id,
  name: `category-${id}`,
  display_name: `Category ${id}`,
  kind: "expense",
  color: "#123456",
  icon: "tag",
  active: true,
  parent_id: null,
  exclude_from_analytics: false,
  sort_order: id,
  is_favorite: false,
  ...overrides,
});

const ids = (items: Category[]) => items.map(({id}) => id);

describe("catalogModel", () => {
  it("does not save a drop that leaves the category in the same position", () => {
    const siblings = [category(1), category(2)];
    expect(reorderSiblingCategories(siblings, 1, 2)).toEqual({ok: false, reason: "noop"});
    expect(reorderSiblingCategories(siblings, 2, 1, true)).toEqual({ok: false, reason: "noop"});
  });

  it("keeps the previous and next active favorites together even when their raw orders interleave", () => {
    const categories = [category(1, {is_favorite: true}), category(2), category(3, {is_favorite: true})];
    const neighbors = movableNeighbors(categories);
    expect(neighbors.get(1)).toEqual({previous: undefined, next: 3});
    expect(neighbors.get(2)).toEqual({previous: undefined, next: undefined});
    expect(neighbors.get(3)).toEqual({previous: 1, next: undefined});
    expect(reorderSiblingCategories(categories, 2, 1).ok).toBe(false);
  });

  it("keeps other parents and the source untouched when ordering an interleaved set of siblings", () => {
    const pool = [
      category(10), category(20),
      category(1, {parent_id: 10, sort_order: 0, is_favorite: true}),
      category(2, {parent_id: 20, sort_order: 5}),
      category(3, {parent_id: 10, sort_order: 1, active: false}),
      category(4, {parent_id: 20, sort_order: 6}),
      category(5, {parent_id: 10, sort_order: 2, is_favorite: true}),
    ];
    const before = structuredClone(pool);
    const result = reorderSiblingCategories(pool, 5, 1);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(pool).toEqual(before);
    expect(result.categories[3]).toBe(pool[3]);
    expect(result.categories[5]).toBe(pool[5]);
    const neighbors = movableNeighbors(result.categories);
    expect(neighbors.get(5)?.next).toBe(1);
    expect(neighbors.get(2)?.next).toBe(4);
    expect(neighbors.has(3)).toBe(false);
    expect(buildCategoryOrderPayload(result.categories)).toEqual([
      {id: 10, parent_id: null}, {id: 20, parent_id: null},
      {id: 5, parent_id: 10}, {id: 1, parent_id: 10}, {id: 3, parent_id: 10},
      {id: 2, parent_id: 20}, {id: 4, parent_id: 20},
    ]);
  });

  it("sorts, filters, groups, reorders siblings, and builds deterministic order payloads", () => {
    const unsorted = [
      category(1, {sort_order: 5, display_name: "A", is_favorite: false}),
      category(2, {sort_order: 8, display_name: "Z", is_favorite: true}),
      category(3, {sort_order: 2, display_name: "Z"}),
      category(4, {sort_order: 2, display_name: "A"}),
    ];
    expect(ids(sortCatalogItems(unsorted))).toEqual([2, 4, 3, 1]);
    expect(ids(unsorted)).toEqual([1, 2, 3, 4]);

    const siblingPool = [
      category(1, {parent_id: 7, sort_order: 2, name: "z"}),
      category(2, {parent_id: 7, sort_order: 1, name: "b"}),
      category(3, {parent_id: 7, sort_order: 1, name: "a"}),
      category(4, {parent_id: null}),
      category(5, {parent_id: 7, active: false}),
      category(6, {parent_id: 8}),
    ];
    expect(ids(sortMovableSiblings(siblingPool, 7))).toEqual([3, 2, 1]);
    expect(ids(sortMovableSiblings(siblingPool, null))).toEqual([4]);

    const neighbors = movableNeighbors(siblingPool);
    expect(neighbors.get(2)).toEqual({previous: 3, next: 1});
    expect(neighbors.get(4)).toEqual({previous: undefined, next: undefined});
    expect(neighbors.has(5)).toBe(false);

    const filterable = [
      category(1, {name: "food", display_name: "Groceries", transaction_count: 2, child_count: 1}),
      category(2, {name: "salary", display_name: "Paycheck", kind: "income", active: false, is_favorite: true, transaction_count: 1}),
      category(3, {name: "unused", display_name: "Unused", transaction_count: 0, child_count: 0}),
    ];
    const filter = (status: "all" | "active" | "inactive" | "favorite" | "unused", kindFilter: "all" | "expense" | "income" = "all", query = "") =>
      filterCatalogCategories(filterable, {query, filter: status, kindFilter, focusCategoryId: null});
    expect(ids(filter("active"))).toEqual([1, 3]);
    expect(ids(filter("inactive"))).toEqual([2]);
    expect(ids(filter("favorite"))).toEqual([2]);
    expect(ids(filter("unused"))).toEqual([3]);
    expect(ids(filter("all"))).toEqual([2, 1, 3]);
    expect(ids(filter("all", "expense"))).toEqual([1, 3]);
    expect(ids(filter("all", "income"))).toEqual([2]);
    expect(ids(filter("all", "all", "GROCER"))).toEqual([1]);
    expect(ids(filter("all", "all", "SALARY"))).toEqual([2]);

    const focusedOnly = [category(1, {active: false, kind: "income", name: "other"})];
    expect(filterCatalogCategories(focusedOnly, {
      query: "no match", filter: "active", kindFilter: "expense", focusCategoryId: 1,
    })).toEqual(focusedOnly);

    const parent = category(1, {transaction_count: 4});
    const child = category(2, {parent_id: 1, transaction_count: 3});
    const orphan = category(3, {parent_id: 99, transaction_count: 5});
    expect(buildCatalogGroups([parent, child, orphan])).toEqual([
      {root: parent, children: [child], totalTransactions: 7, isOrphanChild: false},
      {root: orphan, children: [], totalTransactions: 5, isOrphanChild: true},
    ]);

    const crossItems = [category(1), category(2), category(3, {parent_id: 1})];
    expect(reorderSiblingCategories(crossItems, 1, 1)).toEqual({ok: false, reason: "noop"});
    expect(reorderSiblingCategories(crossItems, 1, 9)).toEqual({ok: false, reason: "noop"});
    expect(reorderSiblingCategories(crossItems, 1, 3)).toEqual({ok: false, reason: "cross_level"});

    const reorderItems = [
      category(1, {parent_id: 10, sort_order: 0}),
      category(2, {parent_id: 10, sort_order: 1}),
      category(3, {parent_id: 10, sort_order: 2}),
      category(4, {parent_id: 20, sort_order: 7}),
    ];
    const before = reorderSiblingCategories(reorderItems, 3, 1);
    expect(before.ok && before.categories.filter((item) => item.parent_id === 10).sort((a, b) => a.sort_order - b.sort_order).map((item) => [item.id, item.sort_order])).toEqual([[3, 0], [1, 1], [2, 2]]);
    const after = reorderSiblingCategories(reorderItems, 1, 3, true);
    expect(after.ok && after.categories.filter((item) => item.parent_id === 10).sort((a, b) => a.sort_order - b.sort_order).map((item) => [item.id, item.sort_order])).toEqual([[2, 0], [3, 1], [1, 2]]);
    expect(after.ok && after.categories.find((item) => item.id === 4)).toEqual(reorderItems[3]);

    const payloadItems = [
      category(1, {parent_id: 9, sort_order: 2, display_name: "Z"}),
      category(2, {parent_id: null, sort_order: 1}),
      category(3, {parent_id: 9, sort_order: 2, display_name: "A"}),
      category(4, {parent_id: null, sort_order: 0}),
      category(5, {parent_id: 2, sort_order: 0}),
    ];
    expect(buildCategoryOrderPayload(payloadItems)).toEqual([
      {id: 3, parent_id: 9}, {id: 1, parent_id: 9},
      {id: 4, parent_id: null}, {id: 2, parent_id: null},
      {id: 5, parent_id: 2},
    ]);
  });
});
