# Gastos App — Decisiones de arquitectura

## DEC-001 - SQLite local como persistencia inicial

Date: (histórico, pre-2026)
Status: replaced
Context: App personal local-only, simplicidad de setup sin servidor de DB.
Decision: Usar `bun:sqlite` con archivo `data/gastos.db`.
Alternatives considered: JSON files, localStorage only.
Consequences: Fácil desarrollo local; difícil deploy multi-instancia; migrado a PostgreSQL.

## DEC-002 - Presupuesto normalizado en tablas separadas

Date: (migración 003)
Status: active
Context: Presupuesto almacenado como JSON monolítico dificultaba queries y updates parciales.
Decision: Tablas normalizadas de cabecera, ingresos, categorías y fondos. La cabecera se
denomina `presupuesto_ciclo` desde DEC-010.
Alternatives considered: JSONB single table, document store.
Consequences: PUT por sección; joins en lectura; mejor integridad referencial.

## DEC-003 - Tabla única de gastos con flag es_manual

Date: (diseño original)
Status: active
Context: Gastos de n8n y manuales comparten schema pero distinta semántica de identidad.
Decision: Una tabla `gastos` con `es_manual` y `sync_key` nullable para manuales.
Alternatives considered: Tablas separadas gastos_sync / gastos_manual.
Consequences: Queries unificadas posibles; lógica de merge en App.jsx; dos hooks de fetching.

## DEC-004 - Reglas de mapeo en DB con prioridad

Date: (migración 005)
Status: active
Context: Asignación gasto→categoría presupuestaria necesitaba ser editable sin deploy.
Decision: Tabla `regla_mapeo` con prioridad, condiciones y `_NONE_` para sin mapeo.
Alternatives considered: Hardcode en cliente, ML classification.
Consequences: CRUD vía API; cliente cachea reglas al boot; override manual siempre gana.

## DEC-005 - Sync n8n con revisión manual

Date: (diseño useSyncN8n)
Status: active
Context: Import automático puede traer duplicados o gastos incorrectos.
Decision: Webhook devuelve entries → modal SyncReview → POST solo aprobados.
Alternatives considered: Auto-import silencioso.
Consequences: Mejor control; paso extra para el usuario; `lastSync` en localStorage.

## DEC-006 - Migración a PostgreSQL para producción

Date: 2026 (inferido de `schema.pg.sql`, `migrate-to-pg.js`)
Status: active
Context: Deploy en Railway requiere DB managed y acceso remoto.
Decision: PostgreSQL con `postgres` driver; schema en `schema.pg.sql`; script one-shot desde SQLite.
Alternatives considered: Mantener SQLite en volumen Railway.
Consequences: `DATABASE_URL` obligatorio; SSL en prod; scripts SQLite legacy permanecen.

## DEC-007 - Auth por token compartido en producción

Date: (server/index.js middleware)
Status: superseded by DEC-009
Context: App personal desplegada en internet sin multi-usuario.
Decision: `ACCESS_TOKEN` + cookie HTTP-only; bypass en dev.
Alternatives considered: OAuth, basic auth, VPN-only.
Consequences: Simple; un solo secreto; no hay roles ni permisos granulares. `ACCESS_TOKEN`
se mantiene activo en paralelo durante la transición a DEC-009 — ver esa entrada para el
procedimiento de retiro.

## DEC-008 - Hono sirve frontend en producción

Date: (server/index.js serveStatic)
Status: active
Context: Un solo servicio en Railway simplifica deploy.
Decision: `bun run build` → `dist/` servido por Hono en prod.
Alternatives considered: CDN separado, Vercel frontend + API separada.
Consequences: Un contenedor; CORS relevante solo en dev.

## DEC-009 - Auth por passkey/WebAuthn (reemplaza DEC-007)

Date: 2026-07-21
Status: active
Context: `ACCESS_TOKEN` es un secreto único compartido, sin revocación granular, transmitido
en texto plano en la URL en la primera visita (`?t=TOKEN`) y sin segundo factor. Para una
app single-owner expuesta en internet, passkeys dan login passwordless resistente a phishing
sin necesidad de gestionar contraseñas ni un sistema de usuarios completo.
Decision: `@simplewebauthn/server` + `@simplewebauthn/browser`. Login discoverable/usernameless
(`allowCredentials: []`), `userVerification: 'required'` en registro y login. Sesión propia
desacoplada de la passkey: token opaco de 256 bits, hasheado (SHA-256) en `auth_sessions`,
cookie `gastos_session` (`httpOnly`, `Secure` en prod, `SameSite=Strict`). Enrolamiento inicial
protegido por `PASSKEY_BOOTSTRAP_SECRET` (env var), utilizable solo mientras no exista ninguna
passkey — una vez registrada la primera, el secreto de bootstrap queda completamente inerte y
agregar passkeys adicionales requiere sesión válida. Migración: `ACCESS_TOKEN` se mantiene
activo en paralelo (middleware combinado: sesión válida O `ACCESS_TOKEN` legacy) hasta que el
usuario confirme login con passkey en producción real; recién ahí se retira (ver
`docs/operations/env-vars.md` y `docs/operations/runbook.md` para el procedimiento).
Alternatives considered: email+password (requiere gestión de contraseñas, no pedido),
OAuth/login social (multiusuario innecesario para single-owner), JWT de larga duración para
sesión (se prefirió sesión opaca server-side por revocación inmediata en logout).
Consequences: Nuevas tablas `passkey_credentials`, `webauthn_challenges`, `auth_sessions`
(`server/db/schema.pg.sql`); nuevo router `server/routes/auth.js` montado en `/api/auth/*`,
exento del gate global; nueva dependencia `zod` (validación de payloads WebAuthn) y
`@simplewebauthn/*`; rate limiting en memoria (por proceso, no compartido entre instancias —
ver GAP); sin `SESSION_SECRET` (token ya es random de 256 bits, un hash simple sin pepper es
suficiente — no hay material reversible que proteger). n8n no se ve afectado: no tiene webhook
entrante, el sync es 100% client-initiated y pasa por el mismo gate que cualquier request
humano.

## DEC-010 - Presupuesto por ciclos financieros 29–28

Date: 2026-07-28
Status: active
Context: El presupuesto por mes calendario no representaba el período realmente financiado.
Decision: El período presupuestario principal es `ciclo_financiero`, nombrado por el mes que
financia. Las fechas 1–28 pertenecen al ciclo del mismo mes y las fechas 29–31 al ciclo
siguiente. `gastos.fecha` no cambia y `gastos.mes` se conserva como filtro calendario
secundario. Los presupuestos históricos mantienen su clave nominal al migrar.
Consequences: Totales, gráficos, comparaciones, fondos, recurrencias y duplicados agrupan por
ciclo. El servidor deriva ambos períodos desde `fecha` y no permite editarlos directamente.

## DEC-011 - Dos proveedores LLM: Groq para ingesta de mail, OpenAI para el agente conversacional

