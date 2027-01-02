import {savePayload, clearStoredPayloads} from "../shared/api/offline";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {bootstrapApi} from "../app/bootstrapApi";
import {commandSearchApi} from "../app/commandSearchApi";
import {accountsApi} from "../features/accounts/api";
import {dashboardApi} from "../features/dashboard/api";
import {planningApi} from "../features/planning/api";
import {reviewApi} from "../features/review/api";
import {settingsApi} from "../features/settings/api";
import {statisticsApi} from "../features/statistics/api";
import {transactionsApi} from "../features/transactions/api";
import {bankingApi} from "../shared/api/banking";
import {ApiError, readCachedGet, readCsrfCookie, setCsrfToken} from "../shared/api/client";
import {importsApi} from "../shared/api/imports";

const jsonResponse = (payload: unknown, status = 200) => Response.json(payload, {status});

const requestInit = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => fetchMock.mock.calls[call][1] as RequestInit;

function resetApiClientState() {
  setCsrfToken("");
  clearStoredPayloads(false);
  window.localStorage.clear();
  document.cookie = "csrftoken=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  document.cookie = "mobile_review_csrftoken=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

describe("API client contract", () => {
  beforeEach(resetApiClientState);
  afterEach(resetApiClientState);

  it("requests a private ZIP with CSRF and rejects error pages and empty downloads", async () => {
    setCsrfToken("test-token");
    const headers = {"Content-Type": "application/zip"};
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("zip", {headers}))
      .mockResolvedValueOnce(new Response("<html>login</html>"))
      .mockResolvedValueOnce(new Response("", {headers}))
      .mockResolvedValueOnce(jsonResponse({code: "backup_attachment"}, 500));
    vi.stubGlobal("fetch", fetchMock);
    expect((await settingsApi.downloadBackup()).size).toBe(3);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/recovery/download/");
    expect(requestInit(fetchMock)).toMatchObject({method: "POST", cache: "no-store", credentials: "same-origin"});
    expect(new Headers(requestInit(fetchMock).headers).get("X-CSRFToken")).toBe("test-token");
    await expect(settingsApi.downloadBackup()).rejects.toThrow();
    await expect(settingsApi.downloadBackup()).rejects.toThrow();
    await expect(settingsApi.downloadBackup()).rejects.toMatchObject({code: "backup_attachment"});
  });

  it("sends the expected category and the matching historical preview before applying", async () => {
    const version = "a".repeat(64);
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({result: {impact_version: version}})).mockResolvedValueOnce(jsonResponse({ok: true}));
    vi.stubGlobal("fetch", fetchMock);
    const {result} = await settingsApi.previewCategoryRule(8, 24);
    await settingsApi.applyCategoryRule(8, result.impact_version);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/category-rules/8/preview/");
    expect(JSON.parse(String(requestInit(fetchMock).body))).toEqual({expected_category: 24});
    expect(fetchMock.mock.calls[1][0]).toBe("/api/category-rules/8/apply/");
    expect(JSON.parse(String(requestInit(fetchMock, 1).body))).toEqual({impact_version: version});
  });

  it("binds a merge to the verified movements and splits, even if the counts stay the same", async () => {
    const source = {id: 6}, destination = {id: 4}, totals = {transactions: 1}, version = "b".repeat(64);
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ok: true, sources: [{category: source}], destination,
      totals, can_merge: true, impact_version: version})).mockResolvedValueOnce(jsonResponse({ok: true}));
    vi.stubGlobal("fetch", fetchMock);
    const preview = await settingsApi.previewCategoryMerge([6], 4);
    await settingsApi.mergeCategories([6], 4, preview);
    expect(JSON.parse(String(requestInit(fetchMock).body))).toEqual({source_ids: [6], destination_id: 4, include_impact_version: true});
    expect(JSON.parse(String(requestInit(fetchMock, 1).body))).toEqual({
      source_ids: [6], destination_id: 4, expected: {sources: [source], destination, totals, impact_version: version},
    });
  });

  it.each([{impact_version: undefined}, {impact_version: ["a".repeat(64)]}])("rejects a missing or malformed impact version ($impact_version)", async ({impact_version}) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ok: true, can_merge: true, impact_version}))
      .mockResolvedValueOnce(jsonResponse({ok: true, result: {total: 1, impact_version}}));
    vi.stubGlobal("fetch", fetchMock);
    await expect(settingsApi.previewCategoryMerge([6], 4)).rejects.toThrow(/verificar el impacto/);
    await expect(settingsApi.previewCategoryRule(8, 24)).rejects.toThrow(/verificar el impacto/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses a dedicated route for pending rows with equal bank and CSV ids", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ok: true, result: {application_id: 8, total: 2}}));
    vi.stubGlobal("fetch", fetchMock);
    const rows = (["bank", "csv"] as const).map((source) => ({source, id: 2, version: "a".repeat(64)}));
    await reviewApi.applyReviewRule(7, rows);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/category-rules/7/review/");
    expect(requestInit(fetchMock).method).toBe("POST");
    expect(JSON.parse(String(requestInit(fetchMock).body))).toEqual({rows});
  });

  it("requests a fresh whole-file CSV count and sends only the eligible count on confirmation", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({batch: {id: 7, pending_count: 244}, safe_count: 234}))
      .mockResolvedValueOnce(jsonResponse({ok: true, imported: 234, removed: []}));
    vi.stubGlobal("fetch", fetchMock);
    const {batch, safe_count} = await importsApi.previewSafeBatch(7, new AbortController().signal);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/imports/7/");
    const preview = requestInit(fetchMock);
    expect(preview.method ?? "GET").toBe("GET");
    expect(preview.cache).toBe("no-store");
    expect(new Headers(preview.headers).get("Prefer")).toBe('include="review"');

    await importsApi.confirmImportBatch(batch.id, safe_count);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("/api/imports/7/confirm/");
    expect(requestInit(fetchMock, 1).method).toBe("POST");
    expect(JSON.parse(String(requestInit(fetchMock, 1).body))).toEqual({expected_count: 234});
  });

  it("preserves the API surface and endpoint payload contracts across domain modules", async () => {
    const modules = [
      bootstrapApi,
      commandSearchApi,
      dashboardApi,
      transactionsApi,
      accountsApi,
      bankingApi,
      reviewApi,
      statisticsApi,
      settingsApi,
      planningApi,
      importsApi,
    ];
    const methods = modules.flatMap((module) => Object.keys(module));
    expect(methods.sort()).toEqual([
      "accountDetail", "applyCategoryRule", "applyReviewRule", "archiveTransaction", "autoSyncBanks", "bankConnectOptions", "chooseBankAccounts", "bulkCategory", "createMonthlyClose", "reconnectBank",
      "bankReview", "bankReviewAction", "bankReviewBulk", "bankTransferOptions", "bootstrap", "categories",
      "categoryDuplicates", "categoryFavorites", "categoryOrder", "categoryRuleApplications", "categoryRuleConflicts", "categoryRuleOrder",
      "categoryRules", "categoryUnused", "confirmImportBatch", "createAccount", "createBudget", "createCategory",
      "copyBudgets",
      "createBackup", "createCategoryRule", "createCategoryRuleFromCandidate", "createImportProfile", "createRecurringRule", "createSavingsObjective", "createTransaction",
      "createTransactionWithAttachment", "createTransfer", "dashboardOverview", "dashboardPreferences", "dashboardSnapshot",
      "deactivateCategory", "deleteAccount", "deleteBudget", "deleteCategoryRule", "deleteImportBatch", "deletePasskey",
      "disconnectBank", "downloadBackup", "importBulk", "importRowAction", "importRows", "imports",
      "bankSetup", "prepareBank", "activateBank",
      "mcpClients", "mcpExport", "mcpIssue", "mcpRevoke",
      "mergeCategories", "monthStatistics", "monthlyClose", "occurrenceAction", "options",
      "passkeyRegisterFinish", "passkeyRegisterStart", "passkeys",
      "planning", "calendar", "liquidity", "prepare", "previewBudgetCopy", "previewCategoryMerge",
      "previewCategoryRule", "previewDeactivateCategory", "previewRestore", "previewSafeBatch", "recovery", "reopenTransaction", "resetDashboardPreferences", "restore",
      "runtimeHealth", "saveDashboardSnapshot", "savingsGoal", "search", "setRecurringRuleActive", "startBankConnect", "statistics", "syncBank", "transactions",
      "reconciliations", "saveReconciliation", "undoCategoryMerge", "undoCategoryRule", "updateAccount", "updateBudget", "updateCategory",
      "updateCategoryRule", "updateDashboardPreferences", "updateRecurringRule", "updateSavingsGoal", "updateSavingsObjective", "updateSavingsObjectiveAllocation",
      "updateTransaction", "uploadImport", "reviewSubscription",
    ].sort());

    let fetchMock = vi.fn().mockResolvedValue(jsonResponse({ok: true, idempotent: false}));
    vi.stubGlobal("fetch", fetchMock);
    await planningApi.reviewSubscription({
      account_id: 4,
      normalized_description: "video",
      evidence_signature: "a".repeat(64),
      expected_revision: 0,
      action: "accept",
      next_review_date: "2026-12-08",
      monthly_periodicity_confirmed: true,
      confirmed_annual_cost: "144.00",
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/subscription-reviews/");
    expect(requestInit(fetchMock).method).toBe("POST");
    expect(JSON.parse(String(requestInit(fetchMock).body))).toEqual({
      account_id: 4,
      normalized_description: "video",
      evidence_signature: "a".repeat(64),
      expected_revision: 0,
      action: "accept",
      next_review_date: "2026-12-08",
      monthly_periodicity_confirmed: true,
      confirmed_annual_cost: "144.00",
    });

    resetApiClientState();
    fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ok: true, created: true}))
      .mockResolvedValueOnce(jsonResponse({ok: true}))
      .mockResolvedValueOnce(jsonResponse({ok: true}));
    vi.stubGlobal("fetch", fetchMock);
    await planningApi.createSavingsObjective({
      name: "Estudios",
      target_amount: "1200.00",
      target_date: "2027-06-01",
      priority: 1,
      idempotency_key: "00000000-0000-4000-8000-000000000001",
    });
    await planningApi.updateSavingsObjective(7, {expected_revision: 0, archived: true});
    await planningApi.updateSavingsObjectiveAllocation(7, {expected_revision: 1, assigned_amount: "250.00"});
    expect(fetchMock.mock.calls.map(([path, init]) => ({path, method: (init as RequestInit).method, body: (init as RequestInit).body}))).toEqual([
      {path: "/api/planning/savings-objectives/", method: "POST", body: JSON.stringify({
        name: "Estudios", target_amount: "1200.00", target_date: "2027-06-01", priority: 1, idempotency_key: "00000000-0000-4000-8000-000000000001",
      })},
      {path: "/api/planning/savings-objectives/7/", method: "PATCH", body: JSON.stringify({expected_revision: 0, archived: true})},
      {path: "/api/planning/savings-objectives/7/allocation/", method: "PUT", body: JSON.stringify({expected_revision: 1, assigned_amount: "250.00"})},
    ]);

    resetApiClientState();
    fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ok: true, transaction: {id: 1}}))
      .mockResolvedValueOnce(jsonResponse({ok: true, transaction: {id: 2}}));
    vi.stubGlobal("fetch", fetchMock);
    const input: Parameters<typeof transactionsApi.createTransaction>[0] = {
      idempotency_key: "00000000-0000-4000-8000-000000000001",
      kind: "expense",
      account: "4",
      category: "8",
      amount: "19.95",
      date: "2026-07-13",
      description: "Compra",
      refund_for: "",
      notes: "",
      tag_names: "",
    };
    const formData = new FormData();
    formData.set("description", "Compra con adjunto");
    await transactionsApi.createTransaction(input);
    await transactionsApi.createTransactionWithAttachment(formData);
    const jsonInit = requestInit(fetchMock, 0);
    const formInit = requestInit(fetchMock, 1);
    expect(jsonInit.body).toBe(JSON.stringify(input));
    expect(new Headers(jsonInit.headers).get("Content-Type")).toBe("application/json");
    expect(formInit.body).toBe(formData);
    expect(new Headers(formInit.headers).has("Content-Type")).toBe(false);

    resetApiClientState();
    fetchMock = vi.fn().mockResolvedValue(jsonResponse({ok: true, transactions: []}));
    vi.stubGlobal("fetch", fetchMock);
    const transfer: Parameters<typeof transactionsApi.createTransfer>[0] = {
      idempotency_key: "00000000-0000-4000-8000-000000000001",
      source_account: "3",
      target_account: "7",
      amount: "800.00",
      date: "2026-07-13",
      description: "Ahorro",
      notes: "",
    };
    await transactionsApi.createTransfer(transfer);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/transfers/");
    expect(requestInit(fetchMock).method).toBe("POST");
    expect(JSON.parse(requestInit(fetchMock).body as string)).toEqual(transfer);

    resetApiClientState();
    fetchMock = vi.fn().mockResolvedValue(jsonResponse({ok: true}));
    vi.stubGlobal("fetch", fetchMock);
    await planningApi.occurrenceAction(17, "confirm");
    await planningApi.occurrenceAction(18, "skip");
    expect(fetchMock.mock.calls.map(([path, init]) => ({
      path,
      method: (init as RequestInit).method,
      body: (init as RequestInit).body,
    }))).toEqual([
      {path: "/api/occurrences/17/confirm/", method: "POST", body: undefined},
      {path: "/api/occurrences/18/skip/", method: "POST", body: undefined},
    ]);
  });

  it("enforces CSRF cookie/fallback selection, same-origin GETs, no-store endpoints, and ApiError/null response mapping", async () => {
    document.cookie = "csrftoken=cookie%20token; path=/";
    let fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ok: true, transactions: []}))
      .mockResolvedValueOnce(jsonResponse({ok: true}));
    vi.stubGlobal("fetch", fetchMock);
    setCsrfToken("memory-token");
    await transactionsApi.createTransfer({
      idempotency_key: "00000000-0000-4000-8000-000000000001",
      source_account: "1",
      target_account: "2",
      amount: "125.50",
      date: "2026-07-13",
      description: "Traspaso contractual",
      notes: "",
    });
    document.cookie = "csrftoken=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
    await planningApi.occurrenceAction(27, "confirm");
    expect(new Headers(requestInit(fetchMock, 0).headers).get("X-CSRFToken")).toBe("cookie token");
    expect(new Headers(requestInit(fetchMock, 1).headers).get("X-CSRFToken")).toBe("memory-token");

    resetApiClientState();
    document.cookie = "csrftoken=production-token; path=/";
    document.cookie = "mobile_review_csrftoken=preview-token; path=/";
    expect(readCsrfCookie(true)).toBe("preview-token");
    expect(readCsrfCookie(false)).toBe("production-token");

    resetApiClientState();
    fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({snapshot: null}))
      .mockResolvedValueOnce(jsonResponse({snapshot: null}));
    vi.stubGlobal("fetch", fetchMock);
    setCsrfToken("must-not-leak-into-get");
    await dashboardApi.dashboardSnapshot();
    await dashboardApi.dashboardSnapshot("2026-07");
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      "/api/dashboard/snapshot/",
      "/api/dashboard/snapshot/?month=2026-07",
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).credentials).toBe("same-origin");
      expect(new Headers((init as RequestInit).headers).has("X-CSRFToken")).toBe(false);
    }

    resetApiClientState();
    fetchMock = vi.fn().mockResolvedValue(jsonResponse({status: "unknown", accounts: []}));
    vi.stubGlobal("fetch", fetchMock);
    await planningApi.liquidity(4, "2026-09-08", "2026-10-07");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/planning/liquidity/?account=4&date_from=2026-09-08&date_to=2026-10-07");
    expect(requestInit(fetchMock).cache).toBe("no-store");
    expect(window.localStorage.getItem("miscuentas.api./api/planning/liquidity/?account=4&date_from=2026-09-08&date_to=2026-10-07")).toBeNull();

    resetApiClientState();
    const payload = {
      month: "2026-06",
      basis: "analytics" as const,
      source_digest: "a".repeat(64),
      idempotency_key: "04a90669-4722-4fd0-b46f-77d50006f1b6",
      declarations: {"csv:Cuenta:pending": "Revisado."},
      correction_reason: "",
    };
    fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ok: true, preview: {}, versions: []}))
      .mockResolvedValueOnce(jsonResponse({ok: true, created: true, preview: {}, versions: []}, 201));
    vi.stubGlobal("fetch", fetchMock);
    document.cookie = "csrftoken=close-token; path=/";
    await statisticsApi.monthlyClose(payload.month, payload.basis);
    await statisticsApi.createMonthlyClose(payload);
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      "/api/monthly-closes/?month=2026-06&basis=analytics",
      "/api/monthly-closes/",
    ]);
    expect(requestInit(fetchMock, 0).cache).toBe("no-store");
    expect(requestInit(fetchMock, 0).method).toBeUndefined();
    expect(requestInit(fetchMock, 1).method).toBe("POST");
    expect(JSON.parse(requestInit(fetchMock, 1).body as string)).toEqual(payload);
    expect(new Headers(requestInit(fetchMock, 1).headers).get("X-CSRFToken")).toBe("close-token");
    expect(requestInit(fetchMock, 1).credentials).toBe("same-origin");
    expect(window.localStorage.getItem("miscuentas.api./api/monthly-closes/?month=2026-06&basis=analytics")).toBeNull();

    resetApiClientState();
    const errors = {amount: ["El importe debe ser positivo."]};
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({error: "Datos inválidos.", errors, code: "invalid_request"}, 422)));
    const failure = await transactionsApi.createTransfer({} as Parameters<typeof transactionsApi.createTransfer>[0]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({
      message: "Datos inválidos.",
      status: 422,
      errors,
      code: "invalid_request",
      payload: {error: "Datos inválidos.", errors, code: "invalid_request"},
    });

    resetApiClientState();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, {status: 400})));
    await expect(planningApi.occurrenceAction(9, "skip")).rejects.toMatchObject({
      message: "No se pudo completar la operación. Revisa los datos e inténtalo otra vez.",
      status: 400,
      errors: undefined,
    });

    resetApiClientState();
    fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, {status: 204}))
      .mockResolvedValueOnce(new Response("", {status: 200}));
    vi.stubGlobal("fetch", fetchMock);
    await expect(planningApi.occurrenceAction(4, "skip")).resolves.toBeNull();
    await expect(settingsApi.categoryDuplicates()).resolves.toBeNull();
  });

  it.each([{minutes: 5, stale: false}, {minutes: 60, stale: true}])("reports offline statistics age after $minutes minutes", async ({minutes, stale}) => {
    const path = "/api/statistics/?basis=accrual&year=2026";
    const cachedAt = "2026-07-13T11:00:00.000Z";
    const payload = {summary: {income: "100.00"}};
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    const listener = vi.fn();
    window.addEventListener("miscuentas:offline-cache", listener);
    try {
      vi.useFakeTimers({now: new Date(cachedAt)});
      savePayload(path, payload);
      vi.advanceTimersByTime(minutes * 60_000);
      await expect(statisticsApi.statistics(new URLSearchParams({basis: "accrual", year: "2026"}))).resolves.toEqual(payload);
      expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({detail: {path, cachedAt, stale}}));
    } finally {
      vi.useRealTimers();
      window.removeEventListener("miscuentas:offline-cache", listener);
    }
  });

  it("handles GET caching, schema invalidation, query isolation, offline/5xx fallback vs 4xx, and storage errors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({csrf_token: "fresh"})));
    await bootstrapApi.bootstrap();
    const cached = readCachedGet("/api/bootstrap/")!;
    expect(cached.payload).toEqual({csrf_token: "fresh"});
    expect(Number.isNaN(Date.parse(cached.cachedAt))).toBe(false);
    expect(window.localStorage.getItem("miscuentas.api./api/bootstrap/")).toBeNull();

    resetApiClientState();
    const planPath = "/api/planning/?month=2026-09";
    const planKey = "miscuentas.api." + planPath;
    window.localStorage.setItem(planKey, JSON.stringify({
      payload: {goal: {active: false}},
      cachedAt: "2026-10-22T10:00:00.000Z",
      schemaVersion: 1,
      endpointVersion: 1,
    }));
    expect(readCachedGet(planPath)).toBeNull();
    clearStoredPayloads(false);
    expect(window.localStorage.getItem(planKey)).toBeNull();

    resetApiClientState();
    let fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({transactions: [{id: 1}]}))
      .mockResolvedValueOnce(jsonResponse({transactions: [{id: 2}]}));
    vi.stubGlobal("fetch", fetchMock);
    await transactionsApi.transactions(new URLSearchParams({page: "1", search: "café"}));
    await transactionsApi.transactions(new URLSearchParams({page: "2", search: "café"}));
    const firstKey = "/api/transactions/?page=1&search=caf%C3%A9";
    const secondKey = "/api/transactions/?page=2&search=caf%C3%A9";
    expect(readCachedGet(firstKey)!.payload).toEqual({transactions: [{id: 1}]});
    expect(readCachedGet(secondKey)!.payload).toEqual({transactions: [{id: 2}]});

    resetApiClientState();

    const bootstrapCached = {payload: {csrf_token: "cached"}, cachedAt: "2026-07-13T11:00:00.000Z", schemaVersion: 1, endpointVersion: 1};
    savePayload("/api/bootstrap/", bootstrapCached.payload);
    fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({error: "Servidor no disponible."}, 503))
      .mockResolvedValueOnce(jsonResponse({error: "Sesión caducada."}, 401));
    vi.stubGlobal("fetch", fetchMock);
    expect((await bootstrapApi.bootstrap()).value).toEqual(bootstrapCached.payload);
    await expect(bootstrapApi.bootstrap()).rejects.toMatchObject({status: 401, message: "Sesión caducada."});

    resetApiClientState();
    const planningKey = "miscuentas.api./api/planning/";
    const planningCached = JSON.stringify({payload: {budgets: []}, cachedAt: "2026-07-13T11:00:00.000Z"});
    window.localStorage.setItem(planningKey, planningCached);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({error: "Conflicto."}, 409)));
    await expect(planningApi.occurrenceAction(12, "confirm")).rejects.toBeInstanceOf(ApiError);
    expect(window.localStorage.getItem(planningKey)).toBe(planningCached);

    resetApiClientState();
    fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({csrf_token: "fresh"}))
      .mockResolvedValueOnce(jsonResponse({ok: true}));
    vi.stubGlobal("fetch", fetchMock);
    expect((await bootstrapApi.bootstrap()).value).toEqual({csrf_token: "fresh"});
    window.localStorage.setItem("miscuentas.api./api/bootstrap/", "cached");
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Storage unavailable", "SecurityError");
    });
    await expect(planningApi.occurrenceAction(5, "confirm")).resolves.toEqual({ok: true});
  });
});
