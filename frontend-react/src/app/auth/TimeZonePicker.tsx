import {useLayoutEffect, useRef, useState} from "react";
import {supportedTimeZone} from "../../format";
import {Check, MapPin} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import {useI18n} from "../../shared/i18n/catalog";
import type {AppLocale} from "../../shared/i18n/locale";

const names: Record<string, Partial<Record<AppLocale, string>>> = {
  "Atlantic/Canary": {es: "Canarias", fr: "Îles Canaries", de: "Kanarische Inseln"},
  "Europe/London": {es: "Londres", fr: "Londres"},
  "Europe/Paris": {es: "París"},
  "Europe/Lisbon": {es: "Lisboa", fr: "Lisbonne", de: "Lissabon"},
  "Europe/Berlin": {es: "Berlín"},
  "Europe/Rome": {es: "Roma", de: "Rom"},
  "Europe/Brussels": {es: "Bruselas", fr: "Bruxelles", de: "Brüssel"},
  "Europe/Vienna": {es: "Viena", fr: "Vienne", de: "Wien"},
  "Europe/Zurich": {es: "Zúrich", de: "Zürich"},
  "America/Mexico_City": {es: "Ciudad de México", fr: "Mexico", de: "Mexiko-Stadt"},
  "America/New_York": {es: "Nueva York"},
  "America/Bogota": {es: "Bogotá"},
  "America/Los_Angeles": {es: "Los Ángeles"},
  "Asia/Tokyo": {es: "Tokio", de: "Tokio"},
};

const aliases: Record<string, string> = {
  "Europe/Madrid": "España Spain Espagne Spanien Barcelona Sevilla Valencia Bilbao Zaragoza Málaga",
  "Atlantic/Canary": "España Spain Espagne Spanien Canarias Tenerife Las Palmas Canary Islands",
  "America/Mexico_City": "CDMX Guadalajara", "America/Bogota": "Colombia Medellín",
  "America/Buenos_Aires": "Argentina", "America/Lima": "Perú", "America/Santiago": "Chile",
  "Europe/Paris": "France Francia Frankreich Lyon Marseille Toulouse Bordeaux",
  "Europe/Berlin": "Deutschland Germany Alemania Allemagne Hamburg München Munich Köln Frankfurt",
  "Europe/Vienna": "Österreich Austria Autriche",
  "Europe/Zurich": "Schweiz Suisse Switzerland Suiza Genève",
  "Europe/Brussels": "Belgique Belgien Belgium Bélgica",
  "Europe/London": "UK United Kingdom Reino Unido Royaume-Uni Vereinigtes Königreich", "America/New_York": "NYC Eastern",
  "America/Los_Angeles": "San Francisco Pacific",
};

const normalize = (text: string) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[_/]/g, " ").trim();

export function TimeZonePicker({zone, onSelect, open, onOpen}: {
  zone: string; onSelect: (zone: string) => void; open: boolean; onOpen: (open: boolean) => void;
}) {
  const {locale, t} = useI18n();
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [device] = useState(() => supportedTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone));
  const [zones] = useState(() => {
    const list = (Intl as typeof Intl & {supportedValuesOf?: (key: string) => string[]}).supportedValuesOf?.("timeZone");
    return [...new Set([zone, device, "Europe/Madrid", "Atlantic/Canary", "UTC", "America/Mexico_City",
      "America/Bogota", "America/New_York", "Europe/London", ...(list ?? Object.keys(names))])];
  });
  const city = (id: string) => names[id]?.[locale] || id.split("/").pop()!.replace(/_/g, " ");
  const offset = (id: string) => new Intl.DateTimeFormat("en", {timeZone: id, timeZoneName: "shortOffset"})
    .formatToParts(new Date()).find(part => part.type === "timeZoneName")?.value.replace("GMT", "UTC");
  const term = normalize(query);
  const matches = term ? zones.filter(id => normalize([city(id), id, ...Object.values(names[id] ?? {}), aliases[id] ?? ""].join(" ")).includes(term))
    .sort((a,b) => Number(normalize(city(b)).startsWith(term)) - Number(normalize(city(a)).startsWith(term))) : zones;
  const choose = (next: string) => {
    onSelect(next);
    onOpen(false);
    setQuery("");
    requestAnimationFrame(() => trigger.current?.focus({preventScroll: true}));
  };
  useLayoutEffect(() => { if (open) input.current?.focus(); }, [open]);

  if (!open) return <button type="button" ref={trigger} className="setup-location" onClick={() => onOpen(true)}>
    <MapPin aria-hidden="true" />
    <span><small>{t(zone === device ? "setup.detectedZone" : "auth.zone")}</small>
      <strong>{city(zone)}{zone !== "UTC" && <span> · {offset(zone)}</span>}</strong>
    </span>
    <span>{t("setup.changeZone")}</span>
  </button>;

  return <div className="setup-zone-search" onKeyDown={e => {
    if (e.key === "Escape") {e.preventDefault(); choose(zone);}
  }}>
    <div><input ref={input} className="ui-input" type="search" autoComplete="off" autoCapitalize="none"
      aria-label={t("setup.findZone")} placeholder={t("setup.findZone")} value={query} onChange={e => setQuery(e.target.value)}
      onKeyDown={e => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          if (term && matches[0]) choose(matches[0]);
        }
      }} />
      <Button onClick={() => choose(zone)}>{t("common.cancel")}</Button></div>
    {!matches.length && <p role="status">{t("setup.noZone")}</p>}
    {matches.slice(0, 5).map(id => <button key={id} type="button" aria-pressed={id === zone} onClick={() => choose(id)}>
      <span>{city(id)}{id === device && <small>{t("setup.detectedZone")}</small>}</span>
      {id === zone && <Check aria-hidden="true" />}<span>{offset(id)}</span>
    </button>)}
    {term && matches.length > 5 && <small>{t("setup.refineZone")}</small>}
  </div>;
}
