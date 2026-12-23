// Fixed messages shared by the importer and the HTTP allowlist. Never include provider values.
pub const DATE: &str = "El banco reutilizó una referencia con otra fecha. Compara los movimientos con el extracto antes de aceptarlos.";
pub const AMOUNT: &str = "El banco reutilizó una referencia con otro importe o signo. Compara los movimientos con el extracto antes de aceptarlos.";
pub const CURRENCY: &str = "El banco reutilizó una referencia con otra moneda. Compara los movimientos con el extracto antes de aceptarlos.";
pub const DESCRIPTION: &str = "El banco reutilizó una referencia con otro concepto. Compara los movimientos con el extracto antes de aceptarlos.";
