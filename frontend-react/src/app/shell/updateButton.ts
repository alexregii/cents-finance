import type {usePwaUpdate} from "../hooks/usePwaUpdate";
import {t} from "../../shared/i18n/catalog";

export type PwaUpdate = ReturnType<typeof usePwaUpdate>;

export function updateButtonProps({applying, hasDirtyForm, hint, applyUpdate}: PwaUpdate) {
  const title = applying
    ? t("app.pwaApplyingTitle")
    : hasDirtyForm
      ? t(hint === "app.pwaDirtyHint" ? "app.pwaDirtyTitle" : hint)
      : t("app.pwaReadyTitle");
  const label = applying
    ? t("app.pwaApplyingLabel")
    : hasDirtyForm && hint !== "tx.saving"
      ? t("app.pwaDirtyLabel")
      : t("common.updateApp");
  return {
    title,
    "aria-label": label,
    "aria-disabled": applying || hasDirtyForm || undefined,
    "aria-busy": applying || undefined,
    disabled: hasDirtyForm,
    onClick: () => {if (!applying && !hasDirtyForm) applyUpdate();},
  };
}
