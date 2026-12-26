import {act, renderHook} from "@testing-library/react";
import {expect, it, vi} from "vitest";
import {useAsyncAction, useRowActions} from "../shared/hooks/useAsyncAction";
import {useLatestTask, useLatestRead} from "../shared/hooks/useLatestRead";

function hold() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {release = resolve;});
  return {wait, release};
}

it("blocks synchronous resubmissions and releases after rejection", async () => {
  const {result} = renderHook(() => useAsyncAction());
  const task = hold();
  const work = vi.fn(async () => {await task.wait; throw new Error("offline");});
  const run = result.current[1];
  let pending!: Promise<unknown>;
  act(() => {
    pending = run(work);
    void run(work);
  });
  expect(work).toHaveBeenCalledOnce();
  expect(result.current[0]).toBe(true);
  await act(async () => {
    task.release();
    await expect(pending).rejects.toThrow("offline");
    expect(await run(async () => 1)).toBe(1);
  });
  expect(result.current[0]).toBe(false);
});

it("serializes only matching row IDs and never mutates prior snapshots", async () => {
  const {result} = renderHook(() => useRowActions<number>());
  const one = hold();
  const two = hold();
  const work = vi.fn(() => one.wait);
  const run = result.current[1];
  act(() => {
    void run(1, work);
    void run(1, work);
    void run(2, () => two.wait);
  });
  const both = result.current[0];
  expect(work).toHaveBeenCalledOnce();
  await act(async () => one.release());
  expect(result.current[0]).toEqual(new Set([2]));
  expect(both).toEqual(new Set([1, 2]));
  await act(async () => two.release());
  expect(result.current[0].size).toBe(0);
});

it("does not end a newer load when an older request settles or publish after cancellation", async () => {
  const {result, unmount} = renderHook(() => useLatestTask());
  const {read, cancel, snapshot} = result.current;
  const first = hold();
  const second = hold();
  const publish = vi.fn();
  act(() => {
    void read(async (current) => {await first.wait; if (current()) publish();});
    void read(async (current) => {await second.wait; if (current()) publish();});
  });
  await act(async () => first.release());
  expect(result.current.loading).toBe(true);
  act(cancel);
  await act(async () => second.release());
  expect(result.current.loading).toBe(false);
  expect(publish).not.toHaveBeenCalled();
  const current = snapshot();
  expect(current()).toBe(true);
  unmount();
  expect(current()).toBe(false);
});

it("reports current errors, clears them on retry and ignores a late failure", async () => {
  const {result} = renderHook(() => useLatestRead("offline"));
  const stale = hold();
  const publish = vi.fn();
  const {read} = result.current;
  act(() => {
    void read(async () => {await stale.wait; throw new Error("stale");}, publish);
  });
  await act(() => read(() => Promise.reject(null), publish));
  expect(result.current.error).toBe("offline");
  await act(() => read(async () => 2, publish));
  await act(async () => stale.release());
  expect(result.current.error).toBe("");
  expect(publish).toHaveBeenCalledExactlyOnceWith(2);
});

it("aborts superseded reads and unmounts without cancelling a different owner", async () => {
  const {result, unmount} = renderHook(() => [useLatestRead("offline"), useLatestRead("offline")]);
  const signals: AbortSignal[] = [];
  const task = hold();
  const work = (signal: AbortSignal) => {
    signals.push(signal);
    return task.wait;
  };
  const publish = vi.fn();
  act(() => {
    void result.current[0].read(work, publish);
    void result.current[1].read(work, publish);
    void result.current[0].read(work, publish);
  });
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false, false]);
  act(() => result.current[0].cancel());
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false, true]);
  unmount();
  expect(signals[1].aborted).toBe(true);
  await act(async () => task.release());
  expect(publish).not.toHaveBeenCalled();
});