Date: 2026-08-02
Status: active
Context: F2 (memoria de comercios) + F3 (agente conversacional) agregan una segunda vía de
captura de gastos, en lenguaje natural, para lo que no llega por mail (BICE, efectivo,
transferencias). El clasificador existente (`server/ingesta/groq.js`, Groq) es un `fetch`
directo sin SDK: suficiente para clasificación batch de un `motivo` ya extraído, pero no
ofrece tool calling estructurado ni streaming de eventos parciales, y el agente necesita
ambas cosas para (a) decidir dinámicamente si preguntar el banco o crear el gasto, y (b)
mostrar en el chat qué está haciendo paso a paso ("buscó el comercio", "creó el gasto") en
vez de una respuesta opaca.
Decision: El agente conversacional (`server/agente.js`) usa el Vercel AI SDK
(`ai` + `@ai-sdk/react` + `@ai-sdk/openai`) contra OpenAI, con tool calling
(`buscar_comercio`, `crear_gasto`) y `streamText().toUIMessageStreamResponse()` consumido en
el cliente vía `useChat`. `server/ingesta/groq.js` no se migra ni se toca — sigue siendo un
`fetch` directo a Groq, sin SDK, porque no necesita ninguna de esas dos capacidades y
migrarlo no aportaría nada. Ambos caminos comparten la misma memoria de comercios
(`comercio_mapeo`) y el mismo filtro duro contra el catálogo real antes de insertar — el
LLM nunca es el único guardián del catálogo, en ninguno de los dos proveedores.
Consequences: Dos API keys distintas en producción (`GROQ_API_KEY`, `OPENAI_API_KEY`), cada
una opcional de forma independiente — si falta la de OpenAI, solo `/api/agente/chat` queda
deshabilitado (503), el resto de la app (incluida la ingesta de mail) sigue intacto. Nueva
dependencia de tres paquetes (`ai`, `@ai-sdk/react`, `@ai-sdk/openai`) que no existía antes
en el repo. Default de `OPENAI_MODEL`: `gpt-5.6-luna` (familia GPT-5.6, variante más
rápida/económica — function calling + streaming, 1M de contexto), confirmado contra la
documentación oficial de OpenAI.

## DEC-012 - El mail desconocido se clasifica con el modelo del agente

Date: 2026-10-01
Status: active
Context: Un comercio que no está en `comercio_mapeo` se clasificaba con Groq
(`llama-3.1-8b-instant`) dentro de `POST /api/ingesta`. Esa sugerencia de tipos/contexto
es lo que llega a la bandeja, y un modelo más chico obliga a corregir más. El agente
conversacional (`server/agente.js`, OpenAI) ya conoce el catálogo y el mapeo a
grupo/subcategoría, pero su prompt espera un segundo turno de confirmación antes de
`crear_gasto`, y esa tool guarda `origen='chat'` sin `fuente_id`. Un webhook de n8n no
tiene ese segundo turno y perdería la idempotencia del id de Gmail.
Decision: La ingesta sigue siendo el único entrypoint (`POST /api/ingesta`, parser,
`fuente_id`, `origen='mail'`, `crearGastoPendiente`). Si no hay memoria, un clasificador
one-shot (`server/ingesta/agente.js`) usa el mismo `OPENAI_MODEL` con `generateText` y
salida estructurada de tipos/contexto, filtrada contra el catálogo. No abre conversación
ni llama tools de escritura. Si no hay `OPENAI_API_KEY`, el modelo falla o devuelve vacío,
sigue Groq `clasificarGasto`. El chat de `/agente` no cambia.
Consequences: Un mail de un comercio nuevo puede llamar a OpenAI (tope 15s, best-effort).
Sin esa key la ingesta no se corta: cae a Groq o queda sin tipos. DEC-011 sigue vigente
para el chat (tool calling + streaming) y para no migrar `groq.js` al SDK. Grupo y
subcategoría siguen sin persistirse: los deriva `src/utils/mapeo.js` a partir de los tipos
y el contexto que eligió el clasificador.

## DEC-013 - Ingresos reales en tabla `ingreso` separada de `presupuesto_ingreso`

Date: 2026-10-05
Status: active
Context: `presupuesto_ingreso` es solo la previsión por ciclo (un número editado a mano, que se
reemplaza entero en cada PUT del presupuesto) — no existía forma de registrar que un ingreso
real efectivamente llegó, con fecha, y verlo acumulado. Meter esos registros como filas de
`gastos` con signo negativo rompería `montoReal()`/`montoDelCiclo()` (marcados como intocables
sin revisión) y mezclaría dos conceptos distintos en la misma tabla.
Decision: Tabla `ingreso` nueva (fecha, fuente, monto, nota, origen), igual criterio que
`reserva` vs `presupuesto_fondo`: un registro histórico de hechos vive separado de un plan que
se reescribe. Se puede registrar a mano en `/presupuesto` o desde el agente conversacional
(`registrar_ingreso`, F3) con `origen='chat'`. Sin `UNIQUE` por fecha — a diferencia de
`reserva_saldo`, un ingreso real puede repetirse el mismo día sin ser un error.
Alternatives considered: fila en `gastos` con monto negativo (descartada, ver arriba); ampliar
`presupuesto_ingreso` con un campo "real" (descartada, el previsto es un valor único por fuente
y ciclo, no soporta múltiples eventos con fecha propia).
Consequences: Nueva tabla y router (`server/ingresos.js`, `server/db/migrate-ingresos.js`),
montados en `server/index.js` junto a los demás módulos standalone (`reserva`,
`fondo_tarjeta_movimiento`). El Dashboard y `/presupuesto` muestran previsto y real como dos
números separados — el cálculo de "Saldo" del Dashboard sigue usando el previsto; cambiarlo a
real es una decisión aparte, no tomada acá (ver GAP en `docs/context/context.md`). Sin
detección de duplicados para ingresos repetidos.

## DEC-014 - `fondo_ahorro_movimiento` es un log informativo, no la fuente del saldo

Date: 2026-10-05
Status: superseded by DEC-015 (unas horas más tarde el mismo día: se pidió explícitamente el
cambio de comportamiento que acá se había descartado — ver esa entrada)
Context: Al pedir ver "ingresos y egresos" de los fondos de ahorro del presupuesto
(`presupuesto_fondo`), un fondo vinculado a categoría ya tenía ambos lados derivables de
`gastos` (sin cambios de schema); un fondo manual (sin vincular) solo tenía los egresos
("Usos", vía `gastos.financiado_por`) — los aportes manuales ("+ Aportar") solo incrementaban
`presupuesto_fondo.acumulado`, un número sin historial por fecha.
Decision: Tabla nueva `fondo_ahorro_movimiento` (fondo_nombre, fecha, monto, nota) que se
inserta además de (no en vez de) la actualización de `acumulado` en cada "+ Aportar" manual.
Es deliberadamente informativa: `acumulado` sigue siendo el campo autoritativo del saldo —
"Editar fondo" lo sigue pudiendo pisar directo, y el saldo mostrado (`calcularSaldoFondo`) no
cambia. Convertir `acumulado` en `SUM(fondo_ahorro_movimiento.monto)` (como ya funciona
`fondo_tarjeta_movimiento`) sería más consistente a largo plazo pero es un cambio de
comportamiento más grande (afecta creación, edición, desvinculación) que no se pidió acá.
Alternatives considered: derivar el saldo desde la tabla nueva (descartada por alcance, ver
arriba); no persistir nada y mostrar solo "último aporte" (descartada, el pedido era ver una
lista).
Consequences: Dos fuentes para la misma información, sin garantía de que queden sincronizadas
si `acumulado` se edita por fuera de "+ Aportar" (p.ej. "Editar fondo"). Aportes previos a este
cambio no tienen fila — la lista puede verse incompleta en fondos antiguos. Renombrar el fondo
actualiza `fondo_ahorro_movimiento.fondo_nombre` igual que ya hacía con `gastos.financiado_por`.

