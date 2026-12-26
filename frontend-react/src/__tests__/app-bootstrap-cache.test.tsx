import {savePayload, clearStoredPayloads} from "../shared/api/offline";
import {act, cleanup, renderHook, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {bootstrapApi} from "../app/bootstrapApi";
import {useAppBootstrap} from "../app/hooks/useAppBootstrap";
import * as client from "../shared/api/client";
import type {BootstrapPayload} from "../shared/model/bootstrap";

const apiMock = {bootstrap: vi.fn(), options: vi.fn()};

const payload = (csrfToken: string) => ({
  csrf_token: csrfToken,
  metrics: {start: "2026-08-01", end: "2026-08-31", income: 0, expense: 0, net_savings: 0},
  review: {},
  accounts: [],
  categories: [],
  recent: [],
  budget_items: [],
  signals: [],
  connections: [],
  preferences: {},
  dashboard: {},
}) as unknown as BootstrapPayload;

function resetScenario() {
  cleanup();
  apiMock.bootstrap.mockReset();
  apiMock.options.mockReset();
  clearStoredPayloads(false);
  window.localStorage.clear();
}

describe("bootstrap stale-while-revalidate", () => {
  beforeEach(() => {
    resetScenario();
    vi.spyOn(bootstrapApi, "bootstrap").mockImplementation(async (signal) => ({
      lifetime: client.dataLifetime(), value: await apiMock.bootstrap(signal),
    }));
    vi.spyOn(bootstrapApi, "options").mockImplementation(async (params) => ({
      lifetime: client.dataLifetime(), value: await apiMock.options(params),
    }));
  });
  afterEach(() => {
    resetScenario();
    vi.restoreAllMocks();
  });

  it("renders valid cache immediately, deduplicates concurrent reloads, and renews options without unmounting", async () => {
    const cached = payload("cached-token");
    const fresh = payload("fresh-token");
    savePayload("/api/bootstrap/", cached);
    let resolveNetwork!: (value: BootstrapPayload) => void;
    apiMock.bootstrap.mockReturnValue(new Promise<BootstrapPayload>((resolve) => { resolveNetwork = resolve; }));
    const cachedHook = renderHook(() => useAppBootstrap());
    expect(cachedHook.result.current.bootstrap).toEqual(cached);
    expect(cachedHook.result.current.loading).toBe(false);
    expect(cachedHook.result.current.validatingCache).toBe(true);
    await waitFor(() => expect(apiMock.bootstrap).toHaveBeenCalledTimes(1));
    await act(async () => { resolveNetwork(fresh); });
    await waitFor(() => expect(cachedHook.result.current.bootstrap).toEqual(fresh));
    expect(cachedHook.result.current.validatingCache).toBe(false);
    cachedHook.unmount();

    resetScenario();
    let resolveDedup!: (value: BootstrapPayload) => void;
    apiMock.bootstrap.mockReturnValue(new Promise<BootstrapPayload>((resolve) => { resolveDedup = resolve; }));
    const dedupHook = renderHook(() => useAppBootstrap());
    await waitFor(() => expect(apiMock.bootstrap).toHaveBeenCalledTimes(1));
    const first = dedupHook.result.current.reload();
    const second = dedupHook.result.current.reload();
    resolveDedup(payload("fresh-token"));
    await act(async () => { await Promise.all([first, second]); });
    expect(apiMock.bootstrap).toHaveBeenCalledTimes(1);
    dedupHook.unmount();

    resetScenario();
    const initialOptions = {transaction_kinds: [{value: "expense", label: "Gasto"}]} as never;
    const refreshedOptions = {transaction_kinds: [{value: "income", label: "Ingreso"}]} as never;
    apiMock.bootstrap.mockResolvedValue(payload("fresh-token"));
    apiMock.options.mockResolvedValue(initialOptions);
    const optionsHook = renderHook(() => useAppBootstrap());
    await act(async () => { await optionsHook.result.current.ensureOptions(); });
    expect(optionsHook.result.current.options).toEqual(initialOptions);
    expect(apiMock.options).toHaveBeenCalledOnce();
    apiMock.options.mockResolvedValue(refreshedOptions);
    await act(async () => { await optionsHook.result.current.reload(); });
    expect(optionsHook.result.current.options).toEqual(refreshedOptions);
    expect(apiMock.options).toHaveBeenCalledTimes(2);
    optionsHook.unmount();
  });

  it("starts a fresh bootstrap after a write even if the previous refresh is still pending", async () => {
    let finish!: (value: BootstrapPayload) => void;
    apiMock.bootstrap.mockReturnValueOnce(new Promise<BootstrapPayload>((resolve) => {finish = resolve;}))
      .mockResolvedValue(payload("after"));
    vi.spyOn(window, "fetch").mockResolvedValueOnce(Response.json({created: 0}));
    const {result} = renderHook(() => useAppBootstrap());
    const previous = result.current.reload();
    await client.request("/api/planning/prepare/", {method: "POST"});
    await act(async () => {
      const current = result.current.reload();
      finish(payload("before"));
      await Promise.all([previous, current]);
    });
    expect(result.current.bootstrap?.csrf_token).toBe("after");
    expect(apiMock.bootstrap).toHaveBeenCalledTimes(2);
  });

  it("renews resolved options after a write even before the next app reload", async () => {
    const before = {transaction_kinds: [{value: "expense", label: "Antes"}]};
    const after = {transaction_kinds: [{value: "income", label: "Después"}]};
    apiMock.bootstrap.mockResolvedValue(payload("initial"));
    apiMock.options.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    vi.spyOn(window, "fetch").mockImplementation(async () => Response.json({created: 0}));
    const {result} = renderHook(() => useAppBootstrap());
    await act(async () => { await result.current.ensureOptions(); });
    await client.request("/api/search/", {method: "POST"});
    await expect(result.current.ensureOptions()).resolves.toEqual(before);
    await client.request("/api/planning/prepare/", {method: "POST"});
    await act(async () => {
      const current = result.current.ensureOptions();
      expect(result.current.ensureOptions()).toBe(current);
      await expect(current).resolves.toEqual(after);
    });
    expect(result.current.options).toEqual(after);
    expect(apiMock.options).toHaveBeenCalledTimes(2);
  });

  it("discards pending options and bootstrap after invalidation without waiting for another reload", async () => {
    const publish = vi.spyOn(client, "setCsrfToken");
    let finishBootstrap!: (value: BootstrapPayload) => void;
    let finishOptions!: (value: unknown) => void;
    apiMock.bootstrap.mockReturnValueOnce(new Promise<BootstrapPayload>((resolve) => { finishBootstrap = resolve; }));
    apiMock.options.mockReturnValueOnce(new Promise((resolve) => { finishOptions = resolve; }));
    const {result} = renderHook(() => useAppBootstrap());
    const bootstrap = result.current.reload();
    const options = result.current.ensureOptions().catch((reason) => reason);
    await client.clearSession();
    await act(async () => {
      finishBootstrap(payload("expired"));
      finishOptions({transaction_kinds: []});
      await Promise.all([bootstrap, options]);
    });
    expect(result.current.bootstrap).toBeNull();
    expect(result.current.options).toBeNull();
    expect(result.current.error).toBe("");
    expect(publish).not.toHaveBeenCalled();
  });

  it("never relabels a pre-write delivery while publishing it, including bootstrap", async () => {
    const latest = {transaction_kinds: [{value: "expense", label: "Actual"}]};
    const outdated = {transaction_kinds: [{value: "expense", label: "Antigua"}]};
    let release!: () => void;
    const delivery = new Promise<void>((resolve) => {release = resolve;});
    vi.spyOn(window, "fetch").mockResolvedValueOnce(Response.json({created: 1}));
    apiMock.bootstrap.mockReturnValueOnce(delivery.then(() => payload("old"))).mockResolvedValue(payload("current"));
    apiMock.options.mockReturnValueOnce(delivery.then(() => outdated)).mockResolvedValue(latest);
    const seen: unknown[] = [];
    const {result} = renderHook(() => {
      const current = useAppBootstrap();
      seen.push(current.bootstrap?.csrf_token, current.options);
      return current;
    });
    const first = result.current.ensureOptions();
    await act(async () => {
      await client.request("/api/planning/prepare/", {method: "POST"});
      release();
      await first;
    });
    expect(seen).not.toContain("old");
    expect(seen).not.toContainEqual(outdated);
    expect(result.current.bootstrap?.csrf_token).toBe("current");
    expect(result.current.options).toEqual(latest);
    await expect(result.current.ensureOptions()).resolves.toEqual(latest);
    expect(bootstrapApi.bootstrap).toHaveBeenCalledTimes(2);
    expect(bootstrapApi.options).toHaveBeenCalledTimes(2);
  });

  it("keeps a late options failure from clearing the replacement or reporting a stale error", async () => {
    const fresh = {transaction_kinds: [{value: "income", label: "Actual"}]};
    apiMock.bootstrap.mockResolvedValue(payload("initial"));
    let fail!: (reason: Error) => void;
    apiMock.options.mockReturnValueOnce(new Promise((_, reject) => {fail = reject;})).mockResolvedValue(fresh);
    vi.spyOn(window, "fetch").mockResolvedValueOnce(Response.json({created: 0}));
    const {result} = renderHook(() => useAppBootstrap());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const previous = result.current.ensureOptions().catch((error) => error);
    await client.request("/api/planning/prepare/", {method: "POST"});
    await act(async () => {
      const current = result.current.ensureOptions().catch((error) => error);
      fail(new Error("antigua"));
      await expect(previous).resolves.toMatchObject({name: "AbortError"});
      await expect(current).resolves.toEqual(fresh);
    });
    await expect(result.current.ensureOptions()).resolves.toEqual(fresh);
    expect(result.current.options).toEqual(fresh);
    expect(apiMock.options).toHaveBeenCalledTimes(2);
  });

  it("retains the last good options while a failed renewal stays retryable", async () => {
    const before = {transaction_kinds: [{value: "expense", label: "Antes"}]};
    const after = {transaction_kinds: [{value: "income", label: "Después"}]};
    const onStart = vi.fn();
    apiMock.bootstrap.mockResolvedValue(payload("current"));
    apiMock.options.mockResolvedValueOnce(before).mockRejectedValueOnce(new Error("sin red")).mockResolvedValueOnce(after);
    const {result} = renderHook(() => useAppBootstrap(onStart));
    await act(async () => { await result.current.ensureOptions(); });
    await act(async () => {
      const reload = result.current.reload();
      expect(result.current.reload()).toBe(reload);
      await expect(reload).rejects.toThrow("sin red");
    });
    expect(result.current.options).toEqual(before);
    await act(async () => { await result.current.ensureOptions(); });
    expect(result.current.options).toEqual(after);
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(apiMock.options).toHaveBeenCalledTimes(3);
  });

  it("retries requested movement options on refresh after a first failure", async () => {
    const options = {transaction_kinds: []};
    apiMock.bootstrap.mockResolvedValue(payload("fresh-token"));
    apiMock.options.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(options);
    const {result} = renderHook(() => useAppBootstrap());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await expect(result.current.ensureOptions()).rejects.toThrow("offline");
    await act(async () => { await result.current.reload(); });
    expect(result.current.options).toEqual(options);
    expect(apiMock.options).toHaveBeenCalledTimes(2);
  });

  it("renews options only once per reload and ignores an earlier preload that finishes last", async () => {
    apiMock.bootstrap.mockResolvedValue(payload("initial"));
    let finish!: (options: unknown) => void;
    const updated = {transaction_kinds: [{value: "expense", label: "Actual"}]};
    apiMock.options.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValue(updated);
    const {result} = renderHook(() => useAppBootstrap());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const preload = result.current.ensureOptions();
    expect(result.current.ensureOptions()).toBe(preload);
    let refresh!: Promise<unknown>;
    await act(async () => { refresh = Promise.all([result.current.reload(), result.current.reload()]); });
    const requests = apiMock.options.mock.calls.length;
    await act(async () => { finish({transaction_kinds: []}); await Promise.all([expect(preload).rejects.toMatchObject({name: "AbortError"}), refresh]); });
    expect(requests).toBe(2);
    expect(result.current.options).toEqual(updated);
    await expect(result.current.ensureOptions()).resolves.toEqual(updated);
    expect(apiMock.options).toHaveBeenCalledTimes(2);
  });

  it("does not start an options renewal in a session that already unmounted", async () => {
    apiMock.bootstrap.mockResolvedValue(payload("initial"));
    apiMock.options.mockResolvedValue({transaction_kinds: []});
    const {result, unmount} = renderHook(() => useAppBootstrap());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.ensureOptions(); });
    let finish!: (value: BootstrapPayload) => void;
    apiMock.bootstrap.mockReturnValueOnce(new Promise<BootstrapPayload>((resolve) => {finish = resolve;}));
    const refresh = result.current.reload();
    unmount();
    finish(payload("previous-session"));
    await refresh;
    expect(apiMock.options).toHaveBeenCalledOnce();
    expect(apiMock.bootstrap.mock.calls[1][0].aborted).toBe(true);
  });

  it("only calls the current reload listener when the user requests another refresh", async () => {
    const initial = vi.fn();
    const latest = vi.fn();
    apiMock.bootstrap.mockResolvedValue(payload("initial"));
    apiMock.options.mockResolvedValue({transaction_kinds: []});
    const {result, rerender} = renderHook((onStart) => useAppBootstrap(onStart), {initialProps: initial});
    await act(async () => { await result.current.ensureOptions(); });
    rerender(latest);
    expect(initial).toHaveBeenCalledOnce();
    expect(latest).not.toHaveBeenCalled();
    await act(async () => { await result.current.reload(); });
    expect(latest).toHaveBeenCalledOnce();
    expect(apiMock.bootstrap).toHaveBeenCalledTimes(2);
    expect(apiMock.options).toHaveBeenCalledTimes(2);
  });

  it("can finish mounting after StrictMode cancels its first bootstrap", async () => {
    apiMock.bootstrap.mockImplementation((signal: AbortSignal) => new Promise<BootstrapPayload>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {once: true});
      queueMicrotask(() => resolve(payload("ready")));
    }));
    const {result} = renderHook(() => useAppBootstrap(), {reactStrictMode: true});
    await waitFor(() => expect(result.current.bootstrap?.csrf_token).toBe("ready"));
    expect(result.current.error).toBe("");
    expect(apiMock.bootstrap.mock.calls.map(([signal]) => signal.aborted)).toEqual([true, false]);
  });

  it("does not publish the bootstrap of an app that has already unmounted", async () => {
    const publish = vi.spyOn(client, "setCsrfToken");
    let finish!: (value: BootstrapPayload) => void;
    apiMock.bootstrap.mockReturnValueOnce(new Promise<BootstrapPayload>((resolve) => { finish = resolve; }));
    const previous = renderHook(() => useAppBootstrap());
    previous.unmount();
    apiMock.bootstrap.mockResolvedValue(payload("current"));
    const current = renderHook(() => useAppBootstrap());
    await waitFor(() => expect(current.result.current.loading).toBe(false));
    await act(async () => { finish(payload("previous")); });
    expect(publish).toHaveBeenLastCalledWith("current");
    expect(current.result.current.bootstrap).toEqual(payload("current"));
  });
});
