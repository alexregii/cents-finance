import {useLayoutEffect, useRef} from "react";
import {ExternalLink, FileText} from "lucide-react";
import type {Transaction} from "../../shared/model/transactions";
import {useI18n} from "../../shared/i18n/catalog";
import {ActionSheet} from "../../ui/layout/ActionSheet";

export function TransactionAttachmentsDialog({movement, onClose}: {
  movement: Transaction;
  onClose: () => void;
}) {
  const {t} = useI18n();
  const files = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    // Keep Enter on the close button until the user chooses a file.
    const list = files.current;
    if (list?.contains(document.activeElement)) {
      list.closest("dialog")?.querySelector<HTMLButtonElement>(".ui-sheet__close")?.focus({preventScroll: true});
    }
  }, []);
  return <ActionSheet title={t("tx.attachmentsTitle", {description: movement.description})} closeLabel={t("tx.attachmentsClose")} onClose={onClose}>
    <ul className="transaction-attachments-dialog__list" ref={files}>
      {movement.attachments.map((attachment) => <li key={attachment.id}>
        <a href={attachment.url} target="_blank" rel="noreferrer">
          <FileText aria-hidden="true" /><span>{attachment.name}</span><ExternalLink aria-hidden="true" />
        </a>
      </li>)}
    </ul>
  </ActionSheet>;
}
