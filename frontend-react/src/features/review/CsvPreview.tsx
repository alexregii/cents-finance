import {useLayoutEffect, useRef} from "react";
import {useI18n} from "../../shared/i18n/catalog";
import type {CsvImportPreview} from "../../shared/model/imports";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";

// These are the template's required columns, independent of the interface language.
const formats = {
  "es-v1": {label: "review.eu.es", columns: "Fecha · Concepto", amount: "Importe", split: "Cargo · Abono"},
  "fr-v1": {label: "review.eu.fr", columns: "Date · Libellé", amount: "Montant", split: "Débit · Crédit"},
  "de-v1": {label: "review.eu.de", columns: "Buchungstag · Verwendungszweck", amount: "Betrag", split: "Soll · Haben"},
} as const;

export function hasCsvSample(preview: CsvImportPreview) {
  return preview?.ok === true && Object.prototype.hasOwnProperty.call(formats, preview.template)
    && [preview.ambiguous_dates, preview.split_amounts, preview.fees, preview.currency_column].every((flag) => typeof flag === "boolean")
    && Array.isArray(preview.rows) && preview.rows.length > 0 && Number.isSafeInteger(preview.row_count)
    && preview.row_count >= preview.rows.length && preview.rows.slice(0, 3).every((row) =>
      Number.isSafeInteger(row?.row) && row.row > 0 && typeof row.description === "string" && row.description.trim() !== ""
      && Number.isSafeInteger(row.amount_cents) && typeof row.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.date)
      && Number.isFinite(Date.parse(row.date)) && new Date(row.date).toISOString().slice(0, 10) === row.date);
}

export function CsvPreview({preview, account, privateAmounts}: {
  preview: CsvImportPreview;
  account: string;
  privateAmounts: boolean;
}) {
  const {t, intlLocale} = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus({preventScroll: true});
    heading.current?.scrollIntoView?.({block: "start"});
  }, []);
  const format = formats[preview.template];
  const date = new Intl.DateTimeFormat(intlLocale, {dateStyle: "long", timeZone: "UTC"});
  const rows = preview.rows.slice(0, 3);
  return <section className="review-csv-preview" aria-labelledby="review-csv-format">
    <h3 id="review-csv-format" ref={heading} tabIndex={-1}>{t(format.label)}</h3>
    <span lang={preview.template.slice(0, 2)}>{format.columns} · {preview.split_amounts ? format.split : format.amount}</span>
    <strong role="status">{t("review.eu.sample", {shown: rows.length, total: preview.row_count})} · {account}</strong>
    <ol role="list">
      {rows.map((row) => <li key={row.row}>
        <span>
          <small>{t("review.eu.row", {row: row.row})} · <time dateTime={row.date}>{date.format(new Date(row.date))}</time></small>
          <bdi>{row.description}</bdi>
        </span>
        <MoneyAmount value={row.amount_cents / 100} showPlus privateAmounts={privateAmounts} animated={false} />
      </li>)}
    </ol>
    {preview.ambiguous_dates && <p>{t("review.eu.dateOrder")}</p>}
    {preview.split_amounts && <p>{t("review.eu.split")}</p>}
    {preview.fees && <p>{t("review.eu.fees")}</p>}
    {!preview.currency_column && <p>{t("review.eu.noCurrency")}</p>}
  </section>;
}
