import {useState, type CSSProperties} from "react";
import {
  ArrowDownWideNarrow, BookOpen, BusFront, CalendarDays, Cloud, CreditCard, Dumbbell, HeartPulse,
  Flower2, House, Images, Music, Piano, Play, Waves, Wrench, Wifi, Zap, type LucideIcon,
} from "lucide-react";
import {currency} from "../../format";
import {useI18n} from "../../shared/i18n/catalog";
import type {PlanningCalendarItem} from "../../shared/model/planning";
import {TextButton} from "../../ui/controls/Button";
import {planningDate} from "./planningDates";

// Local decoration only. A symbol never determines which charges count as subscriptions.
const motifs: [RegExp, LucideIcon, string][] = [
  [/\b(piano|klavier)\b/, Piano, "16"],
  [/\b(music\w*|musik|musique|spotify|deezer|audio)\b/, Music, "05"],
  [/\b(fotos?|photos?)\b/, Images, "03"],
  [/\b(cloud|icloud|dropbox|onedrive|nube|stockage|speicher|storage)\b/, Cloud, "09"],
  [/\b(pool|piscina|piscine|schwimmen)\b/, Waves, "06"],
  [/\byoga\b/, Flower2, "12"],
  [/\b(gym|gimnasio|climbing|escalada|fitness|sport)\b/, Dumbbell, "02"],
  [/\b(fibra|fibre|fiber|internet|wifi|movil|mobile|telefon\w*)\b/, Wifi, "06"],
  [/\b(tv|netflix|streaming|video|cine\w*|film\w*|hbo|youtube)\b/, Play, "10"],
  [/\b(book\w*|livre\w*|buch\w*|libro\w*|lectura|kindle)\b/, BookOpen, "08"],
  [/\b(tool\w*|herramientas|software|apps|outils|werkzeug\w*)\b/, Wrench, "14"],
  [/\b(travel|transport\w*|metro|abono|bus|tren|transit|bahn)\b/, BusFront, "01"],
  [/\b(rent|alquiler|miete|loyer|hipoteca)\b/, House, "13"],
  [/\b(health|seguro\w*|salud|sante|gesundheit)\b/, HeartPulse, "15"],
  [/\b(luz|electric\w*|gas|strom|power)\b/, Zap, "07"],
];

export function PaymentIcon({description}: {description: string}) {
  const name = description.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();
  const seed = Array.from(name).reduce((hash, c) => (hash * 31 + c.charCodeAt(0)) >>> 0, 0);
  const motif = motifs.find(([pattern]) => pattern.test(name));
  const Icon = motif?.[1] ?? CreditCard;
  const color = motif?.[2] ?? String(1 + seed % 16).padStart(2, "0");
  const style = {
    "--payment-color": "var(--stats-category-" + color + ")",
  } as CSSProperties;
  return <span aria-hidden="true" className="planning-calendar-icon" style={style}>
    {motif || !name ? <Icon strokeWidth={2.6} /> : Array.from(name).slice(0, 2).join("").toUpperCase()}
  </span>;
}

export function CalendarAgenda({items, today, code, onSelect}: {
  items: PlanningCalendarItem[];
  today: string;
  code: string;
  onSelect: (date: string) => void;
}) {
  const {t} = useI18n();
  const [byAmount, setByAmount] = useState(false);
  const paid = items[0]?.state === "confirmed";
  const [expanded, setExpanded] = useState(false);
  const limit = 9;
  const order = t(byAmount ? "planning.cal.byAmount" : "planning.cal.byDate");
  const sorted = byAmount ? [...items].sort((a, b) => b.amount - a.amount) : items;
  return <div className="planning-calendar-agenda">
    <div>
      <h3>{t(paid ? "planning.cal.paid" : "planning.cal.upcoming")}</h3>
      {items.length > 1 && <TextButton aria-label={order + ". " + t(byAmount ? "planning.cal.sortDate" : "planning.cal.sortAmount")}
        onClick={() => setByAmount(!byAmount)}>
        {byAmount ? <ArrowDownWideNarrow aria-hidden="true" /> : <CalendarDays aria-hidden="true" />}
        {order}
      </TextButton>}
    </div>
    <ul>{(expanded ? sorted : sorted.slice(0, limit)).map(item =>
      <li key={item.id}>
        <button type="button" onClick={() => onSelect(item.date)}>
          <PaymentIcon description={item.description} />
          <span>{item.description}
            <time dateTime={item.date}>{planningDate.row(item.date)}
              {!paid && item.date < today && <> · {t("planning.cal.verify")}</>}
            </time>
          </span>
          <strong className="money">{currency(item.amount, code)}</strong>
        </button>
      </li>)}
    </ul>
    {items.length > limit && <TextButton aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {t(expanded ? "planning.cal.less" : "planning.cal.more")}
    </TextButton>}
  </div>;
}