## DEC-015 - Formato unificado aporte(+)/pago(−)/ajuste(±) en los 3 fondos, sin duplicar el gasto

Date: 2026-10-05
Status: active
Context: Fondo de tarjeta (`fondo_tarjeta_movimiento`), fondos de ahorro del presupuesto
(`presupuesto_fondo`) y reservas (`reserva_saldo`) mostraban ingresos/egresos con tres formatos
distintos. Se pidió unificarlos al modelo que ya usa el fondo de tarjeta. El reto: un "pago"
(uso) de un fondo de ahorro ya es, desde siempre, un gasto con `financiado_por = nombre` — una
fila real, con signo implícito, por fecha. Convertirlo en una fila nueva en
`fondo_ahorro_movimiento` lo duplicaría (la misma regla ya protegida para
`fondo_tarjeta_movimiento`/`reserva_tarjeta`: "vincularlo al presupuesto duplicaría el gasto").
Decision:
- **Pago**, en cualquier fondo de ahorro (vinculado o manual): nunca es una fila en
  `fondo_ahorro_movimiento` — sigue siendo el gasto con `financiado_por`. `tipo` en esa tabla
  solo admite `'aporte'`/`'ajuste'`.
- **Aporte**, fondo **vinculado**: sigue siendo gastos de su categoría (sin cambios, ya no se
  duplicaba).
- **Aporte/Ajuste**, fondo **manual**: `fondo_ahorro_movimiento` pasa de informativo a ser la
  fuente real del saldo (`SUM(monto)`), reemplazando `presupuesto_fondo.acumulado` (que queda
  vestigial — no se borra de schema, simplemente nadie lo lee después de este cambio). "+
  Aportar" inserta `aporte`; crear con saldo inicial, desvincular, o corregir el "Saldo
  acumulado" desde "Editar fondo" insertan `ajuste` (puede ser negativo).
- **Reservas**: sin cambio de datos — `retiros`/`crecimiento`/`diferencia` (ya calculados y
  persistidos, ver entrada de `reserva_saldo` arriba) se relabelean como Pago/Aporte/Ajuste en la
  UI. Siguen siendo lecturas de un saldo externo (Mercado Pago), no movimientos reales que la app
  controle — no tiene sentido forzarlas a un libro de transacciones propio.
Alternatives considered: hacer que "Usar" también escriba una fila `pago` en
`fondo_ahorro_movimiento` en paralelo al gasto (descartada — duplica la contabilidad, y como un
gasto manual puede vivir con `es_manual=true` en la misma tabla `gastos`, igual que uno
sincronizado, no hay necesidad real de una segunda fuente); convertir las lecturas de reserva en
transacciones aporte/pago/ajuste reales (descartada — el usuario deposita/retira *fuera* de esta
app, en Mercado Pago; la app solo lee fotos/dictados de un saldo externo).
Consequences: `GET /api/fondos-ahorro/movimientos` (nuevo, sin filtro por nombre) para que el
Dashboard/`/fondos` pueda calcular el saldo de todos los fondos manuales con un solo fetch, en
vez de recalcular desde `presupuesto_fondo.acumulado`. El campo `acumulado` de
`presupuesto_fondo` sigue existiendo, se sigue copiando en "Copiar ciclo anterior", pero ya no
significa nada para un fondo manual — efecto colateral positivo: como `fondo_ahorro_movimiento`
no tiene columna `ciclo` (es global por nombre), el saldo de un fondo manual ya no depende de que
el usuario recuerde copiar el ciclo anterior. Fondos manuales con aportes anteriores a esta
migración no tienen fila inicial en el ledger (mismo criterio ya aceptado para
`fondo_tarjeta_movimiento`/Edwards).

## DEC-016 - FGP como fondo con arrastre y traspaso explícito al fondo de tarjeta

Date: 2026-10-06
Context: el FGP era solo una vista del ciclo (previsto vs gastado de las líneas `fgp=true`): lo
que sobraba se perdía y los excesos no quedaban registrados. En la práctica la plata del FGP se
aparta del sueldo y, cuando se gasta con tarjeta, se pasa al fondo común de tarjeta
(`fondo_tarjeta_movimiento`); los excesos se terminan pagando con el sueldo siguiente.
Decision:
- **Arrastre**: lo que sobra de un ciclo pasa al siguiente; un exceso se come el saldo.
- **Aporte y gasto derivados** (previsto de las líneas FGP de cada ciclo y gastos de esas líneas),
  calculados en el cliente (`src/utils/fgp.js`) con todos los presupuestos ya cargados — mismo
  criterio que los fondos vinculados: no se duplica el gasto en otra tabla.
- **`fgp_movimiento`** guarda solo lo no derivable: `traspaso_tc` (por gasto), `cobertura`,
  `deficit` y `ajuste`.
- **Traspaso a TC explícito**, no automático: "mover" crea un aporte real en el fondo de tarjeta
  (uno por lote) y "marcar" solo registra que ya se movió a mano (para el historial previo).
  Ambos por gasto, por ciclo o todo.
- **Déficit** = cobertura cuyo origen es el sueldo siguiente; queda como compromiso visible hasta
  que pasa ese ciclo.
Alternatives considered: extender `presupuesto_fondo.vinculado` a varias líneas (descartada — en
un fondo vinculado los gastos de la categoría son *aportes*; en el FGP son *pagos*, semántica
opuesta); aporte automático al fondo TC al confirmar cada gasto (descartada — la plata se mueve
físicamente a mano y el usuario quiere elegir cuándo, por gasto o en bloque); persistir el saldo
por ciclo (descartada — cambiar el presupuesto o recategorizar un gasto pasado lo dejaría
desfasado).
Consequences: el saldo depende de que los presupuestos pasados conserven sus marcas `fgp`. Deshacer
un traspaso real borra su aporte en el fondo TC (CASCADE), así ambos libros quedan consistentes.
La cobertura desde fondo de ahorro solo está disponible para fondos manuales (los vinculados
derivan su saldo de gastos, no admiten un ajuste negativo).

## DEC-017 - Servidor MCP remoto en el mismo proceso, con token propio y una sola escritura

Date: 2026-10-06
Context: se quiere consultar y registrar gastos desde agentes externos (clientes MCP). La passkey
no sirve para un bot remoto, y el chat de `/agente` es una sesión de browser.
Decision:
- `POST /mcp` en el mismo proceso Hono, con MCP Streamable HTTP stateless y respuesta JSON, usando
  el SDK oficial `@modelcontextprotocol/sdk` (`WebStandardStreamableHTTPServerTransport`). Antes de
  agregarlo se verificó que corre en Bun y que usa el `zod@4` del repo sin traer una copia propia.
- Auth con `MCP_TOKEN` propio (Bearer, timing-safe), montado antes del gate y exento de él, como
  `/api/ingesta`. Sin token: 401 siempre, también en dev.
