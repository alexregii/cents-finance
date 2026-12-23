import {SegmentedControl, SegmentedItem} from "../../ui/controls/SegmentedControl";
import {useI18n} from "./catalog";

export function LanguageSelector({className, onChange}: {
  className?: string;
  onChange?: (persisted: boolean) => void;
}) {
  const {locale, t, setLocale} = useI18n();
  const select = (next: "es" | "en") => {
    const persisted = setLocale(next);
    onChange?.(persisted);
  };
  return (
    <SegmentedControl className={className} aria-label={t("language.label")}>
      <SegmentedItem selected={locale === "es"} lang="es" onClick={() => select("es")}>
        {t("language.esName")}
      </SegmentedItem>
      <SegmentedItem selected={locale === "en"} lang="en" onClick={() => select("en")}>
        {t("language.enName")}
      </SegmentedItem>
    </SegmentedControl>
  );
}
