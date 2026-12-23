import NumberFlow, {type Format} from "@number-flow/react";
import {getUiIntlLocale, useUiLocale} from "../foundations/locale";

export function AnimatedNumber({value, format, suffix, label, decorative}: {
  value: number;
  format?: Format;
  suffix?: string;
  label?: string;
  decorative?: boolean;
}) {
  const intlLocale = getUiIntlLocale(useUiLocale());
  const formatted = () => value.toLocaleString(intlLocale, format) + (suffix ?? "");
  if (!globalThis.customElements?.get("number-flow-react") || !Number.isFinite(value)) {
    const text = formatted();
    return label || decorative ? <span aria-label={label} aria-hidden={decorative}>{text}</span> : text;
  }

  // A moving wheel contains 0–9 for each digit. Hide it in favor of one stable reading.
  // On this custom element, React serializes a boolean true as an empty attribute.
  return <>
    <NumberFlow
      aria-hidden="true"
      style={{fontVariantNumeric: "tabular-nums"}}
      value={value}
      locales={intlLocale}
      format={format}
      suffix={suffix}
    />
    {!decorative && <span className="sr-only">{label ?? formatted()}</span>}
  </>;
}
