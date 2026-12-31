import type {IllustrationKind} from "../../ui/finance/MovementIllustration";

// Decorative, local hints only. These never propose a category or change a decision.
const motifs: readonly [RegExp, IllustrationKind][] = [
  [/\b(devolucion|reembolso|refund)/, "back"],
  [/\b(traspaso|transferencia|transfer|arrow)/, "shift"],
  [/\b(panader|pasteler|bread|bolleri)/, "bread"],
  [/\b(cafe|coffee|cafeter|desayuno)/, "brew"],
  [/\b(bici|bike|ciclis)/, "bike"],
  [/\b(piscinas?|natacion|piscines?|natation|swimming|schwimmen|schwimmbad)\b/, "pool"],
  [/\b(yoga|yogakurs|yogastudio)\b/, "yoga"],
  [/\b(libr|book|papeler|educacion|estudios|formacion)/, "book"],
  [/\b(ceramica|artesan|arte\b|pintura)/, "art"],
  [/\b(farmacia|medic|pill|clinica|hospital|salud|dentist)/, "pill"],
  [/\b(tren|train|metro|taxi|viaje|transport|autobus|abono|gasolina|car\b|bus\b)/, "metro"],
  [/\b(restaur|comida|cenar?\b|bar\b|utensils|almuerz|delivery)/, "dine"],
  [/\b(super|compra|mercad|tienda|shop|cart|fruter|alimenta)/, "shop"],
  [/\b(electric|energia|luz\b|suministro|agua\b|gas\b|power|zap\b)/, "power"],
  [/\b(cine|ocio|musica|teatro|concierto|entrada|ticket|game|film|suscrip)/, "theater"],
  [/\b(nomina|trabajo|salario|sueldo|salary|briefcase|honorarios)/, "job"],
  [/\b(casa|vivienda|hogar|hipoteca|alquiler|home|house|rent\b)/, "house"],
  [/\b(ahorro|hucha|objetivo|meta\b|piggy|saving)/, "goal"],
];

export function movementIllustration(description: string, category?: string, icon?: string): IllustrationKind {
  for (const hint of [description, icon, category]) {
    if (!hint) continue;
    const value = hint.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const found = motifs.find(([pattern]) => pattern.test(value));
    if (found) return found[1];
  }
  return "generic";
}
