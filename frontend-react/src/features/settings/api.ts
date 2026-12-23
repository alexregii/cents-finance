import {undoCategoryRule} from "../../shared/api/categoryRules";
import {t} from "../../shared/i18n/catalog";
import {jsonBody, request} from "../../shared/api/client";
import type {PublicKeyCredentialCreationOptionsJSON, RegistrationResponseJSON} from "../../shared/lib/webauthn";
import type {Category} from "../../shared/model/categories";
import type {AutomationSettings, CategoryRule, CategoryRuleApplication, CategoryRuleApplyResult, CategoryRulePreview} from "./types";

export type RestoreStatus = "idle" | "staged" | "validating" | "backing_up_current" | "quiescing" | "restoring" | "starting" | "verifying" | "completed" | "rolling_back" | "failed";
export type RuntimeHealth = {status: "ok"; date: string};
export type ScheduledBackupStatus = {
  worker: "healthy" | "stale";
  schedule: "healthy" | "failed" | "missing" | "stale";
  heartbeat_at: string | null;
  last_failure_at: string | null;
  last_success_at: string | null;
};
export type RecoveryPayload = {ok: true; demo_mode?: boolean; latest_backup: {name: string; created_at: string; size: number} | null; backup_status: ScheduledBackupStatus; restore: {available: boolean; status: {status: RestoreStatus; message: string} | null}};

export type MergePreview = {
  ok: true;
  impact_version: string;
  sources: {category: Category}[];
  destination: Category;
  totals: Record<string, number>;
  budget_conflicts: string[];
  rule_conflicts: string[];
  can_merge: boolean;
};

function requireImpactVersion(version: string | undefined) {
  if (typeof version !== "string" || !/^[0-9a-f]{64}$/.test(version)) {
    throw new Error(t("shared.api.impactVerifyFailed"));
  }
}

export type McpClient = {name: string; id: string; months: number; expires: number};
export type PasskeyItem = {id: number; name: string; created_at: string};
export type PasskeysPayload = {enabled: boolean; encrypted: boolean; keys: PasskeyItem[]};

