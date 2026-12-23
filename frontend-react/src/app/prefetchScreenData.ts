import {bootstrapApi} from "./bootstrapApi";
import {searchForTab, type Tab} from "../shared/lib/navigation";
import {reviewApi} from "../features/review/api";
import {statisticsApi} from "../features/statistics/api";
import {readStatisticsRoute, reportParams} from "../features/statistics/statisticsRoute";
import {transactionsApi} from "../features/transactions/api";
import {buildTransactionParams, readTransactionFiltersFromUrl} from "../features/transactions/transactionModel";
import {cacheLifetime} from "../shared/api/client";
import {reviewBatchId} from "../shared/model/imports";
import {csvParams, importsApi} from "../shared/api/imports";

export async function prefetchDatabaseScreen(tab: Tab, search = searchForTab(tab)) {
  const options = {prefetch: true, signal: cacheLifetime()};
  if (tab === "transactions") {
    const filters = readTransactionFiltersFromUrl(search);
    return Promise.all([
      bootstrapApi.options(options),
      transactionsApi.transactions(buildTransactionParams(filters), options),
    ]);
  }
  if (tab === "statistics") {
    const params = reportParams(readStatisticsRoute(search));
    if (params) return statisticsApi.statistics(params, options);
  }
  if (tab === "review") {
    const [imports] = await Promise.all([importsApi.imports(options), reviewApi.bankReview(options)]);
    const requested = search.get("focus") === "csv-review" ? Number(search.get("batch")) : undefined;
    const batch = reviewBatchId(imports, requested);
    if (batch !== undefined) return importsApi.importRows(batch, csvParams(), options);
  }
}
