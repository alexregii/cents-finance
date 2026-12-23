import {sessionLifetime} from "../../shared/api/client";
import {ruleDraftsStorageKey as storageKey} from "../../shared/lib/categoryRuleDraftHandoff";
import {emptyRule, hasCategoryRuleDraftContent, ruleFields, sameCategoryRuleDraft, type CategoryRuleFormValues} from "./CategorySettingsModel";

type DraftKey = number | "new";
type Draft = CategoryRuleFormValues;
export type RuleDrafts = Map<DraftKey, Draft>;
type Saved = (key: DraftKey, draft: Draft) => void;

const maxAgeMs = 24 * 60 * 60 * 1000;
const editors = new Map<RuleDrafts, {saved: Saved; reset: () => void}>();

function readDraft(value: unknown): Draft | null {
  if (!value || typeof value !== "object") return null;
  const fields = value as Partial<Draft>;
  if (ruleFields.some((key) => typeof fields[key] !== typeof emptyRule[key])) return null;
  if (fields.kind !== "expense" && fields.kind !== "income") return null;
  if (!["exact", "contains", "starts_with", "ends_with"].includes(fields.match_mode ?? "")) return null;
  const draft = Object.fromEntries(ruleFields.map((key) => [key, fields[key]])) as Draft;
  return hasCategoryRuleDraftContent(draft) ? draft : null;
}

export function restoreCategoryRuleDrafts(consume = true): RuleDrafts {
  const drafts: RuleDrafts = new Map();
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return drafts;
    if (consume) sessionStorage.removeItem(storageKey);
    const {savedAt, drafts: entries} = JSON.parse(raw);
    const age = Date.now() - savedAt;
    if (typeof savedAt !== "number" || age > maxAgeMs || age < -30_000 || !Array.isArray(entries)) return drafts;
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [key, value] = entry;
      if (key !== "new" && !(Number.isSafeInteger(key) && key > 0)) continue;
      const draft = readDraft(value);
      if (draft) drafts.set(key, draft);
    }
  } catch {
    // Invalid or unavailable storage must not block editing.
  }
  return drafts;
}

function store(drafts: RuleDrafts) {
  try {
    const entries = [...drafts].filter(([, draft]) => hasCategoryRuleDraftContent(draft));
    if (entries.length) sessionStorage.setItem(storageKey, JSON.stringify({savedAt: Date.now(), drafts: entries}));
    else sessionStorage.removeItem(storageKey);
  } catch {
    // Draft preservation is best-effort.
  }
}

export function watchRuleDrafts(drafts: RuleDrafts, saved: Saved, reset: () => void) {
  const session = sessionLifetime();
  editors.set(drafts, {saved, reset});
  return () => {
    editors.delete(drafts);
    if (!session.aborted) store(drafts);
  };
}

// Settings keeps the rule editor mounted while the user clears local data.
export function clearOpenRuleDrafts() {
  for (const [drafts, editor] of editors) {
    drafts.clear();
    editor.reset();
  }
}

// A pending write can outlive the editor that started it, even across a remount.
export function finishRuleSave(origin: RuleDrafts, key: DraftKey, submitted: Draft) {
  const mounted = editors.has(origin);
  const drafts = mounted ? origin : restoreCategoryRuleDrafts(false);
  if (sameCategoryRuleDraft(drafts.get(key), submitted)) {
    drafts.delete(key);
    if (!mounted) store(drafts);
  }
  for (const [drafts, editor] of editors) if (drafts !== origin) editor.saved(key, submitted);
  return mounted;
}
