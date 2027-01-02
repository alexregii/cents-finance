import {useEffect, useRef, useState} from "react";
import {SegmentedControl, SegmentedItem} from "../../ui/controls/SegmentedControl";
import {loadCatalog, useI18n} from "./catalog";
import type {AppLocale} from "./locale";

const languages = ["es", "en", "fr", "de"] as const;

export function LanguageSelector({className, describedBy, onChange}: {
  className?: string;
  describedBy?: string;
  onChange?: (persisted: boolean) => void;
}) {
  const {locale, t, setLocale} = useI18n();
  const request = useRef(0);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => () => { request.current++; }, []);

  const select = async (next: AppLocale) => {
    const current = ++request.current;
    setFailed(false);
    if (next === "fr" || next === "de") {
      setLoading(true);
      try {
        await loadCatalog(next);
      } catch {
        if (current === request.current) {
          setFailed(true);
          setLoading(false);
        }
        return;
      }
    }
    if (current !== request.current) return;
    setLoading(false);
    const persisted = setLocale(next);
    onChange?.(persisted);
  };

  return <>
    <SegmentedControl className={className} aria-label={t("language.label")} aria-describedby={describedBy} aria-busy={loading || undefined}>
      {languages.map((code) => {
        const name = t(`language.${code}Name`);
        return <SegmentedItem key={code} selected={locale === code} lang={code}
          aria-label={name} title={name} onClick={() => void select(code)}>
          {code.toUpperCase()}
        </SegmentedItem>;
      })}
    </SegmentedControl>
    {failed && <span role="alert">{t("language.loadFailed")}</span>}
  </>;
}
