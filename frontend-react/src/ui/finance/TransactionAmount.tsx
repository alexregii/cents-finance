import {createContext, useContext} from "react";
import {areAmountsPrivate, compactEuroNumberFormat, displayCompactEuro, displayEuro, euroNumberFormat, euroSuffix, maskedEuro} from "../../format";
import {uiText, useUiLocale} from "../foundations/locale";
import {AnimatedNumber} from "./AnimatedNumber";

export type MoneyTone = "income" | "expense" | "neutral" | "inherit";
export const MoneyAmountPrivacy = createContext(false);

type TransactionAmountProps = {
  value: number;
  privateAmounts?: boolean;
  tone?: MoneyTone;
  label?: string;
  animated?: boolean;
  compact?: boolean;
  showPlus?: boolean;
  separateDecimals?: boolean;
  fitToRow?: boolean;
};

export function TransactionAmount(props: TransactionAmountProps) {
  const locale = useUiLocale();
  const {value, privateAmounts = false, tone = "neutral", label, animated = true, compact = false} = props;
  const amountLabel = label ?? uiText("amount", locale);
  const scopedPrivacy = useContext(MoneyAmountPrivacy);
  const className = `ui-money-amount ui-money-amount--${tone}`;

  // Explicit privacy and inherited privacy have different masks. Neither mounts the number animation.
  if (privateAmounts || scopedPrivacy || areAmountsPrivate()) {
    return <span className={className} aria-label={uiText("hiddenAmount", locale)}>
      {privateAmounts ? displayEuro(value, true) : maskedEuro}
    </span>;
  }

  const sign = props.showPlus && value > 0 ? "+" : "";
  const displayValue = sign + (compact ? displayCompactEuro(value) : displayEuro(value, false));
  const format = compact ? compactEuroNumberFormat : euroNumberFormat;
  const decimalSeparator = locale === "en" ? "." : ",";
  const split = props.separateDecimals && !compact ? displayValue.lastIndexOf(decimalSeparator) : -1;
  // Measure the visible label, including localized separators, sign and currency.
  const length = props.fitToRow ? displayValue.length : 0;
  const width = length >= 18 ? "long" : length >= 13 ? "medium" : undefined;
  return <span className={className} data-amount-width={width} role={animated ? "img" : undefined} aria-label={`${amountLabel}: ${displayValue}`}>
    {animated ? <AnimatedNumber
      label={displayValue}
      value={value}
      format={sign ? {...format, signDisplay: "always"} : format}
      suffix={compact ? euroSuffix : undefined}
    /> : split < 0 ? displayValue : <>{displayValue.slice(0, split)}<span className="ui-money-amount__decimals">{displayValue.slice(split)}</span></>}
  </span>;
}
