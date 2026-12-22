<p align="center">
  <img src="desktop/build/nexon-logo.svg" width="320" alt="Nexon" />
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-23262d?style=flat-square" />
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A520-23262d?style=flat-square" />
  <img alt="Electron" src="https://img.shields.io/badge/electron-39.8.10-23262d?style=flat-square" />
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-5.7-23262d?style=flat-square" />
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-23262d?style=flat-square" />
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.fr.md">Français</a> · <b>Español</b>
</p>

# Nexon

**Ejecución autónoma, dirigida por ti.**

Nexon es un agente personal y un entorno de trabajo de escritorio creado para colaborar a tu lado. Entiende tu intención, planifica y lleva las tareas hasta el final en tu espacio de trabajo real, manteniendo cada paso, cambio y límite bajo tu control.

Lo que conserva es un prompt descriptivo corto y un contexto que el modelo gestiona por sí mismo; lo que añade es un puesto de trabajo para la persona al teclado: conversaciones agrupadas por proyecto, proveedores y modelos elegidos en el compositor, modos de permiso que se detienen antes de ejecutar y un registro de lo que cambió cada turno.

## La idea

Los harness habituales incorporan reglas de estrategia, decenas de herramientas, tiempos de espera fijos y compactación automática. Para un modelo de frontera todo eso se convierte en una jaula. La regla de Nexon:

> Confía en el criterio del modelo. Convierte intención en trabajo real. Conserva la última palabra.

| Decisión | Nexon |
|---|---|
| Cómo abordar la tarea | un prompt puramente descriptivo, **sin reglas** |
| Qué herramientas usar | las herramientas que pide la tarea: integradas como `bash`, `read`, `write`, `edit`, `grep`, `find`, `fetch`, `websearch`, `browser`, `code` y `plugin`, además de skills, subagentes y servidores MCP cargados bajo demanda |
| Cuánto dura un comando | el modelo fija `timeout_s` en cada llamada |
| Qué queda en el contexto | el modelo edita `transcript.json` él mismo; el harness adopta el cambio |
| Cuando el contexto es demasiado largo | el error del proveedor y después una compactación determinista con reintento |

El núcleo es un runtime completo y maduro, no una capa fina: ofrece las herramientas, la gestión de contexto, los límites de permisos y los puntos de extensión que exige el trabajo real. Lo que Nexon añade se elige pieza a pieza, y cada pieza es algo que el modelo no podría hacer por sí solo: ser detenido, saber por qué se rechazó una petición, leer el `AGENTS.md` de un proyecto, entregar una subtarea a un contexto nuevo o empaquetar un flujo de trabajo como plugin.

## Qué obtienes

- **Núcleo** — un bucle ReAct, transcript gestionado por el modelo, bash real en su propio grupo de procesos, un guardián contra bucles de solo lectura y compactación al desbordar el contexto.
- **App de escritorio** — una ventana de Electron alrededor del servicio local: página React + beUI, barra de título propia, barra lateral de conversaciones, paneles del compositor, terminal, navegador y paneles a la derecha.
- **Proveedores** — Anthropic Messages, Chat Completions y Responses en una misma lista de perfiles; claves en un archivo con acceso restringido; prueba por modelo; descubrimiento de modelos.
- **Modos de permiso** — Plan, Confirm changes, Autonomous y Full access, con aprobaciones como tarjetas en la conversación y una puerta de confianza de carpeta para ejecuciones puntuales y programadas.
- **Subagentes y Agent Teams** — delegaciones puntuales con contexto propio y colaboración persistente Lead/Worker con worktree compartido.
- **Extensiones** — skills, hooks, comandos, servidores MCP y plugins instalables como una unidad; consulta [docs/plugins.md](docs/plugins.md).
- **Memoria, programaciones, SSH y navegador integrado** — memoria entre sesiones, ejecuciones programadas, conexiones remotas y un panel de navegador con sesión persistente manejado por la herramienta `browser`.

## Inicio rápido

```bash
npm run setup          # instala las dependencias de la raíz y del renderer
npm run build          # compila TS -> dist/ y construye la página -> desktop/renderer/dist
npm run desktop        # ventana de Electron alrededor de nexon web
npm run desktop:smoke  # comprobación sin interfaz: carga la página e imprime una línea JSON
```

La app pide el servicio local a `nexon web --background`: reutiliza un demonio sano o inicia uno, y al salir solo detiene el demonio que inició. Las sesiones viven en `~/.nexon` (`NEXON_HOME`), una carpeta cada una; las mismas carpetas funcionan con `nexon --session DIR --resume`.