- Seis tools. La única escritura es `crear_gasto`, que reutiliza `ejecutarCrearGasto` (ahora acepta
  `{ origen }` como tercer argumento, con default `'chat'`) y deja el gasto `pendiente` con
  `origen='mcp'`. Las lecturas reutilizan `resumenCiclo`, `cargarCatalogos` y un read service
  nuevo (`server/consultas/gastos.js`) que resuelve la categoría con `resolverCategoria` y suma con
  `montoDelCiclo`.
- Las validaciones y los errores son propios (`{ ok, error, code }`). Se usa el `Server` de bajo
  nivel del SDK para que la validación del SDK no reemplace ese formato.
Alternatives considered: un proceso o servicio aparte (descartada: duplicaría el acceso a la DB y
la lógica de ciclo, mapeo y duplicados); reutilizar `INGESTA_TOKEN` (descartada: no se podría
revocar uno sin afectar al otro); exponer las tools del chat tal cual (descartada: esas tools
editan la bandeja y están pensadas para un humano en el loop).
Consequences: confirmar un gasto sigue siendo un acto humano en `/bandeja` o `/log`. Un cliente
con el token puede crear gastos pendientes, pero no confirmarlos, editarlos ni borrarlos. Se
agrega una dependencia (`@modelcontextprotocol/sdk`). No hay rate limiting en `/mcp`.
Update 2026-10-16: DEC-019 agrega 9 tools de clases particulares, con escrituras propias (alumnos,
clases y pagos). Para gastos, `crear_gasto` sigue siendo la única escritura. DEC-020 agrega
`registrar_ingreso` y `resumen_ingresos`, y deja el pago de clases por confirmar: ninguna escritura
del MCP queda confirmada, un humano aprueba.

## DEC-018 - Agente por Telegram con n8n como tubo y avisos de gastos flacos

Date: 2026-10-06
Status: reemplazada por DEC-029 (Telegram retirado).
Context: se quiere usar el agente de `/agente` desde Telegram y que avise al instante cuando un
gasto de tarjeta entra sin clasificar bien, para completarlo contestando el mensaje.
Decision:
- El cerebro sigue en el servidor. `construirAgente` (`server/agente.js`) comparte modelo, prompt,
  tools y tope de 16 pasos entre `/api/agente/chat` y `/api/agente/telegram/chat`. n8n solo
  transporta: filtra el username, transcribe la voz y reenvía texto. No hay modelo de chat en n8n.
- Endpoint propio `/api/agente/telegram/chat` (JSON, historial en el servidor), en vez de reutilizar
  el stream de sesión de browser.
- `TELEGRAM_AGENTE_TOKEN` propio (Bearer, timing-safe), montado antes del gate y exento, como `/mcp`.
- El aviso sale de la ingesta de tarjeta (mail y teléfono), solo al insertar y solo si el gasto es
  flaco. El texto lo redacta el modelo del agente en un paso aparte, con una plantilla de
  respaldo. Es fire-and-forget y best-effort.
- La respuesta queda atada al gasto con `telegram_avisos` (`message_id` → `gasto_id`), porque
  Telegram no guarda metadata. El webhook de n8n responde con el mensaje enviado y la app lo
  registra sola, así el flujo de avisos en n8n queda en dos nodos (Webhook → Telegram). El turno inyecta los datos del gasto en el prompt y edita con
  `editar_gasto`, sin confirmar.
Alternatives considered: AI Agent dentro de n8n (descartada: duplicaría prompt y reglas fuera del
repo); que n8n consulte avisos pendientes cada X minutos (descartada: llegan con retraso); texto del
aviso con plantilla fija (se eligió el modelo, con la plantilla como respaldo).
Consequences: una llamada a OpenAI por gasto flaco. Un aviso perdido no se reintenta solo
(`POST /api/agente/telegram/aviso` lo reenvía). El token se comparte en las dos direcciones.
Confirmar sigue siendo un acto humano en `/bandeja`.

## DEC-019 - Módulo de clases particulares separado; el pago crea el ingreso en una transacción

Date: 2026-10-16
Update 2026-10-30: DEC-027 suma `marcar_cobro` (10 tools) y el cobro `cobrado`.
Context: las clases particulares se agendaban y cobraban en una base de Notion (una fila = una
clase, sin ficha de alumno). Se quiere dejar Notion y que el agente externo que sincroniza el
calendario lea y escriba las clases por MCP.
Decision:
- Módulo propio: tablas `alumno`, `clase`, `pago` y `pago_clase` (`server/db/migrate-clases.js`),
  dominio en `server/clases/`, pantalla `/clases` y 9 tools MCP (`server/mcp/toolsClases.js`). No
  reutiliza `gastos` ni `presupuesto_*`, ni es una categoría de gastos.
- Cada clase congela su `precio_hora` y su `monto`. El precio del alumno es solo un default. La
  deuda no se persiste: es Σ monto de las dictadas sin cobrar.
