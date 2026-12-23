import {Paperclip} from "lucide-react";

export function TransactionMetadata({
  sourceLabel,
  isRefund = false,
  isTransfer = false,
  transferFrom,
  transferTo,
  attachmentCount = 0,
  contextDetail,
}: {
  sourceLabel?: string;
  isRefund?: boolean;
  isTransfer?: boolean;
  transferFrom?: string;
  transferTo?: string;
  attachmentCount?: number;
  contextDetail?: string;
}) {
  const transfer = transferFrom && transferTo ? `Transferencia · ${transferFrom} → ${transferTo}` : "Transferencia";
  const text = [
    sourceLabel,
    isTransfer && transfer,
    isRefund && "Reembolso",
    attachmentCount && `${attachmentCount} adjunto${attachmentCount > 1 ? "s" : ""}`,
    contextDetail,
  ].filter(Boolean).join(" · ");

  if (!text) return null;
  return <span className="ui-transaction-metadata">{attachmentCount ? <Paperclip aria-hidden="true" /> : null}{text}</span>;
}
