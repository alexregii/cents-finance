import {request} from "./client";

export const bankingApi = {
  syncBank: (id: number) => request(`/api/bank-connections/${id}/sync/async/`, {method: "POST"}),
  autoSyncBanks: () => request<{ok: boolean; started: number; connection_ids: number[]}>("/api/bank-connections/sync/auto/", {method: "POST"}),
  bankStatus: (id: number) => request(`/api/bank-connections/${id}/status/`),
  disconnectBank: (id: number) => request(`/api/bank-connections/${id}/disconnect/`, {method: "POST"}),
};