- Un pago cubre N clases dictadas y pendientes del mismo alumno, por su suma exacta, sin pagos
  parciales ni por adelantado. En una transacción inserta el `ingreso` (fuente "Clases
  particulares", `origen='clases'` nuevo, ciclo de la fecha del pago —ver DEC-021, que lo cambia—),
  el `pago` y `pago_clase`, y marca las clases como pagadas.
- El ingreso de clases solo se corrige deshaciendo el pago desde la UI. `/api/ingresos` responde
  409 a editarlo o borrarlo, y la FK `pago.ingreso_id ON DELETE RESTRICT` lo protege en la DB.
- Mismo servidor MCP y mismo `MCP_TOKEN` (amplía DEC-017). Las tools de clases crean y cambian
  estados; no borran, no deshacen pagos ni reabren clases pagadas, y no tocan gastos ni
  presupuesto. El agente interno de `/agente` no recibe estas tools.
- Las clases ya pagadas en Notion se importan cobradas, sin `pago` ni `ingreso`. El ingreso
  automático arranca con los pagos registrados en la app. El import es idempotente por
  `notion_id`, con una clave sintética si el CSV no trae id.
Alternatives considered: modelar las clases como categoría de gastos o de presupuesto
(descartada: mezcla agenda con finanzas y rompe el cálculo del ciclo); sincronizar con Google
Calendar o con n8n desde la app (descartada: lo hace otro agente por MCP); dejar el ingreso de
clases editable como cualquier otro (descartada: el pago y el ingreso se desincronizarían).
Update 2026-10-16: se agrega `familia` (cuenta de cobro con apoderado y WhatsApp). Un pago puede
cubrir clases de hermanos de una misma familia (antes: solo un alumno), porque el apoderado paga
todo junto con una transferencia. Sigue siendo un solo ingreso por pago. El mensaje de cobro para
WhatsApp se arma en el cliente (`src/utils/mensajeCobro.js`) y no se guarda; no hay envío
automático.
Update (DEC-020): el pago registrado por MCP queda por confirmar (pago e ingreso `pendiente`) y las
clases siguen sin cobrar hasta que un humano lo apruebe; la tarjeta Ingresos del Dashboard ahora
muestra el ingreso real (ver DEC-020).
Consequences: la tarjeta Ingresos del Dashboard sigue usando la previsión (`presupuesto_ingreso`);
los ingresos de clases solo aparecen como ingreso real. El MCP ahora tiene escrituras fuera de la
bandeja de gastos; un cliente con `MCP_TOKEN` puede crear clases y registrar pagos, pero no
borrarlos. Se agrega el code de error `conflicto`.

## DEC-020 - Ingresos con catálogo de fuentes, aprobación humana y saldo real en el Dashboard

Date: 2026-10-16
Context: los ingresos estaban dispersos: el previsto del presupuesto con fuentes en texto libre
(lo único que usaba el Dashboard), una tabla de ingresos reales casi sin uso que el agente
escribía directo, y los pagos de clases, que por MCP creaban el ingreso sin que nadie lo revisara.
Se quiere que lo que registra una IA pase siempre por una persona, como los gastos del MCP.
Decision:
- **Cuatro vías de entrada**: manual (UI), agente, MCP y pagos de clases. Por mail todavía no.
- **Human in the loop** (reemplazado por DEC-031: ahora nace confirmado y se revisa en /historial): lo que registran el agente y el MCP nace `estado='pendiente'` y no cuenta
  como ingreso real hasta que se aprueba en `/ingresos`. Lo manual nace confirmado. El
  `registrar_pago` del MCP también: el pago y su ingreso nacen `pendiente`, las clases siguen sin
  cobrar y un humano confirma (pago, ingreso y clases pagadas, en una transacción). Desde la UI de
  `/clases` el pago se sigue registrando directo. No hay tool MCP que apruebe, edite o borre.
- **Catálogo `fuente_ingreso`** (Sueldo Zalantos, Clases particulares, Proyectos propios, Mesada,
  Otros, Uso de fondos), con tipo (fijo / variable / fondos) y día esperado para detectar atrasos.
  El texto `fuente` de `ingreso` y `presupuesto_ingreso` usa el nombre canónico (sin FK, para no
  romper el historial); la migración renombra el previsto sin tocar montos. Clases particulares es
  automática: solo la alimentan los pagos de clases.
- **Uso de fondos** es una fuente aparte: suma al saldo pero no es ingreso nuevo. v1 no descuenta el
  saldo del fondo.
- **Dashboard**: la card Ingresos muestra el real confirmado (previsto y por aprobar en el detalle)
  y el Saldo se separa en **Saldo real** (real + fondos − gastado) y **Saldo esperado** (esperado +
  fondos − gastado, donde esperado = lo previsto que falta llegar, lo que deben las clases y lo por
  aprobar). Cierra el GAP de que el saldo usaba el previsto. `/cashflow`, `resumenCiclo` y
  `resumen_presupuesto` no cambian.
- Duplicados: aviso por fuente, monto ±10 % y fecha ±5 días (MCP: `code: duplicado`).
Alternatives considered: que el MCP escriba ingresos confirmados con aviso de duplicados
(descartada: se quiere revisión humana siempre); una FK de `ingreso.fuente` al catálogo (descartada:
complica renombrar y el historial); mantener el saldo sobre el previsto (descartada: no refleja la
plata que realmente entró).
Consequences: antes de que llegue el sueldo del ciclo el Saldo real es negativo (por eso se muestra
junto al esperado). Hay que aprobar lo que registran las IAs; el menú muestra un contador. El agente
de `/agente` no tiene las tools de clases, así que no propone el pago de clases a partir de "me
transfirieron". Una fuente nueva tiene que existir en el catálogo antes de usarse.

## DEC-021 - Las clases de un mes son ingreso del ciclo siguiente

Date: 2026-10-16
Context: las clases particulares se cobran al mes siguiente: lo que se dicta en octubre se paga a
comienzos de noviembre. DEC-019 hacía caer el ingreso en el ciclo de la fecha del pago, así que un
pago adelantado, o uno tardío, contaba en un ciclo distinto al del trabajo que pagaba, y el
Dashboard esperaba en octubre la plata de las clases de octubre.
Decision:
- Las clases del mes calendario M son ingreso del ciclo M+1 (`cicloIngresoDeClase` en
  `src/utils/ciclos.js`): las de octubre son ingreso del ciclo de noviembre (29 oct → 28 nov), sin
  importar el día de la clase ni cuándo se pague.
- `registrarPago` pone `ingreso.ciclo_financiero` con ese ciclo (`ingreso.fecha` sigue siendo la
  fecha en que llegó la plata). Un cobro con clases de meses distintos crea un pago con su ingreso
  por cada ciclo, en la misma transacción, para mantener el pago 1–1 con su ingreso.
- `resumenIngresosCiclo`: lo "por cobrar" de Clases particulares en el ciclo N es lo que deben las
  clases dictadas del mes N−1 (antes era toda la deuda actual). Así el saldo esperado de octubre ya
  no cuenta las clases de octubre y el de noviembre sí.
- **Ingreso automático**: las clases dictadas y ya cobradas de un mes que no tienen un pago
  registrado (las importadas de Notion como "Pagado") se asumen como ingreso del ciclo siguiente sin
  que haya que registrar nada (`ingresoAutomaticoClases`). Entran en el `real` de Clases y en el KPI
  de `/clases`; no se duplican con los pagos registrados (esas clases ya tienen su ingreso).
- Horas, clases dictadas y el análisis de clases siguen contándose por la fecha de la clase, y
  "cobrado" por fecha del pago (es plata que entró, no el ciclo del ingreso).
Alternatives considered: atribuir por ciclo financiero de la clase (las del 29–31 de octubre
caerían en diciembre; el usuario piensa en meses de clases); mantener la fecha del pago (descartada
por lo anterior); un ingreso con partes por ciclo (descartada: rompe `pago.ingreso_id` 1–1).
Consequences: un pago de varios meses se registra como varios pagos/ingresos, que se aprueban por
separado si vienen por MCP. Un ingreso de clases puede quedar en un ciclo ya cerrado (cobro tardío
de clases viejas: septiembre pagado en noviembre suma al ciclo de octubre). El ingreso automático
hace que el historial importado de Notion aparezca como ingreso real en el Dashboard (por ejemplo,
las clases de septiembre ya cobradas son ingreso real del ciclo de octubre). No hay datos que migrar.

## DEC-022 - Standby de gastos por mover y aviso de tarjeta por vencimiento

Date: 2026-10-16
Context: el aviso global del FGP pedía mover cada gasto de tarjeta al fondo TC sin importar cuándo
se paga la tarjeta, y solo veía las líneas FGP (los gastos de categorías normales también hay que
cubrir). La única salida era "marcar como movido", que dice algo falso. El usuario sabe que hay
plata que no va a mover todavía y quiere que el sistema avise cuando importa: cerca del pago.
Decision:
- **Standby por gasto** (`fgp_standby`, tabla propia): saca el gasto de `pendientesTC` y lo lista
  en `enStandby`. No es un `fgp_movimiento` (no cambia saldos ni el CHECK de `tipo`) ni "ya
  movido". Mover o marcar el gasto lo saca solo del standby.
- **`tarjeta_ciclo.dia_pago`** (opcional, 1–28) junto al cierre. Vencimiento de un período = el
  primer `dia_pago` posterior al cierre. El usuario carga Edwards 5 y BICE 12; no se siembran filas
  porque el cierre es su dato.
- **Cobertura por vencimiento** (`calcularVencimientosTarjeta`, `src/utils/vencimientosTarjeta.js`):
  cada gasto de tarjeta impago (todas las categorías, no solo FGP) pertenece a un vencimiento; el
  fondo TC es común a ambas tarjetas, así que la deuda se acumula por fecha y el faltante de cada
  vencimiento es `acumulado − saldo CLP`.
- **Aviso global escalonado**: silencioso a más de 10 días (`DIAS_AVISO_VENCIMIENTO`), ámbar de 10
  a 0 días, rojo si ya venció. Lejos del vencimiento la información sigue en `/tarjeta` y
  `/fondos` (`ProximoVencimiento`). "FGP en rojo" se mantiene tal cual.
Alternatives considered: standby como un `tipo` más de `fgp_movimiento` (descartada: obliga a
alterar el CHECK en producción y mezcla una decisión de ánimo con el libro de movimientos); posponer
hasta una fecha (descartada: con el vencimiento el aviso ya reaparece solo); solo ocultar el aviso
fuera del Dashboard (no deja registrada la decisión).
Consequences: sin `dia_pago` configurado el aviso por vencimiento queda silencioso para esa tarjeta
(el chip de `/tarjeta` muestra "sin pago"). Cualquier gasto de tarjeta sin marcar `pagado` cuenta,
así que hay que registrar los pagos en `/tarjeta` para que el aviso no pase a "vencido". Un gasto en
USD sin `monto_clp_manual` se estima a 950 por dólar (`TIPO_CAMBIO_USD_DEFAULT`) en vez de dejarse
fuera; es una constante, no una configuración. El caso de plata que se gasta apenas llega se
resolvió aparte, en DEC-023.

## DEC-023 - Reparto sugerido de un ingreso entre fondo TC y fondos de ahorro

Date: 2026-10-16
Context: hay plata que llega y se gasta enseguida (sueldo, pagos de clases): si nadie la aparta, el
fondo TC y los fondos de ahorro nunca reciben nada y el aviso de DEC-022 avisa tarde. Se evaluó
marcar fondos "de paso" o repartir cada ingreso al entrar; el usuario eligió lo segundo.
Decision:
- Al aprobar un ingreso (y desde "Repartir" en un ingreso confirmado de la lista) `/ingresos`
  muestra un panel con una sugerencia (`sugerirReparto`, `src/utils/repartoIngreso.js`): primero el
  fondo TC por `faltanteTotal` (toda la deuda de tarjeta, con o sin fecha de pago, menos el saldo
  CLP del fondo), después cada fondo de ahorro manual activo por su `previsto_aportar` del ciclo
  del ingreso, mientras alcance. Lo que sobra queda libre.
- Es solo una sugerencia editable. Lo que se confirma usa los endpoints de siempre:
  `POST /api/tarjeta/fondo/aportes` y `POST /api/fondos-ahorro/:nombre/movimientos`. No hay
  endpoint ni tabla nueva.
- No se ofrece para "Uso de fondos" (no es plata nueva), ni para el FGP (su aporte se deriva del
  previsto del ciclo, no hay movimiento que registrar) ni para fondos vinculados (se alimentan con
  los gastos de su categoría).
Alternatives considered: fondos "de paso" que no piden mover nada (descartada por el usuario);
reparto automático al aprobar (descartada: mueve plata sin que se vea); persistir el reparto ligado
al ingreso (queda como mejora: evitaría repartir dos veces el mismo ingreso).
Consequences: repartir dos veces el mismo ingreso duplica los aportes, porque el reparto no queda
ligado a él. Si el ingreso se edita o se borra después, los aportes ya hechos no se tocan; se
corrigen en `/fondos` o `/tarjeta`. Un fallo a mitad del reparto deja aplicadas las líneas
anteriores (el panel las pone en 0 para que el reintento no las repita).

## DEC-024 - Viajes como etiqueta ortogonal a la categoría

Date: 2026-10-23
Context: el usuario quiere saber cuánto costó cada viaje. Hoy el grupo ALE mezcla viajes con la
polola y gastos del día a día con ella, y los gastos de viajes sin ella quedan repartidos en
COMIDA, ENTRETENIMIENTO, etc. No quiere cambiar su costumbre de cargar a ALE todo lo que gasta
viajando con ella.
Decision:
- Un viaje es una etiqueta (`gastos.viaje_id` → tabla `viaje`), no una categoría: el presupuesto
  del ciclo, el FGP y los fondos no cambian. Un gasto pertenece a 0 o 1 viaje.
- Regla de categoría para gastos de viaje: si va la polola (contexto `Polola`) → ALE, aunque
  también vayan amigos; si no → VIAJES. Todo lo del viaje (comida, transporte) sale de ese grupo
  para no inflar las categorías del día a día.
- La regla se aplica **escribiendo `presupuesto_manual`** al asignar (solo si no había uno), no
  como regla de lectura en los ~10 lugares que resuelven la categoría. Queda visible y editable,
  y no toca los cálculos. Quitar el viaje limpia solo la sugerencia.
- Human in the loop: con un viaje `en_curso`, los gastos nuevos (mail, teléfono, agente, MCP)
  nacen con el viaje y la categoría sugeridos, pero siguen `pendiente` en la bandeja.
Alternatives considered: usar `contexto` ("Viaje Japón") — descartada porque contexto alimenta
`regla_mapeo` y la memoria de comercios; tags muchos-a-muchos — innecesario; regla calculada al
leer — descartada por tocar todos los call sites y no ser visible para el usuario.
Consequences: si después cambia el contexto de un gasto, el `presupuesto_manual` sugerido no se
recalcula solo (se corrige en el modal). Con dos viajes `en_curso` superpuestos no se autodetecta
ninguno. Vincular un viaje a un fondo de ahorro (ahorrado vs gastado) queda fuera de alcance.

## DEC-025 - El MCP puede crear viajes y cambiar su estado

Date: 2026-10-23
Context: viajando, el usuario quiere "abrir" el viaje desde el teléfono (cliente MCP) para que los
gastos que llegan queden etiquetados solos (DEC-024). DEC-017/DEC-020 dicen que ninguna escritura
del MCP queda confirmada sin un humano.
Decision:
- Excepción acotada: `crear_viaje` y `cambiar_estado_viaje` escriben directo. Un viaje no es plata;
  lo que provoca (gastos nuevos con el viaje y la categoría sugerida) sigue naciendo `pendiente` en
  la bandeja, así que la revisión humana queda donde importa.
- `crear_viaje` solo acepta `planificado` o `en_curso` y rechaza un nombre repetido (`conflicto`).
  `cambiar_estado_viaje` solo toca el estado. Ambas avisan si quedan dos viajes en curso cruzados.
- Fuera del MCP: borrar viajes, cambiar presupuesto o fechas, y asignar/quitar gastos existentes
  (eso es editar gastos, que el MCP no hace).
- Lectura nueva: `resumen_viaje`, `listar_viajes` ampliada y filtro/agrupación `viaje` en
  `buscar_gastos`/`resumir_gastos`.
- El agente interno de `/agente` tiene las mismas cuatro tools de viajes; como con
  las reservas, el prompt le exige mostrar nombre y fechas y esperar confirmación antes de
  `crear_viaje`. El aviso de viajes cruzados (`avisoSolapamiento`) vive en `server/viajes.js` y lo
  comparten ambos.
Alternatives considered: MCP de viajes solo lectura (descartada por el usuario: abrir el viaje
desde el teléfono es el caso principal); crear viajes como pendientes de aprobación (descartada:
agrega una bandeja nueva para algo que no mueve plata).
Consequences: un cliente MCP puede poner un viaje en curso por error y etiquetar gastos nuevos; se
corrige en la bandeja (gastos pendientes) y cambiando el estado. Las fechas de un viaje creado por
MCP solo se corrigen en `/viajes`.

## DEC-026 - Un FGP en rojo lo cubre primero el saldo real del ciclo

Date: 2026-10-23
Context: el FGP (DEC-016) es un saldo derivado (previsto − gastado de las líneas FGP). Cuando una
línea se pasaba, el panel, el aviso global y el inicio pedían registrar de dónde salía la
diferencia aunque el ciclo tuviera plata de sobra.
Decision:
- `calcularFondoFGP` recibe `saldoRealCiclo` (ingresos reales + fondos − gastos del ciclo actual,
  el mismo "Saldo real" del inicio, `calcularSaldosCiclo`) y devuelve `faltante`,
  `cubiertoPorCiclo = min(faltante, max(0, saldoRealCiclo))` y `faltantePorCubrir`.
- Solo `faltantePorCubrir > 0` es "FGP en rojo": formulario de cobertura (por ese monto), aviso
  global y acción del inicio. Si el ciclo lo cubre todo, `/fondos` muestra una nota ámbar sin
  pedir nada. El saldo acumulado se sigue mostrando tal cual (negativo) y no se registra ningún
  movimiento.
- Mientras el resumen de ingresos carga, `resumenFGP` queda en `null` (sin rojo falso); si falla,
  se pide cobertura por el total, como antes.
Alternatives considered: registrar automáticamente una cobertura "saldo del ciclo" (descartada:
escribe un movimiento que depende de un dato que sigue cambiando durante el ciclo); reemplazar el
saldo FGP por un saldo leído de la cuenta (descartada por el usuario).
Consequences: el saldo FGP negativo se arrastra al ciclo siguiente; si ese ciclo no tiene saldo
real suficiente, ahí sí vuelve a pedir cobertura. El saldo real usa el ciclo actual, así que una
plata que sobra ya comprometida en otra cosa del ciclo igual cuenta como disponible. No cambia
"Mover a fondo TC".

## DEC-027 - Cobro intermedio en clases: pedido de plata sin ingreso

Date: 2026-10-30
Context: al pedir la plata de una clase dictada había un salto de `cobro='pendiente'` a
`pagado`. El pago crea el ingreso en el mismo momento, pero entre el mensaje de cobro y que
la plata llegue pasa un tiempo.
Decision:
- `clase.cobro` acepta `cobrado` entre `pendiente` y `pagado`. Significa que ya se pidió la
  plata. Sigue en la deuda (`sin_pedir` / `ya_cobrado`) y en el "por cobrar" del ciclo. No crea
  `ingreso`.
- Se marca desde la tabla, desde el panel de cobro (`POST /api/clases/cobro`) o por MCP
  (`marcar_cobro`). Solo clases `dictada` sin pago. Se puede desmarcar a `pendiente`.
- Registrar o confirmar un pago acepta `pendiente` o `cobrado` y deja `pagado`. Un pago por
  confirmar no baja una clase ya cobrada. Deshacer el pago la devuelve a `pendiente`.
- Cancelar y eliminar siguen vedados si está pagada o tiene un pago por confirmar, y valen
  también con `cobrado`.
- En el análisis, "Pagado" es `cobro='pagado'` (lo que antes se llamaba Cobrado), "Cobrado" es
  el pedido sin pagar y "Sin cobrar" es solo `pendiente`. La deuda del ranking suma los dos
  impagos.
Alternatives considered: crear el ingreso al marcar cobrada y dejarlo pendiente (descartada:
mezcla el pedido con plata que todavía no entró y duplica el flujo de pagos por confirmar);
obligar a pasar por cobrado antes de pagar (descartada: si pagan de una, el salto directo sigue
siendo válido).
Consequences: lo ya pagado no se reescribe. Marcar cobrada no mueve el saldo del ciclo. El campo
`cobrado` del resumen de clases sigue siendo la plata que entró por fecha de pago, no este estado.

## DEC-028 - El fondo TC se administra desde /tarjeta y /fondos

Date: 2026-11-16
Context: el fondo TC solo se podía aportar o corregir en `/tarjeta`; `/fondos` lo mostraba en
solo lectura al final de la página. Sacar plata sin pagar la tarjeta solo se podía con un ajuste
de saldo, que en el historial queda como "Ajuste manual" sin motivo.
Decision:
- Aportar, retirar y corregir saldo usan un solo componente (`ControlesFondo`) en las dos vistas.
  `/fondos` lo muestra arriba, bajo "Próximo vencimiento", con la línea de cobertura (cubre la
  deuda / faltan $X), calculada con el mismo `deudaEnPesos` de `/tarjeta`.
- Los pagos siguen solo en `/tarjeta`: necesitan elegir movimientos, banco, moneda y tipo de cambio.
- Nuevo tipo `retiro` (−) en `fondo_tarjeta_movimiento`, con nota. `POST /api/tarjeta/fondo/retiros`
  rechaza retiros mayores al saldo. Se puede borrar como un aporte.
Alternatives considered: duplicar los controles en cada vista (descartada: se desincronizan);
mover también los pagos a `/fondos` (descartada: la página se vuelve pesada); seguir usando
ajustes para retirar (descartada: pierde el motivo).
Consequences: en `/fondos`, sin tipo de cambio escrito, los USD sin `monto_clp_manual` no se
convierten y la cobertura lo avisa ("ver en /tarjeta"). Un retiro no crea gasto ni aporte en otro
fondo: si la plata va a un fondo de ahorro, ese aporte se registra aparte.

## DEC-029 - Se retira el canal Telegram

Date: 2026-12-01
Context: el agente por Telegram y los avisos de gastos flacos (DEC-018) ya no se usan: el agente
se consulta desde `/agente` y desde clientes MCP (`/mcp`). En producción el webhook de avisos de n8n
respondía 404 en cada ingesta y llenaba el log de advertencias.
Decision:
- Se eliminan `server/telegram.js`, `server/telegram/`, la migración de `telegram_avisos`, la ruta
  `/api/agente/telegram/*`, su exención en el gate global y el aviso disparado desde la ingesta.
- `construirAgente` queda solo para el chat web; se quita `extraSistema` y `ultimosMensajes`,
  que solo usaba Telegram.
- Se retiran `TELEGRAM_AGENTE_TOKEN` y `N8N_TELEGRAM_AVISO_URL`.
Alternatives considered: dejar el código sin configurar las variables (descartada: el código muerto
sigue en el arranque y en los docs); borrar también la tabla (descartada: no es reversible y no estorba).
Consequences: la tabla `telegram_avisos` y las conversaciones `telegram:<chat.id>` ya creadas
quedan huérfanas en la DB, sin código que las use. Se pueden borrar a mano. El workflow de n8n y el
bot de Telegram hay que desactivarlos aparte, fuera del repo.

## DEC-030 - El MCP puede proponer editar, renombrar y eliminar; una persona aprueba

> Reemplazada por DEC-031 (2026-12-02): las aprobaciones se cambiaron por un historial con deshacer.

Date: 2026-12-01
Context: el MCP solo podía crear (gastos pendientes, ingresos y pagos de clases por aprobar) y leer.
Corregir un gasto, renombrar un viaje, borrar un duplicado o registrar un pago de tarjeta había que
hacerlo a mano en la app. Se quiere que un agente externo pueda pedir cualquier cambio que hace una
persona, sin perder el humano en el medio (DEC-017, DEC-020).
Decision:
- Nuevo concepto **propuesta** (tabla `propuesta`, `server/propuestas.js`): una petición guardada
  (`metodo`, `ruta`, `body`) contra la API de la app, con un título, el antes/después para mostrar
  y un riesgo (`edicion` | `eliminacion` | `dinero`). Nace `pendiente` y **no ejecuta nada**.
- 8 tools `proponer_cambio_*` (gastos, viajes, ingresos, clases, presupuesto, configuración, fondos,
  tarjeta), cada una con un `accion` y un `datos`; más `listar_propuestas` y `consultar` (lectura de
  tarjetas, fondos, FGP, reservas, catálogos con ids, reglas, duplicados, pagos de clases y
  presupuesto completo). El MCP pasa de 22 a 32 tools.
- Las propuestas se aprueban o rechazan en `/aprobaciones` (`/api/propuestas/*`, detrás del gate
  global; el token del MCP no llega ahí). Aprobar ejecuta la petición **por el mismo endpoint que
  usa la UI**, así que valen sus validaciones, transacciones y efectos (aprender comercios, etc.).
  Se toma la fila con un `UPDATE` atómico para que dos clics no la ejecuten dos veces. Si falla,
  queda en `error` con el motivo y se puede reintentar o rechazar.
- La ejecución usa una llamada interna (`server/internas.js`): la app se llama a sí misma con un
  `Request` registrado en un `WeakSet` que el gate global reconoce. No es un token ni un header, así
  que no se puede falsificar desde afuera.
- Lista blanca de `método + ruta` (`ESCRITURAS_PERMITIDAS`), validada al crear y otra vez al aprobar.
  Quedan fuera auth/passkeys, ingesta, `/api/propuestas`, aprobar o descartar ingresos, confirmar
  pagos de clases y las altas ya confirmadas (para eso siguen `crear_gasto`, `registrar_ingreso` y
  `registrar_pago`, que nacen pendientes).
- El presupuesto se edita con un PUT del ciclo completo: la propuesta guarda una **guardia** (huella
  del presupuesto al proponer) y al aprobar se compara; si cambió entre medio, falla y hay que pedir
  otra. Lo demás son cambios por campo y no necesitan guardia.
- Una edición que deja todo igual se rechaza al proponer.
Alternatives considered: una tool por entidad y acción (descartada: ~45 tools inundan al modelo y cada
una repetía validaciones); un estado `pendiente` en cada tabla (descartada: toca todos los cálculos);
ejecutar directo con aviso (descartada: contradice DEC-017 y DEC-020); aprobar desde el MCP con una
tool aparte (descartada: el humano en el medio no se puede saltar).
Consequences: nada cambia de plata sin una persona, pero hay una bandeja más que revisar. Renombrar
o borrar un elemento de un catálogo no actualiza los gastos ya guardados (igual que en la UI). El
contador del menú suma las propuestas pendientes y las que fallaron. Tras aprobar cambios de
presupuesto, catálogos o viajes la pantalla pide recargar para verlos en el resto de la app.

## GAP: decisions to document

- Política de rotación de `ACCESS_TOKEN` (hasta su retiro definitivo, ver DEC-009).
- Decisión sobre retirar scripts SQLite legacy.

## DEC-031 - Historial de cambios con deshacer en vez de aprobaciones

Date: 2026-12-02
Context: con DEC-030 cada edición, eliminación o movimiento de plata del MCP quedaba como propuesta
y una persona tenía que aprobarla en `/aprobaciones`. En la práctica el dueño confía en la IA y la
aprobación previa es fricción. Prefiere que la IA actúe y poder revisar y deshacer después lo que
salió mal, y quiere ver en el mismo lugar también sus propios cambios.
Decision:
- La IA escribe directo. Las tools `proponer_cambio_*` pasan a `cambiar_*` y ejecutan al tiro por el
  mismo endpoint que usa la UI (llamada interna con autor IA). `listar_propuestas` pasa a
  `ver_historial`. Se retiran `/api/propuestas`, `/aprobaciones` (redirige a `/historial`) y
  `server/propuestas.js`; la tabla `propuesta` queda sin uso y no se borra.
- Historial a nivel de base de datos: un trigger genérico (`cambio_historial`) en todas las tablas de
  negocio guarda la fila antes y después en `cambio_fila`, colgando de una operación `cambio`
  (actor humano o IA, canal web/mcp/agente, grupo). El trigger solo registra si la conexión trae
  `app.cambio_id`. `registrarCambios()` reserva una conexión, le pone ese valor y la usa como destino
  de `sql` (proxy con AsyncLocalStorage en `server/db/client.js`), así que los routers existentes no
  cambian. Lo usan el middleware HTTP (toda escritura bajo `/api/*`, salvo sync n8n, agente, auth,
  ingesta e historial) y las tools de escritura del MCP y del agente.
- Deshacer en SQL (`cambio_revertir`): borra lo creado, reinserta lo borrado y, en ediciones, vuelve
  solo los campos que esa operación cambió. Si un cambio posterior tocó lo mismo, no deshace nada y
  dice cuál deshacer primero. Deshacer es a su vez una operación (se puede rehacer). Se deshace de a
  una operación, por grupo (una llamada de la IA o un turno del agente) o por selección.
- Lo que crea la IA también queda confirmado al tiro (ampliación del mismo día, a pedido del dueño):
  `crear_gasto` (MCP y agente) inserta el gasto `confirmado` y aprende el comercio como una
  confirmación en la bandeja; `registrar_ingreso` deja el ingreso `confirmado`; `registrar_pago`
  del MCP ya no pasa `porConfirmar` (pago e ingreso confirmados, clases pagadas). El agente puede
  corregir gastos confirmados con `editar_gasto`. La bandeja queda para lo que llega por mail, y
  "por aprobar" en `/ingresos` solo para lo que ya estaba pendiente. Deja sin efecto el "human in the
  loop" previo de DEC-017 y DEC-020 para la IA.
Consequences:
- Ya no hay humano antes del cambio: un error de la IA impacta hasta que alguien lo deshace.
- Un deshacer puede chocar con cambios posteriores; hay que deshacerlos en orden (la UI ofrece
  deshacer ambos).
- Cada escritura cuesta una reserva de conexión y dos consultas más (crear y, si quedó vacía, borrar
  la operación). Uso personal: despreciable.
- Escrituras fuera de esos contextos (sync n8n, ingesta, scripts, psql) no quedan en el historial y,
  si tocan una fila después de un cambio registrado, el deshacer de ese cambio solo pisa los campos
  que él cambió.
- GAP: sin retención; `cambio_fila` crece con cada escritura.