`NEXON_HOME` debe estar en un volumen donde se pueda aplicar una ACL de Windows explícita (NTFS o ReFS, no un USB FAT/exFAT ni un recurso de red que ignore `icacls`): `web.json` lleva el token del servicio y Nexon se niega a iniciar el servicio cuando ese archivo no se puede restringir a la cuenta actual.

### CLI

```bash
nexon "create a file hello.txt containing hello" --session ./demo-session   # tarea puntual
nexon web --background                                                     # servicio de la página
nexon stats [--json]        # sesiones, turnos, tokens y coste por proyecto
nexon doctor [--network]    # config, variable de clave, git, disco, endpoint
nexon gc [--older-than N] [--apply]   # dry-run por defecto; --apply elimina
nexon update [--offline]    # informa, nunca instala
nexon                       # TUI interactiva si la terminal lo permite
```

La app de escritorio lee su endpoint y su clave de los perfiles de proveedor bajo `NEXON_HOME`. El CLI puntual y la TUI leen en su lugar un JSON de configuración (ver `--help`); la clave de API **nunca** se guarda en la configuración: se lee de la variable de entorno indicada por `apiKeyEnv`.

```json
{
  "model": "auto/hy4flash-free",
  "apiBase": "https://cpa.geluman.cn/magpie/v1",
  "apiKeyEnv": "HERMES_MAGPIE_API_KEY",
  "workdir": "/tmp",
  "contextWindow": 983040,
  "maxTurns": 0,
  "pricing": { "input": 0, "output": 0 }
}
```

`maxTurns` es un límite opcional del bucle del modelo para un mensaje; `0` (por defecto) significa sin límite: una tarea larga corre hasta terminar, atascarse o alcanzar el presupuesto que fijes (`--max-turns N` lo fija por ejecución).

### Pruebas

```bash
npm test                  # todos los archivos, incluida la integración con modelo real
npm run test:unit         # pruebas unitarias del núcleo, proveedor simulado, sin red
npm run test:server       # ruta HTTP/SSE de la página, modelo con guion
npm run test:integration  # modelo real mediante el endpoint configurado
```

La lista completa de comandos, la cobertura de pruebas y el empaquetado están en [docs/development.md](docs/development.md).

### Empaquetado

```bash
npm run pack:dir     # build desempaquetado en release/win-unpacked
npm run dist:win     # NSIS + zip (sin firma si faltan CSC_LINK/CSC_KEY_PASSWORD)
npm run dist:mac     # dmg + zip
npm run dist:linux   # AppImage + deb
```

La actualización automática usa `electron-updater` y solo comprueba cuando hay un feed `publish` configurado en `electron-builder.yml`. Detalles en [docs/development.md](docs/development.md#release-workflow).

## Documentación

| Documento | Contenido |
|---|---|
| [docs/README.md](docs/README.md) | Índice de la documentación y fuentes únicas |
| [docs/architecture.md](docs/architecture.md) | Núcleo y capas de escritorio, modelo de permisos, comportamiento en ejecución, seguridad, restricciones de empaquetado |
| [docs/development.md](docs/development.md) | Instalación, build, pruebas, empaquetado, comprobación y flujo de publicación |
| [docs/plugins.md](docs/plugins.md) | Manifiesto de plugin y puntos de extensión |
| [design.md](design.md) | Sistema visual: tokens, escala tipográfica, movimiento, componentes, especificaciones de página, lista QA |
| [docs/plans/README.md](docs/plans/README.md) | Índice de estado de los planes de tareas |
| [AGENTS.md](AGENTS.md) | Punto de entrada y reglas estrictas para agentes que trabajan en este repositorio |

## Seguridad

Nexon **no tiene sandbox**: bash se ejecuta con tus permisos. El filtrado de variables de entorno mantiene los tokens fuera de la salida de comandos por defecto, pero eso es higiene, no una frontera. Ejecuta tareas no confiables en un contenedor o VM. Los modos de permiso, la puerta de confianza de carpeta, el manejo de credenciales y la cuarentena de `.nexon/` están en [docs/architecture.md](docs/architecture.md#security).

## Licencia

MIT — ver [LICENSE](LICENSE). Los componentes, iconos y fuentes de terceros se acreditan en [desktop/NOTICE.md](desktop/NOTICE.md).
