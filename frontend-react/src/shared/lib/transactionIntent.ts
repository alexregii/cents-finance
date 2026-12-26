export const transactionFilterParams = [
  ["month", "month"], ["dateFrom", "date_from"], ["dateTo", "date_to"], ["kind", "kind"],
  ["account", "account"], ["category", "category"], ["categoryFamily", "category_family"], ["source", "source"],
] as const;

const passthroughKeys = [
  "has_attachment", "match_subscription", ...transactionFilterParams.map(([, param]) => param), "analytics", "statistics_attribution", "page",
] as const;

export const transactionFilterKeys = [
  "q", ...passthroughKeys, "description", "exact_description",
];

type TransactionIntentFilters = Partial<Record<
  "q" | "description" | "exact_description" | typeof passthroughKeys[number],
  string | number | null | undefined
>>;

export type TransactionIntent = string | URL | TransactionIntentFilters;

/** Canonical, exact route for any feature that opens a filtered Movements view. */
export const transactionIntentHref = (intent: TransactionIntent): string => {
  const source = typeof intent === "string" || intent instanceof URL
    ? new URL(intent, window.location.origin)
    : null;
  const raw = source ? source.searchParams : new URLSearchParams();
  if (!source) {
    Object.entries(intent).forEach(([key, value]) => {
      if (value !== null && value !== undefined && value !== "") raw.set(key, String(value));
    });
  }
  const search = new URLSearchParams();
  const purchaseDescription = raw.get("statistics_attribution") === "purchase" ? raw.get("description") : "";
  const exactDescription = raw.get("exact_description") || purchaseDescription;
  const query = raw.get("q") || (!exactDescription ? raw.get("description") : "") || "";
  if (query) search.set("q", query);
  if (exactDescription) search.set("exact_description", exactDescription);
  passthroughKeys.forEach((key) => {
    const value = raw.get(key);
    if (value) search.set(key, value);
  });
  search.set("tab", "transactions");
  return `/?${search}${source?.hash || ""}`;
};

export const isTransactionIntentHref = (href: string): boolean => {
  try {
    const target = new URL(href, window.location.origin);
    return target.origin === window.location.origin
      && (target.searchParams.get("tab") === "transactions" || /^\/movimientos\/?$/.test(target.pathname));
  } catch {
    return false;
  }
};
