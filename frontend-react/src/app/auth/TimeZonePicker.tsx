import {useLayoutEffect, useRef, useState} from "react";
import {supportedTimeZone} from "../../format";
import {Check, MapPin} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import {useI18n} from "../../shared/i18n/catalog";

const names: Record<string, string> = {
  "Atlantic/Canary": "Canarias", "Europe/London": "Londres", "Europe/Paris": "París",
  "Europe/Lisbon": "Lisboa", "Europe/Berlin": "Berlín", "Europe/Rome": "Roma",
  "America/Mexico_City": "Ciudad de México", "America/New_York": "Nueva York",
  "America/Bogota": "Bogotá", "America/Los_Angeles": "Los Ángeles", "Asia/Tokyo": "Tokio",
};

const aliases: Record<string, string> = {
  "Europe/Madrid": "España Spain Barcelona Sevilla Valencia Bilbao Zaragoza Málaga",
  "Atlantic/Canary": "España Spain Canarias Tenerife Las Palmas Canary Islands",
  "America/Mexico_City": "CDMX Guadalajara", "America/Bogota": "Colombia Medellín",
  "America/Buenos_Aires": "Argentina", "America/Lima": "Perú", "America/Santiago": "Chile",
  "Europe/London": "UK United Kingdom Reino Unido", "America/New_York": "NYC Eastern",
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
  const city = (id: string) => (locale === "es" && names[id]) || id.split("/").pop()!.replace(/_/g, " ");
  const offset = (id: string) => new Intl.DateTimeFormat("en", {timeZone: id, timeZoneName: "shortOffset"})
    .formatToParts(new Date()).find(part => part.type === "timeZoneName")?.value.replace("GMT", "UTC");
  const term = normalize(query);
  const matches = term ? zones.filter(id => normalize([city(id), id, names[id] ?? "", aliases[id] ?? ""].join(" ")).includes(term))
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
