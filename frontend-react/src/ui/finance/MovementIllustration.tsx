import type {CSSProperties} from "react";

const symbols = new URL("./illustrations.svg", import.meta.url).href;

const tones = {
  goal: 4, art: 3, dine: 5, bike: 2, shop: 3, metro: 1, back: 6, brew: 3, book: 4,
  shift: 1, pill: 6, theater: 5, house: 3, job: 2, bread: 7, power: 7, generic: 8,
  pool: 1, yoga: 4,
} as const;

export type IllustrationKind = keyof typeof tones;

export function MovementIllustration({kind = "generic"}: {kind?: IllustrationKind}) {
  const style = {"--paint": `var(--entity-${tones[kind]})`} as CSSProperties;
  return <span aria-hidden="true" className="ui-movement-illustration" style={style}>
    <svg viewBox="0 0 40 40" focusable="false" strokeLinecap="round" strokeLinejoin="round" fill="none">
      <use href={`${symbols}#${kind}`} />
    </svg>
  </span>;
}
