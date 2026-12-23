import {readCachedGet, readWithVersion, type ReadOptions, type ReadVersion} from "../shared/api/client";
import type {BootstrapPayload, OptionsPayload} from "../shared/model/bootstrap";

const bootstrapPath = "/api/bootstrap/";
export const cachedBootstrap = () => {
  const payload = readCachedGet<BootstrapPayload>(bootstrapPath)?.payload;
  return payload
    && typeof payload.csrf_token === "string"
    && payload.metrics
    && payload.review
    && Array.isArray(payload.accounts)
    && Array.isArray(payload.categories)
    && Array.isArray(payload.recent)
    && payload.dashboard
    ? payload
    : null;
};

type BootstrapRead = ReadOptions & {cache?: "no-cache"; track?: ReadVersion; headers?: HeadersInit};

// Mount effects can be discarded by StrictMode before the first network turn.
async function read<T>(path: string, options?: BootstrapRead) {
  if (options?.signal && !options.prefetch) await Promise.resolve();
  return readWithVersion<T>(path, options);
}

export const bootstrapApi = {
  bootstrap: (signal?: AbortSignal, track?: ReadVersion) => read<BootstrapPayload>(bootstrapPath, {
    signal, track, headers: {Prefer: 'include="overview"'},
  }),
  options: (options?: BootstrapRead) => read<OptionsPayload>("/api/options/", options),
};
