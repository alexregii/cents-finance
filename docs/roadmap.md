# Cents roadmap

[Español](#español)

[Version 0.1.0](../CHANGELOG.md) shipped with one owner, one EUR ledger and
two interface languages. The work below is in the development branch.
It has no release date.

## In development

- **First use.** Spanish, English, French and German are available from the
  first screen. A new ledger gets starter names in the chosen language.
  Switching languages later leaves saved names and amounts alone.
  Cancelling a passkey prompt returns focus to the sign-in form.
- **Banking and CSV.** Resume setup with the same public certificate and
  distinguish an authorization from a queued sync. Read why accounts were
  skipped when the provider gives enough information. [Preview a European
  statement](banking.md#preview-a-european-statement-in-a-development-build)
  or choose a manual profile. The three example layouts use fictional data.
- **Review.** [Category suggestions](banking.md#category-suggestions) explain
  the matching rule. Accept one, change it or dismiss it. The entry stays
  pending. A saved rule is the explicit way to reuse a correction. The current
  history cannot reliably distinguish personal choices from bulk assignments.
- **Ledger dates.** Entries, transfers, reporting and scheduled work use the
  ledger time zone. Older ledgers without a setting retain Europe/Madrid.
  Bank booking dates remain calendar dates.

## Validation before release

Use the [language and device checklist](language-review.md) for native-speaker
review, installation, accessibility, the keyboard and biometrics on iPhone and
Android over private HTTPS. Measure the first visit with ten volunteers.
Bank consent and renewal need authorized checks with each institution.
Keep the sample layouts generic until someone validates a matching export.

## Open decisions

The [currency proposals](currency-options.md) distinguish display estimates
from a fixed currency for new ledgers. [Remembering personal corrections](#remembering-personal-corrections)
would require new evidence of the owner's intent. Owner-controlled unlocking
also needs a recovery and backup design. [MCP](../integrations/mcp/README.md)
remains optional and read-only.

### Remembering personal corrections

The [review history](../backend-rust/src/server/categories/rules.rs) records
rule applications. A prediction can also be marked as accepted during a
[bulk action](../backend-rust/src/server/review/bank.rs). Neither tells us
the owner wanted to repeat a manual change. Keep using explicit rules.

If people need a lighter alternative, consider a separate opt-in when an
owner individually corrects and confirms a category. Store a local reference
to that entry and its version, account, type and chosen category. Match the
original description locally. Exclude old records, automated and bulk actions,
and entries later edited, reversed or deleted. Prefer saved rules and abstain
on disagreement. An owner must be able to inspect and forget a choice without
changing the entry. Agree on retention, portable exports, restore and rollback
before adding storage. There is no migration or backfill in this branch.

## Español

[La versión 0.1.0](../CHANGELOG.md) se publicó con un propietario, un libro
en euros y dos idiomas. Las novedades de la rama de desarrollo aún no tienen
fecha de publicación.

### En desarrollo

- **Primer uso.** Puedes elegir español, inglés, francés o alemán desde el
  inicio. El idioma elegido da nombre a las categorías y al perfil CSV de
  un libro nuevo. Si lo cambias después, se conservan los nombres e importes
  guardados. Al cancelar una passkey, el foco vuelve al formulario.
- **Banca y CSV.** Reanuda el alta con el mismo certificado público. Al volver,
  Cents distingue el permiso de la sincronización en cola y explica qué
  cuentas se han omitido cuando el banco da información suficiente. Puedes
  [previsualizar un extracto europeo](banking.es.md#vista-previa-de-extractos-europeos-en-la-versión-de-desarrollo)
  o usar el perfil manual. Los tres formatos de ejemplo usan datos ficticios.
- **Revisión.** Cada [sugerencia de categoría](banking.es.md#sugerencias-de-categoría)
  explica qué regla se cumple. Puedes aceptarla, cambiarla o descartarla.
  La operación sigue pendiente. Para reutilizar una corrección, guarda una
  regla. El historial actual no permite distinguir de forma fiable una
  elección personal de una asignación por lote.
- **Fechas.** Los movimientos, traspasos, informes y tareas programadas usan
  la zona del libro. Los libros antiguos sin preferencia conservan la hora
  de Madrid. Las fechas bancarias mantienen el día indicado por la entidad.

### Validaciones antes de publicar

La [guía de idiomas y dispositivos](language-review.md) cubre la revisión por
hablantes nativos, la instalación, la accesibilidad, el teclado y la biometría
en iPhone y Android con HTTPS privado. Falta medir el primer uso con diez
personas. Las autorizaciones y renovaciones con cada entidad requieren una
prueba consentida. Los formatos CSV seguirán siendo genéricos hasta verificar
las exportaciones correspondientes.

### Decisiones abiertas

El [inventario de divisas](currency-options.md) distingue entre mostrar una
estimación y fijar otra moneda en libros nuevos. El desbloqueo a cargo del
propietario requiere diseñar la recuperación y las copias. [MCP](../integrations/mcp/README.es.md)
seguirá siendo opcional y de solo lectura.

### Recordar correcciones personales

El historial registra las aplicaciones de reglas. Una predicción puede figurar
como aceptada en una operación por lote. Ninguno de estos datos acredita que
el propietario quiera repetir una elección personal. Por ahora se usan las
reglas explícitas.

Una opción futura es preguntar si se debe recordar una corrección individual
al confirmarla. Con permiso, se guardaría una referencia local al movimiento,
su versión, cuenta, tipo y categoría elegida. El concepto se compararía en el
dispositivo que aloja el libro. Se excluirían los datos anteriores, las
acciones automáticas o por lote y los movimientos que cambien, se reviertan
o se borren. Las reglas tendrían prioridad. Ante discrepancias se omitiría la
sugerencia. El propietario podría consultar y olvidar cada decisión sin
modificar el movimiento. Antes de guardar nada habrá que acordar la retención,
la exportación, la restauración y la reversión. Esta rama conserva el esquema
y los datos históricos.
