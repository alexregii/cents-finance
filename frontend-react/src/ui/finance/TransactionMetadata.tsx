import {Paperclip} from "lucide-react";
import {uiText, useUiLocale, type UiLocale} from "../foundations/locale";

export function attachmentLabel(count: number, locale: UiLocale) {
  const noun = count === 1 ? uiText("attachment", locale) : uiText("attachments", locale);
  return `${count} ${noun}`;
}

export function TransactionMetadata({
  isRefund = false,
  isTransfer = false,
  transferFrom,
  transferTo,
  attachmentCount = 0,
  contextDetail,
}: {
  isRefund?: boolean;
  isTransfer?: boolean;
  transferFrom?: string;
  transferTo?: string;
  attachmentCount?: number;
  contextDetail?: string;
}) {
  const locale = useUiLocale();
  const transfer = uiText("bankTransfer", locale);
  const text = [
    isTransfer && (transferFrom && transferTo ? `${transfer} · ${transferFrom} → ${transferTo}` : transfer),
    isRefund && uiText("refund", locale),
    attachmentCount && attachmentLabel(attachmentCount, locale),
    contextDetail,
  ].filter(Boolean).join(" · ");

  if (!text) return null;
  return <span className="ui-transaction-metadata">{attachmentCount ? <Paperclip aria-hidden="true" /> : null}{text}</span>;
}
