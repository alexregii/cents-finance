import {useState} from "react";
import {useI18n, type MessageKey} from "../../shared/i18n/catalog";
import type {CsvColumn, CsvInspection, CsvLayout, ImportProfile} from "../../shared/model/imports";
import {TextButton} from "../../ui/controls/Button";
import {FormField, Input, Select} from "../../ui/controls/FormField";

export function CsvColumns({request, scan, profile, disabled, privateAmounts, onChange}: {
  request: Partial<CsvLayout>;
  scan?: CsvInspection;
  profile?: ImportProfile;
  disabled: boolean;
  privateAmounts: boolean;
  onChange: (layout: Partial<CsvLayout>) => void;
}) {
  const {t} = useI18n();
  const [split, setSplit] = useState<boolean>();
  const layout = {...scan?.layout, ...request};
  const {header = 1, delimiter = profile?.delimiter ?? ";", fields} = layout;
  const separate = split ?? (fields?.debit != null || fields?.credit != null);
  const separators = new Set([";", ",", "\t", "|", profile?.delimiter ?? ";"]);
  const changeSource = (header: number, delimiter: string) => {
    setSplit(undefined);
    onChange({header, delimiter});
  };
  const set = (values: Partial<CsvLayout["fields"]>) => {
    if (fields) onChange({...layout, fields: {...fields, ...values}});
  };
  const column = (key: CsvColumn, label: MessageKey) =>
    <FormField label={t(label)}>
      <Select disabled={disabled || (key === "currency" && scan?.currency_locked)}
        value={fields?.[key] ?? ""} onChange={event => set({[key]: event.target.value === "" ? null : Number(event.target.value)})}>
        <option value="">—</option>
        {scan?.headers.map((title, i) => <option value={i} key={i}>
          {privateAmounts ? t("review.eu.column", {n: i + 1}) : title}
        </option>)}
      </Select>
    </FormField>;
  return <div className="review-csv-columns">
    <div>
      <FormField label={t("review.eu.header")}>
        <Input type="number" min={1} step={1} required autoFocus defaultValue={header} disabled={disabled}
          onChange={event => {
            const n = event.target.valueAsNumber;
            if (Number.isSafeInteger(n) && n > 0) changeSource(n, delimiter);
          }} />
      </FormField>
      <FormField label={t("settings.csv.field.delimiter")}>
        <Select disabled={disabled} value={delimiter} onChange={event => changeSource(header, event.target.value)}>
          {[...separators].map(value => <option key={value} value={value}>{value === ";" ? t("settings.csv.sepSemicolon")
            : value === "," ? t("settings.csv.sepComma") : value === "\t" ? t("settings.csv.sepTab") : t("settings.csv.sepOther", {sep: value})}</option>)}
        </Select>
      </FormField>
      {fields && scan && <>
        {!profile && <FormField label={t("settings.csv.field.date_format")}>
          <Select value={layout.format} disabled={disabled}
            onChange={event => onChange({...layout, format: event.target.value as CsvLayout["format"]})}>
            <option value="es-v1">{t("review.eu.es")}</option>
            <option value="fr-v1">{t("review.eu.fr")}</option>
            <option value="de-v1">{t("review.eu.de")}</option>
          </Select>
        </FormField>}
        {column("date", "review.eu.operation")}
        {column("value_date", "review.eu.value")}
        {column("description", "tx.concept")}
        <FormField label={t("review.eu.sign")}>
          <Select disabled={disabled} value={separate ? "split" : fields.invert ? "invert" : "signed"} onChange={event => {
            const separate = event.target.value === "split";
            setSplit(separate);
            set({amount: separate ? null : fields.amount, debit: null, credit: null, invert: event.target.value === "invert"});
          }}>
            <option value="signed">{t("review.eu.negative")}</option>
            <option value="invert">{t("review.eu.positive")}</option>
            <option value="split">{t("review.eu.two")}</option>
          </Select>
        </FormField>
        {separate ? <>{column("debit", "review.eu.debits")}{column("credit", "review.eu.credits")}</>
          : column("amount", "settings.csv.field.amount_column")}
        {column("currency", "review.eu.currency")}
      </>}
    </div>
  </div>;
}
