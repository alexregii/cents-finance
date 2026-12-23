import type {usePwaUpdate} from "../hooks/usePwaUpdate";
import {t} from "../../shared/i18n/catalog";

export type PwaUpdate = ReturnType<typeof usePwaUpdate>;

export function updateButtonProps({applying, hasDirtyForm, applyUpdate}: PwaUpdate) {
  const title = applying
    ? t("app.pwaApplyingTitle")
    : hasDirtyForm
      ? t("app.pwaDirtyTitle")
      : t("app.pwaReadyTitle");
  const label = applying
    ? t("app.pwaApplyingLabel")
    : hasDirtyForm
      ? t("app.pwaDirtyLabel")
      : t("app.pwaReadyLabel");
  return {
    title,
    "aria-label": label,
    "aria-disabled": applying || undefined,
    "aria-busy": applying || undefined,
    disabled: hasDirtyForm,
    onClick: () => {if (!applying && !hasDirtyForm) applyUpdate();},
  };
}
