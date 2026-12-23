import {jsonBody, request, type ReadOptions} from "../../shared/api/client";
import type {MonthlyCloseRequest, MonthlyCloseState, MonthStatisticsPayload, StatisticsBasis, StatisticsPayload} from "./types";

export const statisticsApi = {
  // Keep the existing report URL so prefetch and saved offline reports share a key.
  statistics: (params: URLSearchParams, options?: ReadOptions) => request<StatisticsPayload>(
    `/api/statistics/?${params}`, {...options, headers: {Prefer: 'include="income_categories"'}},
  ),
  monthStatistics: (detailUrl: string, signal?: AbortSignal) => request<MonthStatisticsPayload>(detailUrl, {signal}),
  monthlyClose: (month: string, basis: StatisticsBasis, signal?: AbortSignal) => request<MonthlyCloseState>(`/api/monthly-closes/?${new URLSearchParams({month, basis}).toString()}`, {cache: "no-store", signal}),
  createMonthlyClose: (payload: MonthlyCloseRequest) => request<MonthlyCloseState>("/api/monthly-closes/", {method: "POST", body: jsonBody(payload)}),
};
