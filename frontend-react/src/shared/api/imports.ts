import type {CsvImportBulkRequest, CsvImportPreview, CsvImportRowActionRequest, ImportPayload, ImportProfile, ImportRow, ImportRowsPayload} from "../model/imports";
import {jsonBody, request, type ReadOptions} from "./client";

export function csvParams({page = 1, filter = "pending"}: {page?: number; filter?: "pending" | "all"} = {}) {
  const params = new URLSearchParams({page: String(page)});
  if (filter === "pending") params.set("status", "pending");
  return params;
}

export function previewImport(body: FormData, signal: AbortSignal) {
  return request<CsvImportPreview>("/api/imports/preview/", {method: "POST", body, signal, cache: "no-store"});
}

export const importsApi = {
  imports: (options?: ReadOptions) => request<ImportPayload>("/api/imports/", options),
  createImportProfile: (input: Record<string, unknown>) =>
    request<{ok: true; profile: ImportProfile}>("/api/import-profiles/", {method: "POST", body: jsonBody(input)}),
  uploadImport: (formData: FormData) => request<{ok: true; batch: ImportPayload["batches"][number]}>("/api/imports/upload/", {
    method: "POST", body: formData, invalidateOnFailure: true,
  }),
  deleteImportBatch: (batchId: number) => request<{ok: true; message: string}>(`/api/imports/${batchId}/`, {method: "DELETE"}),
  importRows: (batchId: number, params: URLSearchParams, options?: ReadOptions) => request<ImportRowsPayload>(`/api/imports/${batchId}/rows/?${params}`, {
    ...options, headers: {Prefer: 'include="review"'},
  }),
  previewSafeBatch: (batchId: number, signal: AbortSignal) =>
    request<{batch: {id: number; pending_count: number}; safe_count: number}>(`/api/imports/${batchId}/`, {
      signal, cache: "no-store", headers: {Prefer: 'include="review"'},
    }),
  confirmImportBatch: (batchId: number, expectedCount?: number) =>
    request<{ok: true; message: string; imported: number; removed: number[]}>(`/api/imports/${batchId}/confirm/`, {
      method: "POST", body: jsonBody({expected_count: expectedCount}), invalidateOnFailure: true,
    }),
  importRowAction: (rowId: number, input: CsvImportRowActionRequest) =>
    request<{ok: true; message: string; removed?: number[]; row?: ImportRow}>(`/api/import-rows/${rowId}/${input.action}/`, {method: "POST", body: jsonBody(input.input)}),
  importBulk: (batchId: number, input: CsvImportBulkRequest) =>
    request<{ok: true; message: string; removed: number[]; failed: number[]}>(`/api/imports/${batchId}/bulk/`, {method: "POST", body: jsonBody(input)}),
};
