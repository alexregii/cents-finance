import {createContext, useContext, type ReactNode} from "react";
import {useI18n} from "../i18n/catalog";
import {Button, TextButton} from "../../ui/controls/Button";
import {createPortal} from "react-dom";

export const SectionToolsHost = createContext<{
  element: HTMLDivElement | null;
  openCommandPalette: () => void;
} | null>(null);

/** Screen controls stay with their own state, including in an isolated screen. */
export function SectionTools({active, children}: {active: boolean; children: ReactNode}) {
  const host = useContext(SectionToolsHost);
  if (!active) return null;
  if (!host) return children;
  return host.element && createPortal(children, host.element);
}

export function SelectionHeader({count, detail, onCancel, onActions, pending = false}: {
  count: number;
  detail?: string;
  onCancel: () => void;
  onActions: () => void;
  pending?: boolean;
}) {
  const {t} = useI18n();
  return <div className="app-selection-header" data-header-replace="selection" data-selection-detail={detail !== undefined || undefined}>
    <TextButton disabled={pending} aria-label={t("shared.sel.cancelAria")} onClick={onCancel}>{t("common.cancel")}</TextButton>
    <strong aria-live="polite" aria-atomic="true">
      {count} {t(count === 1 ? "shared.sel.one" : "shared.sel.many")}
      {detail && <span className="app-selection-detail"> {detail}</span>}
    </strong>
    <Button variant="primary" aria-haspopup="dialog" disabled={!count || pending} onClick={onActions}>{t("common.actions")}</Button>
  </div>;
}
