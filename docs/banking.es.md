# Importar movimientos

La conexión bancaria es opcional. Puedes llevar **cuentas en euros de cualquier
país** a mano o con perfiles CSV. Cents usa un solo libro en EUR y no convierte
otras divisas.

## Empezar con un CSV

Crea una cuenta y elige el perfil **CSV genérico**. Importa el
[primer archivo](../examples/csv/01-enero.csv), revisa las cuatro filas y
confirma. En el [segundo archivo](../examples/csv/02-solapamiento-febrero.csv)
se repite la compra del supermercado de 53,20 €. Omite el duplicado. Los seis
movimientos únicos suman 962,56 €. Si creaste las categorías en inglés,
usa los [ejemplos en inglés](banking.md#csv-first).

Si el archivo trae categorías, Cents compara el tipo de movimiento, la
categoría superior y el nombre. Ignora mayúsculas y espacios de más, pero
respeta las tildes. Si hay dos «Comida» activas, la fila queda en Revisión.
Elige una por su identificador y número de movimientos u omite la fila.
Las reglas y la confirmación en lote dejan esa elección pendiente.

### Vista previa de extractos europeos en la versión de desarrollo

Elige **Detectar formato europeo**, una cuenta en euros y un CSV en UTF-8
separado por punto y coma. Pulsa **Ver vista previa**. Tu servidor de Cents
comprueba el archivo entero y muestra hasta tres filas sin guardar el lote.
Las cabeceras determinan el formato, con independencia del idioma de la pantalla.

| Ejemplos ficticios | Fecha y concepto | Importe con signo | Alternativa de dos columnas |
|---|---|---|---|
| Español [diciembre](../examples/csv/eu/es-v1-01.csv) · [enero](../examples/csv/eu/es-v1-02.csv) | `Fecha` DD/MM/AAAA · `Concepto` | `Importe` | `Cargo` · `Abono` |
| Francés [diciembre](../examples/csv/eu/fr-v1-01.csv) · [enero](../examples/csv/eu/fr-v1-02.csv) | `Date` DD/MM/AAAA · `Libellé` | `Montant` | `Débit` · `Crédit` |
| Alemán [diciembre](../examples/csv/eu/de-v1-01.csv) · [enero](../examples/csv/eu/de-v1-02.csv) | `Buchungstag` DD.MM.AAAA · `Verwendungszweck` | `Betrag` | `Soll` · `Haben` |

Usa una sola pareja de archivos por cuenta vacía. Comprueba que el día va
antes del mes, que los signos son correctos y que todo el archivo está en
euros. Escribe `1230,00` para mil doscientos treinta euros o `1,23` para un
euro y veintitrés céntimos. Un separador seguido de tres cifras, como en
`1.230`, admite dos lecturas. Si hay cargo y abono, pon un importe positivo
en una columna y deja la otra vacía o a cero. Comprueba que el importe
**ya incluye las comisiones**. Cents avisa si hay una columna de comisiones
y evita descontarlas otra vez.

Confirma el archivo y pulsa **Enviar a revisión**. Se crea un lote pendiente.
Si se interrumpe la conexión, comprueba los lotes de Revisión antes de repetir
la subida. El servidor puede haber guardado el archivo aunque no veas el aviso.
Revisa los movimientos antes de incorporarlos al libro. Diciembre suma
1.188,98 €. En el segundo archivo, omite la devolución repetida de 7,62 €
del 31 de diciembre. En enero se restan 41,80 €, incluidos 0,80 € de comisión,
y 12,45 €. **Los cinco movimientos únicos dejan un saldo de 1.134,73 €.**
Si vuelves a subir enero, todas las filas deberían aparecer como posibles
duplicados. Los ejemplos no acreditan compatibilidad con un banco concreto.

**Ajustar cabecera y columnas** permite saltar las líneas de presentación y
elegir separador, fecha de operación, concepto, divisa y signo. La fecha
valor sirve de referencia. El libro usa la fecha de operación. Los cambios
se aplican solo a este archivo. Con un perfil guardado también puedes pulsar
**Ver vista previa** antes de subirlo. Si ya conoces su formato, **Subir CSV**
conserva el envío directo a Revisión.

Los números indican la línea del archivo donde empieza cada registro.
Corrige todas las filas bloqueadas antes de confirmar. Los totales incluyen
incluso las filas que no caben en la muestra y los posibles duplicados que
se revisarán después. El neto del archivo es la suma de abonos menos cargos.

Con el periodo completo y sin solapes ni pendientes, puedes comprobar los
saldos del extracto. Por ejemplo, 25 € iniciales, 30 € en cargos y 5 € en
abonos dan un saldo final de 0 €. La comprobación se hace en tu navegador.
Los dos saldos que escribas aquí no se guardan ni modifican la cuenta.

### Adaptar el perfil a tu extracto

En **Ajustes → Importación → Perfiles CSV**, copia los nombres de las columnas
tal como aparecen en tu extracto. Estos dos ejemplos usan punto y coma (`;`)
como separador y una sola columna de importe, con los gastos en negativo.
Deja vacías las columnas de categoría y subcategoría si el archivo no las incluye.

| Ejemplo | Fecha | Formato de fecha | Descripción | Importe con signo |
| --- | --- | --- | --- | --- |
| Francés | `Date` | `%d/%m/%Y` | `Libellé` | `Montant` |
| Alemán | `Buchungstag` | `%d.%m.%Y` | `Verwendungszweck` | `Betrag` |

Comprueba la vista previa antes de confirmar. `05/03/2026;Boulangerie;-3,25`
es un gasto de 3,25 € del 5 de marzo. `07.03.2026;Überweisung;1.234,56`
es un ingreso de 1.234,56 € del 7 de marzo.

## Sugerencias de categoría

En la versión de desarrollo, una compra pendiente de banco o CSV puede
mostrar la categoría propuesta, la regla que coincide y las cuentas a las
que se aplica. Por ejemplo, si guardas una regla para «Farmacia Sol» en tu
cuenta diaria, una compra que cumpla esa regla podrá sugerir **Salud**.

- **Aceptar categoría** cambia solo la categoría de esa fila. La operación
  sigue pendiente. Confirmar la importación es un paso separado.
- **Cambiar categoría** abre el selector para elegir otra opción.
- **Descartar sugerencia** la oculta durante la revisión actual sin modificar
  el libro. Puede volver a aparecer al recargar.
- **Deshacer** restaura la categoría previa. Tras recargar, abre el historial
  de reglas en Ajustes y pulsa **Deshacer aplicación**. Si la fila se modificó
  después, comprueba el resultado parcial antes de continuar.

Cents comprueba la regla de nuevo al aceptarla. Si cambió la propuesta,
actualiza Revisión y revisa la operación. Las sugerencias se omiten cuando
hay avisos, categorías contradictorias o ingresos que podrían ser reembolsos.
La confirmación en lote no acepta estas propuestas. Para repetir una elección,
abre los detalles de la fila. Si aparece **Crear regla con este concepto**,
comprueba la cuenta, el tipo de operación y el texto antes de guardar. Deja
seleccionada la cuenta para limitar la regla a ella.

Si ya coincide una regla exacta, puedes abrirla y revisar a qué cuentas
afecta. El editor muestra las condiciones guardadas. Para cambiar la regla,
elige la categoría en el editor y guarda los cambios. Elegir otra categoría
en la fila solo corrige esa operación. En las filas de banco donde esté
disponible, **Crear o actualizar una regla para todas las cuentas** se aplica
al mismo concepto y tipo de movimiento. Si una regla ya tiene filtros,
los conserva. En el editor, comprueba **Aplicar en** antes de guardar.
Puedes usar **Probar** para ver qué movimientos coinciden.

## Conectar con Enable Banking

### Antes de empezar

En **Cuentas → Conectar banco**, comprueba el **País del banco**. Cents sugiere
la región del navegador si está habilitada. Si no está disponible, utiliza
España cuando esté autorizada o el primer código disponible. Puedes cambiar el
país antes de elegir banco. Si la lista es larga, escribe parte del nombre
en **Buscar banco**. La búsqueda admite nombres sin tildes.

- Si tu entidad aparece en varios países, elige el directorio donde tengas
  vinculada la cuenta. Por ejemplo, elige Francia para una cuenta vinculada
  en el directorio francés aunque uses Cents en español.
- Si falta un país, comprueba los permisos de tu aplicación en el panel
  de Enable Banking. Debe estar activa, con acceso a información de cuentas
  (`AIS`) y al país que buscas. Vuelve a abrir la página tras cambiar permisos.
- Si falta un banco, revisa la [cobertura del proveedor](https://enablebanking.com/knowledge-base).
  Cents solo ofrece conexiones personales. Puedes importar un CSV en euros
  mientras tu entidad no esté disponible.

Tanto al conectar como al renovar, Cents consulta el
[plazo de autorización del banco](https://enablebanking.com/docs/api/reference)
y solicita el máximo que admite en ese momento. El banco confirma la fecha
efectiva. Las autorizaciones vigentes mantienen su fecha hasta que las renueves.
La renovación conserva el banco y el país originales. Solo se vinculan las
cuentas identificadas en EUR. Si ninguna está en euros, no se crea la conexión.

### Al volver a Cuentas en la versión de desarrollo

- **Elegir destino.** Si tienes alguna cuenta manual activa y libre, elige
  dónde vincular cada cuenta en euros o crea una nueva. El saldo inicial se
  conserva. No se descargan movimientos hasta que confirmas. Si no hay
  candidatas, Cents crea las cuentas automáticamente. Si el banco devuelve
  cuentas indistinguibles, solo podrás crear cuentas nuevas para ellas.
  Las renovaciones mantienen los vínculos anteriores.
- **Cancelar.** Puedes retomar la elección en Cuentas durante diez minutos.
  Al cancelar o caducar, Cents descarta la selección e intenta revocar el
  permiso. Si la aplicación se reinicia mientras eliges o el banco no
  confirma la revocación, comprueba los permisos en tu banco antes de repetir.
  Los vínculos ya guardados no se reasignan al actualizar la aplicación.
- **Alta interrumpida.** Abre de nuevo el asistente de Enable Banking. Puedes
  descargar el mismo certificado público y continuar el registro. Escribe la
  contraseña cuando te la pida. Si el último paso perdió la respuesta, comprueba
  primero si ya aparece la conexión.
- **Falta una cuenta.** El recuento incluye solo las cuentas enviadas por el
  banco. Cents distingue las de otras divisas de aquellas que llegaron con
  datos insuficientes. Si el banco omitió una cuenta, comprueba cuáles
  autorizaste. También puedes importar un extracto en euros.
- **Sincronización en cola.** El permiso se ha guardado. Comprueba el estado
  en Cuentas antes de buscar los movimientos en Revisión. Si la sincronización
  no pudo empezar, elige **Reintentar sincronización**. Si tienes varias
  conexiones, elige primero el banco correspondiente.
- **La renovación ha cambiado.** Comprueba la conexión actual y su vigencia.
  Una respuesta tardía, repetida o incompleta debe conservar los vínculos
  anteriores. Si aún necesitas renovar, hazlo desde la conexión existente.

En el detalle de una cuenta, **Último intento de sincronización** se refiere
a toda la conexión. **Última consulta de movimientos** corresponde a esa
cuenta y puede avanzar sin que haya actividad. **Último apunte recibido**
es la fecha de operación más reciente que comunicó el banco, incluso si
sigue pendiente. Una descarga completa puede llegar sin saldo. Cents indica
si el importe es anterior y compara solo los cierres que puede comprobar.

Si el próximo vencimiento cae en los siguientes siete días y faltan datos
de esa cuenta, el resumen incluye un enlace a su ficha. Abrirla no inicia
otra descarga. Encontrarás las demás cuentas que revisar en **Más información**.

### Registrar la aplicación

El asistente utiliza una aplicación de Enable Banking registrada por ti para
tus propias cuentas en euros. El proveedor permite el
[uso individual no comercial en modo restringido](https://enablebanking.com/docs/api/linked-accounts/)
sin firmar el contrato para ofrecer acceso al público. Necesitas una cuenta en
su panel, aceptar sus [condiciones](https://enablebanking.com/terms/) y
autorizar a tu banco. Comprueba antes las condiciones vigentes y la cobertura
de tu entidad.

- Abre tu instalación de Cents como propietario en su [dirección HTTPS](operations.md#https-and-phones). El proxy debe conservar el dominio y establecer `X-Forwarded-Proto` en `https`. Configura `APP_ORIGIN` con el origen exacto, sin rutas. Mantén activas las cookies seguras.
- Cada instalación utiliza sus propias claves. La demo pública no admite esta función. Si ya hay variables `ENABLE_BANKING_*` o una clave externa montada, prevalece la [configuración manual](banking.md#manual-configuration).

## Desde el móvil o el ordenador

1. En **Cuentas → Configurar Enable Banking**, pulsa **Crear certificado**. El servidor genera la clave privada y entrega únicamente el certificado público. Si cierras el asistente puedes volver y descargar el mismo certificado.
2. Descarga el archivo .crt y copia la dirección de retorno. Abre el [panel del proveedor](https://enablebanking.com/cp/applications). Registra una aplicación de Production para información de cuentas (AIS), adjunta el certificado y pega la dirección completa, incluida la barra final. Revisa las condiciones y los campos que solicite el proveedor.
3. En el panel elige **Activate by linking accounts** y vincula cada cuenta que quieras utilizar. Copia el identificador de aplicación. Si el banco autoriza la conexión y la lista queda vacía, revisa [qué cuentas has vinculado](https://enablebanking.com/docs/faq/).
4. Vuelve a Cents, pulsa **Ya la he registrado** e introduce el identificador y tu contraseña de Cents. Cents verifica la contraseña localmente y firma la consulta al proveedor. Nunca introduzcas aquí las credenciales de tu banco ni el token del panel.
5. Tras la comprobación elige el país y el banco y autoriza el acceso desde su entorno. Comprueba los movimientos antes de conciliar, especialmente si también importaste un CSV.

## Custodia de las claves

El directorio privado `/app/state/banking` contiene la clave privada, el certificado y la referencia a la aplicación. Se conserva al reiniciar. Las copias ZIP de la interfaz no lo incluyen. Una copia completa del volumen sí lo incluye y debes protegerla igual que la clave. Al restaurar conserva el propietario 10001, permisos 700 en el directorio y 600 en la clave.

La aplicación personal queda vinculada al propietario que la activó. Si habilitas a otro usuario, Cents suspende el acceso bancario personal y las nuevas sincronizaciones hasta que el propietario vuelva a ser el único usuario activo.

Si cambias de dominio o de puerto HTTPS, actualiza `APP_ORIGIN` y la configuración del proxy. En **Cuentas → Configurar Enable Banking**, copia la nueva dirección de retorno y actualízala en la aplicación que ya tienes en Enable Banking. Pulsa **Ya he actualizado la dirección**, introduce el mismo ID y confirma tu contraseña de Cents. La sincronización se reanudará tras la validación. El certificado y la clave se conservan.

Si perdiste la clave o sospechas que se ha filtrado, revoca el acceso en el proveedor y el banco antes de registrar una aplicación nueva. Borrar archivos locales no revoca el consentimiento.
