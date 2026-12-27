import {jsonBody, request} from "../../shared/api/client";
import type {Account} from "../../shared/model/accounts";
import type {AccountDetail, BankDirectory, ReconciliationSnapshot} from "./types";

export type BankSetupInfo = {callback: string; certificate: string | null; revalidate: boolean};
const setupPath = "/api/bank-connect/setup/";

export const accountsApi = {
  bankSetup: (signal: AbortSignal) => request<BankSetupInfo>(setupPath, {signal, cache: "no-store"}),
  prepareBank: () => request<BankSetupInfo>(setupPath, {method: "POST", body: jsonBody({action: "prepare"})}),
  activateBank: (input: {id: string; password: string}) =>
    request<{ok: true}>(setupPath, {method: "POST", body: jsonBody({action: "activate", ...input})}),
  bankConnectOptions: (country: string, signal: AbortSignal) =>
    request<BankDirectory>(`/api/bank-connect/${country ? `?country=${encodeURIComponent(country)}` : ""}`, {signal, cache: "no-store"}),
  chooseBankAccounts: (token: string, action: {targets: (number | null)[]} | {cancel: true}) =>
    request<{ok: true; revoked?: boolean; linked?: number}>("/api/bank-connections/choose/", {
      method: "POST", body: jsonBody({token, ...action}), invalidateOnFailure: true,
    }),
  startBankConnect: (input: {bank_name: string; bank_country: string; return_to?: string}) =>
    request<{ok: true; url: string}>("/api/bank-connect/", {method: "POST", body: jsonBody(input)}),
  reconnectBank: (id: number, return_to?: string) =>
    request<{ok: true; url: string}>(`/api/bank-connections/${id}/reconnect/`, {method: "POST", body: jsonBody({return_to})}),
  createAccount: (input: Record<string, unknown>) => request<{ok: true; account: Account}>("/api/accounts/", {method: "POST", body: jsonBody(input)}),
  updateAccount: (id: number, input: Record<string, unknown>) =>
    request<{ok: true; account: Account}>(`/api/accounts/${id}/`, {method: "PATCH", body: jsonBody(input)}),
  accountDetail: (id: number) => request<AccountDetail>(`/api/accounts/${id}/`, {
    headers: {Prefer: 'include="actions"'},
  }),
  reconciliations: (id: number) => request<{snapshots: ReconciliationSnapshot[]}>(`/api/accounts/${id}/reconciliations/`),
  saveReconciliation: (id: number, input: {date: string; statement_balance: string}) =>
    request<{ok: true; snapshot: ReconciliationSnapshot}>(`/api/accounts/${id}/reconciliations/`, {method: "POST", body: jsonBody(input)}),
  deleteAccount: (id: number) => request<{ok: true; message: string}>(`/api/accounts/${id}/`, {method: "DELETE"}),
};
