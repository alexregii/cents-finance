import {describe, expect, it, vi} from "vitest";
import type {Category} from "../shared/model/categories";
import type {PreparedReview} from "../features/review/adapters/reviewAdapterTypes";
import {buildReviewRuleGroups} from "../features/review/reviewRuleModel";

const category = (id: number, name: string): Category => ({
  id,
  name,
  display_name: name,
  kind: "expense",
  color: "#3478F6",
  icon: "tag",
  active: true,
  parent_id: null,
  exclude_from_analytics: false,
  sort_order: id,
  is_favorite: false,
});

const food = category(1, "Comida");
const home = category(2, "Hogar");

const rule = (id: number, result = food, priority = 10, description = "Super") => ({
  id,
  description,
  kind: "expense" as const,
  category: result,
  priority,
  match_mode: "contains" as const,
  account_id: null,
  amount_min: null,
  amount_max: null,
});

function prepared(id: number, overrides: Partial<PreparedReview> = {}): PreparedReview {
  return {
    source: "bank",
    sourceId: id,
    contextAccountId: 12,
    contextBatchId: null,
    categoryRuleMatches: [rule(7)],
    draftIsDirty: false,
    item: {
      id: `bank:${id}`,
      description: `Super ${id}`,
      date: "2026-10-20",
      signedAmount: -12,
      kind: "expense",
      account: {name: "Cuenta diaria", color: "#3478F6"},
      category: {name: "Comida", color: "#3478F6"},
      isRefund: false,
      attachmentCount: 0,
      status: "ready",
      changes: [],
      issues: [],
    },
    draft: {
      kind: "expense",
      amount: "12",
      account: "12",
      source_account: "",
      target_account: "",
      date: "2026-10-20",
      description: `Super ${id}`,
      category: "1",
      refund_for: "",
      notes: "",
      tag_names: "",
      remember_category: false,
      new_category: "",
      new_subcategory: "",
    },
    history: "new",
    preparation: "prepared",
    decision: "pending",
    changes: [],
    issues: [],
    blockingIssues: [],
    attentionIssues: [],
    capabilities: {
      canEditDraft: true,
      editableFields: ["category"],
      canPersistStandaloneEdit: false,
      select: true,
      confirm: true,
      force: false,
      category: false,
      skip: true,
      transfer: false,
      canChooseRefund: false,
      canRememberCategory: true,
    },
    editorInput: {} as PreparedReview["editorInput"],
    actions: {},
    displayStatus: "ready",
    ...overrides,
  };
}

describe("Review rule groups", () => {
  it("groups homogeneous rules by backend precedence, isolates conflicts/overrides/dirty drafts, and respects Prepared filter", () => {
    const rows = [prepared(2), prepared(1), prepared(3, {contextAccountId: 99})];
    rows[0] = {...rows[0], categoryRuleMatches: [rule(7, food, 10), rule(9, food, 20)]};
    const grouped = buildReviewRuleGroups(rows);
    expect(grouped.groups).toHaveLength(1);
    expect(grouped.groups[0]).toMatchObject({id: "bank:bank:12:expense:7:1", rule: {id: 7}, accountId: 12});
    expect(grouped.groups[0].rows.map((row) => row.sourceId)).toEqual([1, 2]);
    expect(grouped.conflicts).toEqual([]);

    const backendLeader = rule(31, food, 10, "Z");
    const localeSortedFirst = rule(32, food, 10, "a");
    const matches = [backendLeader, localeSortedFirst];
    const localeCompare = vi.spyOn(String.prototype, "localeCompare");
    try {
      const precedence = buildReviewRuleGroups([
        prepared(1, {categoryRuleMatches: matches}),
        prepared(2, {categoryRuleMatches: matches}),
      ]);
      expect(precedence.groups[0].rule.id).toBe(backendLeader.id);
      expect(localeCompare.mock.calls).not.toContainEqual(["a"]);
      expect(localeCompare.mock.calls).not.toContainEqual(["Z"]);
    } finally {
      localeCompare.mockRestore();
    }

    const conflicted = prepared(3, {categoryRuleMatches: [rule(8, home, 5), rule(7, food, 10)]});
    const overridden = prepared(4, {draft: {...prepared(4).draft, category: "2"}});
    const conflictsResult = buildReviewRuleGroups([prepared(1), prepared(2), conflicted, overridden]);
    expect(conflictsResult.groups).toHaveLength(1);
    expect(conflictsResult.groups[0].rows.map((row) => row.sourceId)).toEqual([1, 2]);
    expect(conflictsResult.conflicts.map(({prepared: item, reason}) => [item.sourceId, reason])).toEqual([
      [3, "Varias reglas coinciden con categorías distintas."],
      [4, "La categoría del borrador difiere de la regla; se conserva para revisión individual."],
    ]);

    const dirtyCsvDraft = prepared(3, {
      source: "csv",
      contextBatchId: 4,
      draft: {...prepared(3).draft, new_subcategory: "Hogar"},
      draftIsDirty: true,
    });
    const dirtyResult = buildReviewRuleGroups([prepared(1), prepared(2), dirtyCsvDraft]);
    expect(dirtyResult.groups[0].rows.map((row) => row.sourceId)).toEqual([1, 2]);
    expect(dirtyResult.conflicts).toHaveLength(1);
    expect(dirtyResult.conflicts[0]).toMatchObject({prepared: dirtyCsvDraft, reason: "El borrador tiene cambios sin aplicar; se conserva para revisión individual."});

    const duplicate = prepared(3, {attentionIssues: [{code: "possible-duplicate", message: "Posible duplicado."}]});
    const refund = prepared(4, {capabilities: {...prepared(4).capabilities, canChooseRefund: true}});
    const invalid = prepared(5, {blockingIssues: [{code: "date-missing", message: "Falta la fecha."}]});
    const individualResult = buildReviewRuleGroups([prepared(1), prepared(2), duplicate, refund, invalid]);
    expect(individualResult.groups[0].rows.map((row) => row.sourceId)).toEqual([1, 2]);
    expect(individualResult.conflicts.map(({prepared: item}) => item.sourceId)).toEqual([3, 4, 5]);

    const singleton = prepared(1);
    const snapshot = structuredClone(singleton);
    expect(buildReviewRuleGroups([singleton])).toEqual({groups: [], conflicts: []});
    expect(singleton).toEqual(snapshot);

  });
});
