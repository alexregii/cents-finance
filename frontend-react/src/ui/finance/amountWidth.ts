// Use only the visible label, including localized separators, sign and currency.
export function amountWidth(label: string) {
  return label.length >= 18 ? "long" : label.length >= 13 ? "medium" : undefined;
}
