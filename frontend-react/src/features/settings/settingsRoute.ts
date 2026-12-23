import {t} from "../../shared/i18n/catalog";

export type SettingsSection = "classification" | "imports" | "data" | "security" | "mcp";
export type ClassificationView = "categories" | "rules";

export const sections: Array<{id: SettingsSection; title: string; description: string}> = [
  {id: "classification", get title() { return t("settings.section.classification.title"); }, get description() { return t("settings.section.classification.description"); }},
  {id: "imports", get title() { return t("settings.section.imports.title"); }, get description() { return t("settings.section.imports.description"); }},
  {id: "data", get title() { return t("settings.section.data.title"); }, get description() { return t("settings.section.data.description"); }},
  {id: "security", get title() { return t("settings.section.security.title"); }, get description() { return t("settings.section.security.description"); }},
  {id: "mcp", get title() { return t("settings.section.mcp.title"); }, get description() { return t("settings.section.mcp.description"); }},
];

export function visibleSectionsFor(demoMode = false) {
  return demoMode ? sections.filter(({id}) => id !== "mcp" && id !== "security") : sections;
}

export function ruleDestination(search: URLSearchParams) {
  const rule = search.get("rule");
  const focuses = search.getAll("focus");
  const selectedRuleId = rule && /^\d+$/.test(rule) ? Number(rule) : null;
  const openRule = selectedRuleId === null && focuses.includes("new-rule");
  const openRuleList = selectedRuleId === null && !openRule && focuses.includes("rules");
  return {selectedRuleId, openRule, openRuleList};
}

// Keep visited panels mounted, including after browser back and forward.
export function visit(source: string, previous?: Set<SettingsSection | ClassificationView>, href = source, demoMode = false) {
  const search = new URL(href).searchParams;
  const {selectedRuleId, openRule, openRuleList} = ruleDestination(search);
  const rules = selectedRuleId !== null || openRule || openRuleList;
  const classification: ClassificationView = rules ? "rules" : "categories";
  const ids = rules ? [] : search.getAll("category");
  const id = ids.length === 1 && /^\d+$/.test(ids[0]) ? Number(ids[0]) : 0;
  // undefined means no request. A malformed or repeated id is a missing destination.
  const categoryId = ids.length === 0 ? undefined : Number.isSafeInteger(id) && id > 0 ? id : null;
  const allowed = visibleSectionsFor(demoMode);
  const section = rules || ids.length ? "classification" : allowed.find(({id}) => id === search.get("settings_section"))?.id ?? null;
  const visited = new Set(previous);
  if (section) visited.add(section);
  if (section === "classification") visited.add(classification);
  return {source, href, demoMode, section, classification, categoryId, visited};
}
