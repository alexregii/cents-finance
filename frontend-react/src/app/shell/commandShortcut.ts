import {t} from "../../shared/i18n/catalog";

export function commandShortcut() {
  const apple = typeof navigator !== "undefined" && /^(Mac|iPhone|iPad|iPod)/.test(navigator.platform);
  return apple ? "⌘K" : t("nav.commandShortcut");
}
