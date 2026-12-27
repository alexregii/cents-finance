import {useLayoutEffect, useRef, useState} from "react";
import {areAmountsPrivate, displayEuroCents, euroSuffix} from "../../format";
import {useI18n, type MessageKey} from "../../shared/i18n/catalog";
import type {CsvImportPreview, ImportProfile} from "../../shared/model/imports";
import {TextButton} from "../../ui/controls/Button";
import {FormField, Input} from "../../ui/controls/FormField";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";

const formats = {"es-v1": "review.eu.es", "fr-v1": "review.eu.fr", "de-v1": "review.eu.de", profile: "review.profile"} as const;

function civilDate(value: string) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

export function validPreview(preview: CsvImportPreview) {
  const scan = preview?.inspection;
  if (preview?.ok !== true || !scan?.layout?.fields || !Object.prototype.hasOwnProperty.call(formats, scan.layout.format)
    || !Array.isArray(scan.headers) || !scan.headers.every(value => typeof value === "string")
    || typeof preview.destination !== "string" || ![scan.mapped, scan.ambiguous_dates, scan.fees, preview.clear_period].every(flag => typeof flag === "boolean")
    || !Number.isSafeInteger(scan.row_count) || !Number.isSafeInteger(scan.blocked)
    || scan.blocked < 0 || scan.blocked > scan.row_count || !scan.issues || !Array.isArray(scan.rows)) return false;
  if (!scan.mapped) return preview.preview_id === null;
  const valid = scan.row_count - scan.blocked;
  return (scan.blocked > 0 ? preview.preview_id === null : valid > 0 && /^[a-f0-9]{64}$/.test(preview.preview_id ?? ""))
    && /^\d+$/.test(scan.debits) && /^\d+$/.test(scan.credits) && scan.rows.length >= Math.min(3, valid)
    && scan.rows.slice(0, 3).every(row => Number.isSafeInteger(row?.row) && row.row > 0
      && typeof row.description === "string" && row.description.trim() !== "" && Number.isSafeInteger(row.amount_cents)
      && civilDate(row.date) && (row.value_date === null || civilDate(row.value_date)));
}

function balance(raw: string) {
  const currency = euroSuffix.trim();
  const text = raw.trim().replace(/[\u00a0\u202f]/g, " ");
  const value = text.startsWith(currency) ? text.slice(currency.length).trimStart()
    : text.endsWith(currency) ? text.slice(0, -currency.length).trimEnd() : text;
  const sign = value.startsWith("-") ? -1n : 1n;
  const number = value.replace(/^[+-]\s*/, "");
  // A single punctuation mark with three trailing digits is ambiguous.
  const parts = /^(.*?)(?:([.,])(\d{1,2}))?$/.exec(number);
  if (!parts) return null;
  const [, whole, decimal, fraction = ""] = parts;
  if (!whole && !decimal) return null;
  if (!/^\d*$/.test(whole)) {
    const group = /^\d{1,3}([., ])\d{3}(?:\1\d{3})*$/.exec(whole)?.[1];
    if (!group || group === decimal || (!decimal && group !== " " && whole.indexOf(group) === whole.lastIndexOf(group))) return null;
  }
  return sign * BigInt(whole.replace(/[., ]/g, "") + fraction.padEnd(2, "0"));
}

function BalanceCheck({net, clear, editing, onEdit, disabled}: {net: bigint; clear: boolean; editing: boolean; onEdit?: () => void; disabled: boolean}) {
  const {t} = useI18n();
  const [opening, setOpening] = useState("");
  const [closing, setClosing] = useState("");
  const [complete, setComplete] = useState(false);
  const start = balance(opening);
  const end = balance(closing);
  const invalid = (opening.trim() && start === null) || (closing.trim() && end === null);
  const checked = clear && complete && start !== null && end !== null;
  if (!clear) return <p>{t("review.eu.overlap")}</p>;
  const status = <p aria-live="polite">{t(invalid ? "review.eu.invalidBalance" : !checked ? "review.eu.unverified"
    : start + net === end ? "review.eu.balanced" : "review.eu.difference")}</p>;
  if (!editing) return onEdit ? <>
    {(opening || closing) && status}
    <TextButton disabled={disabled} onClick={onEdit}>{t("review.eu.check")}</TextButton>
  </> : null;
  return <div className="review-csv-columns">
    <div>
      <FormField label={t("accounts.openingBalance")}>
        <Input autoFocus inputMode="decimal" maxLength={26} value={opening} onChange={event => setOpening(event.target.value)} />
      </FormField>
      <FormField label={t("review.eu.closing")}>
        <Input inputMode="decimal" maxLength={26} value={closing} onChange={event => setClosing(event.target.value)} />
      </FormField>
    </div>
    <label className="check-row">
      <input type="checkbox" checked={complete} onChange={event => setComplete(event.target.checked)} />
      {t("review.eu.complete")}
    </label>
    {status}
  </div>;
}

