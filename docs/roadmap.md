# Cents roadmap

[Español](#español)

[Version 0.1.0](../CHANGELOG.md) supports one owner, one EUR ledger and two
interface languages. The following ideas have no release dates.

## Next steps

- **Mobile setup.** Test the first sign-in on iPhone and Android over private
  HTTPS, including passkeys and the return from a bank’s approval screen.
- **Bank review.** Make it easier to resume setup and understand missing
  accounts. Check renewal with supported institutions. Keep CSV available.
- **Local categorization.** Build on user rules and confirmed corrections.
  Show why a category was suggested and let the owner undo it. No LLM required.

## Later

Explore currency conversion for display while preserving original amounts,
advanced privacy with owner-controlled unlocking, and French and German.
Keep the [MCP integration](../integrations/mcp/README.md) optional and read-only.

## Español

[La versión 0.1.0](../CHANGELOG.md) admite un propietario, un libro en euros
y dos idiomas. Estas propuestas aún no tienen fecha.

- **Móvil.** Probar el primer acceso por HTTPS privado en iPhone y Android,
  incluidas las passkeys y la vuelta a Cents tras autorizar el banco.
- **Banca.** Facilitar la reanudación del alta, explicar por qué falta una
  cuenta y validar la renovación con entidades compatibles. Mantener el CSV.
- **Clasificación local.** Usar reglas y correcciones confirmadas para sugerir
  categorías sin depender de un LLM. Explicar cada sugerencia y permitir deshacerla.

Más adelante estudiaremos mostrar importes en otras divisas conservando el
original, el desbloqueo a cargo del propietario y las traducciones al francés y
al alemán. [MCP](../integrations/mcp/README.es.md) seguirá siendo opcional y de solo lectura.
