# Cents MCP · Consultas de solo lectura

[English](README.md)

El cliente MCP inicia un proceso local por stdio. Puedes darle un resumen guardado o
permitirle consultar Cents en directo. Las tres herramientas se limitan a importes
mensuales. No permiten consultar movimientos, nombres, notas ni credenciales bancarias.
Un proveedor de IA puede recibir y conservar los totales que le envíes. Usa un cliente
de confianza y revisa también sus permisos de acceso al disco.

## Probar el conector

Desde esta carpeta en Linux o macOS, con Python 3.12, ejecuta

```sh
python3 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: -r requirements.txt
.venv/bin/python -m unittest -v
```

En un cliente compatible con servidores MCP locales por stdio, sustituye
las tres rutas por rutas absolutas del equipo donde se ejecuta el cliente.
Usa el Python del entorno virtual. Cada cliente organiza la configuración
de forma distinta.

```json
{
  "mcpServers": {
    "cents": {
      "command": "/ruta/a/mcp/.venv/bin/python",
      "args": ["/ruta/a/mcp/cents_mcp.py", "/ruta/a/mcp/example.json"]
    }
  }
}
```

Prueba a preguntar «¿Cuánto cambió mi gasto neto de enero a febrero de 2026?».
Con el ejemplo debe indicar que bajó 19,16 €. Diciembre está incompleto y
queda fuera de las comparaciones de meses completos.

| Herramienta | Qué recibe el cliente |
| --- | --- |
| `list_months()` | Fechas disponibles, criterio del informe y meses incompletos |
| `monthly_summary(month)` | Totales de un mes en céntimos de euro y fechas cubiertas |
| `compare_months(earlier, later)` | Diferencia entre dos meses completos, del anterior al posterior |

Escribe los meses como AAAA-MM. El criterio analítico excluye las categorías
que hayas decidido omitir de tus informes. Un mes ausente indica que faltan
datos. Los importes provienen de las estadísticas de Cents en euros, con el
mismo tratamiento de devoluciones y traspasos.

## Conectar tu instalación

Entra con la cuenta propietaria en **Ajustes → Asistentes de IA · MCP**.
La demo no admite esta función.

### Compartir una descarga

Pulsa **Descargar resumen mensual**. Guarda `cents-summary.json` en una carpeta privada
fuera de Git. Revisa los últimos doce meses, elimina de `monthly_series` los que no
quieras compartir y sustituye la ruta de `example.json` por la de tu archivo.
El conector vuelve a leerlo en cada consulta. Si lo retiras o cambias el resumen,
se interrumpe el acceso. Reinicia el conector para usar una selección nueva.

### Consultar en directo

1. Pulsa **Gestionar acceso en directo** y escribe un nombre distinto para cada cliente.
2. Elige uno, tres, seis o doce meses, incluido el actual. El intervalo avanza cada mes.
   El permiso dura uno, siete o treinta días. Confirma con tu contraseña de Cents.
3. Copia la clave cuando aparezca. En Bash, ejecuta el siguiente bloque en el equipo
   del cliente y pégala cuando la solicite. El archivo se crea con permisos 600.
   Usa otro nombre para cada cliente. No pegues la clave en el chat ni en el JSON.

```bash
mkdir -p "$HOME/.config/cents"
(umask 077; set -C; read -rs -p "Cents token: " key && printf '%s\n' "$key" > "$HOME/.config/cents/assistant.token")
```

Ajusta las rutas absolutas y el origen de Cents. Usa HTTPS en otro servidor.
Solo se admite HTTP en el equipo local. El conector consulta una única ruta
de lectura y rechaza las redirecciones.

```json
{
  "mcpServers": {
    "cents": {
      "command": "/home/user/cents-mcp/.venv/bin/python",
      "args": ["/home/user/cents-mcp/cents_mcp.py", "--live", "http://127.0.0.1:8080", "/home/user/.config/cents/assistant.token"]
    }
  }
}
```

Pulsa **Revocar** para bloquear la siguiente consulta. También se pierde el acceso
al cambiar la contraseña del propietario o reiniciar el servidor. Los permisos
residen en un único proceso y no se recuperan al restaurar copias. Borra el archivo
de la clave al desconectar el cliente. La revocación no borra respuestas anteriores.

Para exportar desde el panel, gestionar permisos o consultar Cents en directo,
el propietario debe ser el único usuario activo. Si activas a otro usuario, el
acceso se suspende. Los permisos vigentes pueden volver a funcionar cuando
solo quede activo el propietario original. Revócalos antes de compartir la
instalación si quieres impedir que se reanuden.

### Instalaciones anteriores

Para preparar una selección sin el panel, guarda en privado la respuesta de
`/api/statistics/`. Puede contener información sensible. Extrae los totales sin
sobrescribir archivos y retira el informe completo cuando termines.

```sh
.venv/bin/python cents_mcp.py /privado/resumen.json --prepare /privado/informe.json
```