export const settingsApi = {
  mcpClients: () => request<{clients: McpClient[]}>("/api/mcp/clients/", {cache: "no-store"}),
  mcpIssue: (input: {name: string; password: string; days: number; months: number}) =>
    request<{id: string; token: string}>("/api/mcp/clients/", {method: "POST", body: jsonBody(input)}),
  mcpRevoke: (id: string) => request<{ok: true}>("/api/mcp/clients/", {method: "DELETE", body: jsonBody({id})}),
  mcpExport: () => request<unknown>("/api/mcp/export/", {cache: "no-store"}),
  passkeys: () => request<PasskeysPayload>("/api/auth/passkeys/", {cache: "no-store"}),
  passkeyRegisterStart: (input: {name: string; password: string}) =>
    request<{challenge_id: string; publicKey: PublicKeyCredentialCreationOptionsJSON}>("/api/auth/passkeys/", {
      method: "POST",
      body: jsonBody({action: "start", ...input}),
    }),
  passkeyRegisterFinish: (input: {challenge_id: string; credential: RegistrationResponseJSON}) =>
    request<{ok: true}>("/api/auth/passkeys/", {
      method: "POST",
      body: jsonBody({action: "finish", ...input}),
    }),
  deletePasskey: (input: {id: number; password: string}) =>
    request<{ok: true}>("/api/auth/passkeys/", {
      method: "DELETE",
      body: jsonBody(input),
    }),
  categories: (options: Pick<RequestInit, "cache"> = {}) => request<{categories: Category[]; roots: Array<Category & {children: Category[]}>}>("/api/categories/", options),
  createCategory: (input: Record<string, unknown>) => request<{ok: true; category: Category}>("/api/categories/", {method: "POST", body: jsonBody(input)}),
  updateCategory: (id: number, input: Record<string, unknown>) =>
    request<{ok: true; category: Category}>(`/api/categories/${id}/`, {method: "PATCH", body: jsonBody(input)}),
  previewDeactivateCategory: (id: number) => request<{ok: true; impact: Record<string, unknown>}>(`/api/categories/${id}/preview-deactivate/`, {method: "POST"}),
  deactivateCategory: (id: number) => request<{ok: true; category: Category}>(`/api/categories/${id}/deactivate/`, {method: "POST"}),
  categoryOrder: (order: Array<{id: number; parent_id: number | null}>) => request<{ok: true}>("/api/categories/order/", {method: "PUT", body: jsonBody({order})}),
  categoryFavorites: (category_ids: number[]) => request<{ok: true}>("/api/categories/favorites/", {method: "PUT", body: jsonBody({category_ids})}),
  categoryDuplicates: () => request<{groups: Category[][]}>("/api/categories/duplicates/"),
  categoryUnused: (days = 365) => request<{categories: Category[]; cutoff: string}>(`/api/categories/unused/?days=${days}`),
  previewCategoryMerge: async (source_ids: number[], destination_id: number) => {
    const preview = await request<MergePreview>("/api/categories/merge-preview/", {
      method: "POST", body: jsonBody({source_ids, destination_id, include_impact_version: true}),
    });
    requireImpactVersion(preview.impact_version);
    return preview;
  },
  mergeCategories: (source_ids: number[], destination_id: number, preview?: MergePreview) => {
    const expected = preview && {sources: preview.sources.map(({category}) => category), destination: preview.destination,
      totals: preview.totals, impact_version: preview.impact_version};
    return request<{ok: true; operation: {id: number; reversible: boolean}; category: Category}>("/api/categories/merge/", {
      method: "POST", invalidateOnFailure: true, body: jsonBody({source_ids, destination_id, expected}),
    });
  },
  undoCategoryMerge: (id: number) => request<{ok: true; partial: boolean}>(`/api/categories/merge/${id}/undo/`, {method: "POST", invalidateOnFailure: true}),
  categoryRules: () => request<{rules: CategoryRule[]}>("/api/category-rules/"),
  createCategoryRule: (input: Record<string, unknown>) =>
    request<{ok: true; rule: CategoryRule}>("/api/category-rules/", {method: "POST", body: jsonBody(input)}),
  updateCategoryRule: (id: number, input: Record<string, unknown>) =>
    request<{ok: true; rule: CategoryRule}>(`/api/category-rules/${id}/`, {method: "PATCH", body: jsonBody(input)}),
  deleteCategoryRule: (id: number) => request<{ok: true; message: string}>(`/api/category-rules/${id}/`, {method: "DELETE"}),
  applyCategoryRule: (id: number, version?: string) =>
    request<{ok: true; message: string; result: CategoryRuleApplyResult}>(`/api/category-rules/${id}/apply/`, {
      method: "POST", invalidateOnFailure: true, body: version === undefined ? undefined : jsonBody({impact_version: version}),
    }),
  previewCategoryRule: async (id: number, categoryId?: number) => {
    const preview = await request<{ok: true; result: CategoryRulePreview}>(`/api/category-rules/${id}/preview/`, {
      method: "POST", body: categoryId === undefined ? undefined : jsonBody({expected_category: categoryId}),
    });
    if (categoryId !== undefined) requireImpactVersion(preview.result.impact_version);
    return preview;
  },
  undoCategoryRule,
  categoryRuleApplications: (offset = 0, limit = 20) => request<{applications: CategoryRuleApplication[]; next_offset: number | null}>(`/api/category-rule-applications/?limit=${limit}&offset=${offset}`),
  categoryRuleOrder: (rule_ids: number[]) => request<{ok: true}>("/api/category-rules/order/", {method: "PUT", body: jsonBody({rule_ids})}),
  categoryRuleConflicts: () => request<{conflicts: Array<Record<string, unknown>>}>("/api/category-rules/conflicts/"),
  automation: () => request<{ok: true; automation: AutomationSettings}>("/api/settings/automation/"),
  updateAutomation: (input: Record<string, unknown>) =>
    request<{ok: true; automation: AutomationSettings}>("/api/settings/automation/", {method: "PUT", body: jsonBody(input)}),
  recovery: () => request<RecoveryPayload>("/api/recovery/"),
  runtimeHealth: () => request<RuntimeHealth>("/health/", {cache: "no-store"}),
  createBackup: () => request<RecoveryPayload>("/api/recovery/", {method: "POST"}),
  previewRestore: (archive: File) => { const body = new FormData(); body.set("archive", archive); return request<{ok: true; token: string; impact: {files: number; media_files: number; size: number}}>("/api/recovery/restore/preview/", {method: "POST", body}); },
  restore: (token: string, confirmation: string) => request<{ok: true; message: string}>("/api/recovery/restore/", {method: "POST", body: jsonBody({token, confirmation})}),
};