export function CsvPreview({preview, profile, privateAmounts, panel, onCheck, disabled}: {
  preview: CsvImportPreview;
  profile?: ImportProfile;
  privateAmounts: boolean;
  panel: "columns" | "balance" | null;
  onCheck: () => void;
  disabled: boolean;
}) {
  const {t, intlLocale} = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (panel) return;
    heading.current?.focus({preventScroll: true});
    heading.current?.scrollIntoView?.({block: "start"});
  }, [panel]);
  const scan = preview.inspection;
  if (!scan.mapped) return <p role="alert" className="review-csv-upload-error">{t("review.eu.problem.mapping")}</p>;
  const {header, format, fields} = scan.layout;
  const titles = [fields.date, fields.description, fields.amount, fields.debit, fields.credit]
    .filter((i): i is number => i !== null).map(i => scan.headers[i]).join(" · ");
  const date = new Intl.DateTimeFormat(intlLocale, {dateStyle: "long", timeZone: "UTC"});
  const rows = scan.rows.slice(0, 3);
  const debits = BigInt(scan.debits);
  const credits = BigInt(scan.credits);
  const net = credits - debits;
  const hidden = privateAmounts || areAmountsPrivate();
  return <section className="review-csv-preview" aria-labelledby="review-csv-format">
    <h3 id="review-csv-format" ref={heading} tabIndex={-1}>{profile ? profile.name + " · " + profile.date_format : t(formats[format])}</h3>
    {!hidden && <span>{titles}</span>}
    <strong role="status">{t("review.eu.sample", {shown: rows.length, total: scan.row_count})} · {preview.destination} · EUR</strong>
    <p>{t("review.eu.count", {accepted: scan.row_count - scan.blocked, blocked: scan.blocked, skipped: header - 1 + scan.blanks})}</p>
    {header > 1 && <p>{t("review.eu.preamble", {row: header})}</p>}
    {scan.blanks > 0 && <p>{t("review.eu.blank", {lines: scan.blank_lines})}</p>}
    {scan.blocked > 0 ? <div role="alert" className="review-csv-upload-error">
      {Object.entries(scan.issues).map(([reason, lines]) => <p key={reason}>
        {t("review.eu.row", {row: lines})} · {t(("review.eu.problem." + reason) as MessageKey)}
      </p>)}
    </div> : <dl>
      <div><dt>{t("review.eu.debits")}</dt><dd>{displayEuroCents(-debits, hidden)}</dd></div>
      <div><dt>{t("review.eu.credits")}</dt><dd>{displayEuroCents(credits, hidden)}</dd></div>
      <div><dt>{t("review.eu.net")}</dt><dd>{displayEuroCents(net, hidden)}</dd></div>
    </dl>}
    {panel !== "balance" && <><ol role="list">
      {rows.map(row => <li key={row.row}>
        <span>
          <small>{t("review.eu.row", {row: row.row})} · <time dateTime={row.date}>{date.format(new Date(row.date))}</time></small>
          {row.value_date && <small>{t("review.eu.value")} · <time dateTime={row.value_date}>{date.format(new Date(row.value_date))}</time></small>}
          <bdi>{row.description}</bdi>
        </span>
        <MoneyAmount value={row.amount_cents / 100} showPlus privateAmounts={hidden} animated={false} />
      </li>)}
    </ol>
    {scan.ambiguous_dates && <p>{t("review.eu.dateOrder")}</p>}
    {fields.debit !== null && <p>{t("review.eu.split")}</p>}
    {fields.invert && <p>{t("review.eu.positive")}</p>}
    {scan.fees && <p>{t("review.eu.fees")}</p>}
    {fields.currency === null && <p>{t("review.eu.noCurrency")}</p>}
    </>}
    {preview.preview_id && !hidden && <BalanceCheck net={net} clear={preview.clear_period} disabled={disabled}
      editing={panel === "balance"} onEdit={panel === null ? onCheck : undefined} />}
  </section>;
}
