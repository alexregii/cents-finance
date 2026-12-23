import {request} from "../shared/api/client";
import type {CommandSearchPayload} from "../shared/model/search";

export const commandSearchApi = {
  search: (query: string, signal?: AbortSignal) => request<CommandSearchPayload>("/api/search/", {
    method: "POST",
    signal,
    body: JSON.stringify({query}),
  }),
};
