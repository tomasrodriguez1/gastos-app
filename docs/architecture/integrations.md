Servidor MCP para agentes externos (Claude, ChatGPT, el agente que sincroniza el calendario,
etc.). Corre en el mismo proceso Hono, como capa fina sobre funciones que ya usa la app. Hay cuatro
grupos de tools:
- **Gastos:** solo lectura, salvo `crear_gasto`, que deja el gasto **pendiente** en la bandeja
  (DEC-017).
- **Clases particulares:** crean y cambian estados, pero no borran ni deshacen nada (DEC-019).
- **Ingresos:** `registrar_ingreso` y `resumen_ingresos` (DEC-020).
- **Propuestas y lectura general:** `proponer_cambio_*`, `listar_propuestas` y `consultar`
  (DEC-030). Es la única vía para editar, renombrar, eliminar o mover plata, y nunca ejecuta.

**Regla común: ninguna escritura del MCP queda confirmada.** Los gastos quedan `pendiente` en la
bandeja, los ingresos y los pagos de clases quedan `pendiente` / por confirmar en `/ingresos`, y
cualquier edición, eliminación o movimiento de plata queda como **propuesta** en `/aprobaciones`.
Un humano aprueba o descarta. El MCP no tiene ninguna tool para aprobar ni rechazar.

# Gastos App — Integraciones

## Servicios externos

### n8n (webhook de gastos)

| Aspecto | Detalle |
|---------|---------|
| Dirección | Cliente (browser) → webhook n8n |
| Variable | `VITE_N8N_WEBHOOK_URL` |
| Método | POST |
| Payload request | `{ since: "YYYY-MM-DD" }` (desde `localStorage.lastSync`) |
| Payload response | `{ entries: Gasto[], syncedAt: string }` o array con un elemento |
| Persistencia | Tras revisión UI → `POST /api/datos?clave=gastos` |
| Dedup | `GET /api/gastos/sync-keys` + clave `fecha\|motivo` |

**Riesgos:**

- URL del webhook embebida en bundle frontend (`VITE_*`).
- Sin autenticación documentada hacia n8n (GAP).
- Dependencia de formato de respuesta n8n estable.

**GAP:** documentar workflow n8n (nodos, fuentes bancarias, transformaciones).

### PostgreSQL

| Aspecto | Detalle |
|---------|---------|
| Variable | `DATABASE_URL` |
| Cliente | `postgres` npm en `server/db/client.js` |
| SSL | `require` en prod si URL sin `sslmode=` |
| Schema | `server/db/schema.pg.sql` vía `initSchema()` |

### Railway (deploy)

| Aspecto | Detalle |
|---------|---------|
| Config | `railway.json` en la raíz, sin Dockerfile (builder por defecto de Railway) |
| Build | `bun install && bun run build` |
| Start | `bun run start` → `server/index.js` |
| Variables | `DATABASE_URL`, `ACCESS_TOKEN` (legacy), `PASSKEY_RP_ID`, `PASSKEY_RP_NAME`, `PASSKEY_ORIGIN`, `PASSKEY_BOOTSTRAP_SECRET`, `SESSION_MAX_AGE_SECONDS`, `NODE_ENV=production`, etc. |

Detalle del proceso en `docs/operations/deployment.md`.

## APIs internas (REST)

Todas bajo `/api/*`. Ver `docs/context/context.md` sección API.

Principales grupos:

- Gastos CRUD + sync-keys + duplicados
- Presupuesto por ciclo financiero (`GET /api/presupuesto/ciclos`, `GET/PUT /api/presupuesto/:ciclo`)
- Gastos por ciclo (`GET /api/gastos?ciclo=YYYY-MM`) con filtro calendario secundario combinable (`&mes=YYYY-MM`)
- Pagos de tarjeta (`GET /api/tarjeta/resumen`, `POST /api/tarjeta/pagar`) — totales derivados y pago atómico para Edwards/BICE
- Fondo de tarjetas (`GET /api/tarjeta/fondo`, `POST /api/tarjeta/fondo/aportes`, `POST /api/tarjeta/fondo/retiros`, `PUT /api/tarjeta/fondo/saldo`, `DELETE /api/tarjeta/fondo/movimientos/:id`) — fondo común manual por moneda; `pagar` descuenta automáticamente
- Abonos a la tarjeta (`GET/POST /api/tarjeta/abonos`, `DELETE /api/tarjeta/abonos/:id`) — depósitos directos en el banco por tarjeta y moneda; bajan la deuda mostrada y se aplican después con `pagar` (`origen: 'abonos'`)
- Reserva de tarjeta legacy (`GET/PUT /api/reserva-tarjeta`) — LEGACY, ya no usado por la UI; se conserva por el dato histórico
- Reservas de ahorro F6 (`GET/POST /api/reservas`, `PATCH /api/reservas/:id`, `GET/POST /api/reservas/:id/saldos`) — bolsillos externos (Mercado Pago); UI en `/fondos` además del agente. `POST /:id/saldos` (`{ monto, fecha }`) es el camino manual — registra con `origen='manual'`, usando la misma `registrarSaldo()` que ya usaba el agente con `origen='foto_agente'`. La respuesta (y cada fila de `GET /:id/saldos`) incluye `retiros`/`crecimiento`: el desglose de cuánto de la diferencia fueron gastos de la categoría vinculada vs rendimiento estimado
- Ingresos reales (`/api/ingresos/*`, DEC-020): `GET /?ciclo&estado`, `POST /` (manual, siempre confirmado), `PATCH/DELETE /:id`, `GET /pendientes`, `POST /:id/confirmar`, `POST /:id/descartar`, `GET /resumen?ciclo` (previsto vs real por fuente y totales; lo usa el Dashboard), `GET /similares`, `GET/POST /fuentes`, `PATCH /fuentes/:id` (catálogo). UI en `/ingresos`. Lo que registran el agente (`origen='chat'`) y el MCP (`origen='mcp'`) queda `pendiente` hasta que se aprueba; separado de `presupuesto_ingreso` (previsión, se reescribe cada PUT). Detalle en `docs/context/context.md` ("API — Ingresos")
- Clases particulares (`/api/clases/*`: alumnos, clases, `DELETE /:id` para eliminar una clase sin cobrar, `analisis` (clases dictadas para el dashboard `/clases/analisis`), `resumen`, `pagos`, `DELETE /pagos/:id` para deshacer). Es la UI de `/clases`, detrás del gate global. Detalle en `docs/context/context.md` ("API — Clases particulares") y modelo en `data_model_context.md`. `POST /pagos` crea el pago y un `ingreso` con `origen='clases'` en la misma transacción (confirmados; por MCP quedan por confirmar y se aprueban con `POST /pagos/:id/confirmar` o desde `/ingresos`). `PATCH/DELETE /api/ingresos/:id` sobre ese ingreso responden 409
- Aportes a fondos de ahorro sin vincular (`GET/POST /api/fondos-ahorro/:nombre/movimientos`) — log informativo de cada "+ Aportar" manual en el Dashboard/`/fondos`; no reemplaza `presupuesto_fondo.acumulado`, que sigue siendo el saldo autoritativo
- Viajes (`GET/POST /api/viajes`, `PATCH/DELETE /api/viajes/:id`, `POST /api/viajes/:id/asignar`, `POST /api/viajes/desasignar`) — DEC-024. `GET` devuelve cada viaje con `total_gastos` y `n_gastos`. `POST/PATCH` (`{ nombre, emoji?, fecha_desde, fecha_hasta, presupuesto?, estado?, nota? }`; `estado` ∈ `planificado|en_curso|cerrado`, fechas YYYY-MM-DD con `fecha_hasta >= fecha_desde`). `asignar`/`desasignar` (`{ gasto_ids }`, acepta id o `sync_key`) en una transacción: asignar escribe la categoría sugerida (ALE/VIAJES) como `presupuesto_manual` solo donde era NULL (`sugerir_categoria: false` solo etiqueta, para viajes pasados); desasignar la limpia solo si sigue siendo la sugerencia. `DELETE` libera los gastos (`viaje_id = NULL`). `PATCH /api/gastos/:id` también acepta `viaje_id` (campo plano, sin sugerencia: la UI la calcula)
- `PUT /api/viajes/:id/sugerencias/descartadas` (`{ gasto_ids: string[], activo: boolean }`): agrega (`true`) o retira (`false`) IDs del descarte de sugerencias del viaje. Devuelve el viaje con `sugerencias_descartadas`; idempotente, sin modificar gastos. `400` sin IDs o booleano válido; `404` si no existe el viaje.
- FGP — Fondo Gastos Previstos (`GET/POST /api/fgp/movimientos`, `DELETE /api/fgp/movimientos/:id`, `POST /api/fgp/traspasos`) — libro de lo no derivable del FGP (DEC-016). `POST /movimientos` (`{ tipo: 'cobertura'|'deficit'|'ajuste', ciclo, monto, fecha?, origen?, fondo_nombre?, nota? }`; `fondo_nombre` solo en cobertura y además inserta un `ajuste` negativo en `fondo_ahorro_movimiento`). `POST /traspasos` (`{ gasto_ids, modo: 'mover'|'marcar' }`): `mover` crea un único aporte CLP en `fondo_tarjeta_movimiento` por el total (`montoDelCiclo` de cada gasto, solo bancos Edwards/BICE) y una fila `traspaso_tc` por gasto; `marcar` solo deja la fila. Omite (y lo informa en `omitidos`) ids inexistentes o ya movidos. `GET /api/fgp/standby` devuelve los `gasto_id` en standby y `PUT /api/fgp/standby` (`{ gasto_ids, activo }`, idempotente; `activo` debe ser booleano) los pone o saca (DEC-022); un traspaso del gasto lo saca solo. `DELETE` de un traspaso real borra su aporte de tarjeta (el lote completo vuelve a pendiente); el de una cobertura desde fondo borra su salida del fondo
- Catálogos CRUD
- Reglas de mapeo CRUD + test
- Autenticación (`/api/auth/*`) — ver detalle abajo

### Pagos de tarjetas (F5)

Limitada a Edwards y BICE; CLP y USD se calculan y validan por separado. Todos los endpoints
quedan detrás del gate global normal.

| Endpoint | Payload | Efecto |
|----------|---------|--------|
| `GET /api/tarjeta/resumen` | — | Totales globales/por banco y desglose por categoría derivados de gastos no pagados/no descartados |
| `POST /api/tarjeta/pagar` | `{ banco, moneda, total_pagado, gasto_ids, tipo_cambio?, origen? }` | Verifica banco, moneda, IDs y total y marca `pagado=true`, todo atómicamente. `origen` (default `fondo`; `desde_fondo: false` sigue valiendo como alias de `directo`): `fondo` registra un movimiento `pago` (−total) en `fondo_tarjeta_movimiento`; `directo` (plata pagada en el banco sin registro previo, CLP o USD) solo marca pagado, sin tocar el fondo ni exigir tipo de cambio; `abonos` consume abonos ya registrados del mismo banco y moneda (inserta una `aplicacion` negativa en `tarjeta_abono`; 409 con `abono_disponible` si el saldo no alcanza). Origen desconocido → 400 |
| `GET /api/tarjeta/abonos` | — | `{ saldos: { Edwards: { CLP, USD }, BICE: { CLP, USD } }, movimientos: [últimos 50] }` (saldo = abonos − aplicaciones) |
| `POST /api/tarjeta/abonos` | `{ banco, moneda, monto > 0, fecha?, nota? }` | Registra un abono (ej. 170 USD depositados en el banco). No toca el fondo ni marca gastos |
| `DELETE /api/tarjeta/abonos/:id` | — | Borra un abono; 409 si es una `aplicacion` o si ya se aplicó parte a movimientos pagados (el saldo quedaría negativo) |
| `GET /api/tarjeta/fondo` | — | `{ saldos: { CLP, USD }, movimientos: [últimos 50] }` |
| `POST /api/tarjeta/fondo/aportes` | `{ moneda, monto > 0, fecha?, nota? }` | Registra un aporte manual |
| `POST /api/tarjeta/fondo/retiros` | `{ moneda, monto > 0, fecha?, nota? }` | Registra un retiro (monto negativo); 400 si supera el saldo (DEC-028) |
| `PUT /api/tarjeta/fondo/saldo` | `{ moneda, saldo }` | Lleva el saldo a un valor absoluto registrando la diferencia como `ajuste` |
| `DELETE /api/tarjeta/fondo/movimientos/:id` | — | Borra un aporte/ajuste; 409 si es un `pago` |

Los descuadres responden `409` con `total_calculado` y `diferencia`, sin cambios parciales.
CLP se compara en pesos enteros y USD en centavos. `split` es CLP y no reduce la deuda de la
tarjeta; solo modifica `por_cobrar` y el impacto presupuestario.

### Autenticación (`/api/auth/*`)

Router independiente (`server/routes/auth.js`), montado antes del gate global — cada endpoint
aplica su propio control (bootstrap secret, sesión, o público sin secretos).

| Endpoint | Gate | Descripción |
|----------|------|-------------|
| `GET /api/auth/status` | público | `{ authenticated, passkeyConfigured, bootstrapRequired }` |
| `POST /api/auth/passkey/register/options` | bootstrap secret (0 passkeys) o sesión | Inicia registro (bootstrap o passkey adicional) |
| `POST /api/auth/passkey/register/verify` | ídem | Verifica y persiste la credencial; crea sesión si fue bootstrap |
| `POST /api/auth/passkey/login/options` | público | `409` si no hay passkeys; si no, opciones de login (discoverable) |
| `POST /api/auth/passkey/login/verify` | público | Verifica la firma, crea sesión |
| `POST /api/auth/logout` | — | Revoca la sesión actual (no-op seguro si no hay sesión) |
| `GET /api/auth/passkeys` | sesión | Lista sin exponer `credential_id`/`public_key` |
| `DELETE /api/auth/passkeys/:id` | sesión | Bloquea si quedaría 0 passkeys (`400`) |

Una vez registrada la primera passkey, `PASSKEY_BOOTSTRAP_SECRET` deja de aceptarse por
completo (ni siquiera devuelve `409` distinguible — sin sesión, es `401` genérico). Rate
limiting en memoria por IP (ver `docs/architecture/architecture.md` → Riesgos).

## Webhooks entrantes

### `POST /api/ingesta` (n8n → app)

n8n empuja mensajes de Gmail (banco Edwards, notificaciones de compra) directo al servidor,
sin pasar por el cliente. Reemplaza para este flujo el patrón anterior de "browser llama al
webhook n8n" (que sigue existiendo para `useSyncN8n.js`, sin cambios).

| Aspecto | Detalle |
|---------|---------|
| Dirección | n8n (Gmail trigger) → servidor |
| Auth | Header `Authorization: Bearer <INGESTA_TOKEN>` — token dedicado, no passkey ni `ACCESS_TOKEN`. Ver `server/ingesta.js`, `server/auth.js` |
| Payload | El recurso de mensaje de Gmail tal cual (o array de varios) — `id`, `snippet`, `From`, `Subject`, `internalDate`, etc. También acepta el mensaje envuelto en `{ json: {...} }` (forma natural del modo "Using Fields Below" del nodo HTTP Request de n8n) — se desenvuelve en el servidor |
| Idempotencia | `id` del mensaje de Gmail = `gastos.fuente_id` (único); reintentos no duplican |
| Resultado | Gasto con `estado='pendiente'` (o `'error_parseo'` si nada logra extraer los campos) — nunca se confirma automáticamente, queda en la bandeja de `/bandeja` y `/log` |
| Clasificación | Solo si quedó `pendiente`: memoria `comercio_mapeo` → clasificador del agente (`server/ingesta/agente.js`, mismo `OPENAI_MODEL`) → Groq `clasificarGasto` si el agente no está, falla o devuelve vacío → sin tipos si tampoco hay Groq. Grupo/subcategoría no se guardan: salen de `tipos` + `contexto` vía `src/utils/mapeo.js`. El prompt del agente incluye ese mapeo |
| Implementación | `server/ingesta.js` (endpoint) + `server/ingesta/parseEdwardsCompra.js` (parser determinista) + `server/ingesta/agente.js` (clasificación) + `server/ingesta/groq.js` (extracción y clasificación de respaldo) |
| Timeout n8n | El nodo HTTP conviene dejarlo en ~30s: la clasificación del agente tiene tope de 15s y, si falla, puede seguir Groq |

Contrato que n8n debe postear (el workflow en sí — trigger de Gmail, filtros, reintentos — no vive en este repo):

- `POST https://tomas-gastos-app.venturanalytic.com/api/ingesta`
- Header `Authorization: Bearer <INGESTA_TOKEN>`
- Body: mensaje de Gmail con `id`, `snippet`, `From`, `Subject`, `internalDate`, o ese objeto envuelto en `{ json: {...} }`, o un array de varios
- Filtro de compras: el formato firme es Edwards, asunto `Compra con Tarjeta de Crédito`, remitente con `bancoedwards.cl`

**GAP:** solo se confirmó el formato de `Subject: "Compra con Tarjeta de Crédito"` de
Edwards; otros asuntos (pagos, abonos, alertas) caen en `error_parseo` hasta agregar su patrón.
**GAP:** el workflow de n8n en sí (Gmail trigger, filtros, reintentos) no vive en este repo.

### `POST /api/ingesta/telefono` (atajo iOS → app)

Misma auth, misma clasificación y misma bandeja que `/api/ingesta`. El teléfono no manda un mail: manda el comercio y el monto que extrajo un modelo on-device de una notificación de compra BICE. El banco queda fijo en `BICE`. La fecha es el día de la llamada en `America/Santiago`.

| Aspecto | Detalle |
|---------|---------|
| Dirección | Atajo de iOS → servidor |
| Auth | Header `Authorization: Bearer <INGESTA_TOKEN>` — el mismo token que el mail |
| Payload | `{ "data": { "comercio", "monto" } }`. `data` puede ser ese objeto o el JSON en texto (lo que devuelve el modelo del atajo). También se aceptan `comercio` y `monto` en la raíz |
| Monto | Número o texto CLP (`4500`, `"4.500"`, `"$4.500"`). No es USD |
| Idempotencia | `fuente_id` = `telefono:BICE:{fecha}:{comercio normalizado}:{monto}`. La misma compra el mismo día no se inserta dos veces. Dos compras distintas del mismo comercio, monto y día tampoco: la segunda responde `duplicado: true` |
| Resultado | Gasto `estado='pendiente'`, `origen='telefono'`, `banco='BICE'`. Nunca se confirma solo. Si faltan comercio o monto, `400` y no se inserta nada |
| Clasificación | La misma cascada: memoria → agente → Groq → sin tipos |

### `POST /api/agente/chat` (browser → app, F3)

A diferencia de `/api/ingesta`, esto es una sesión interactiva de browser autenticada por el
gate global normal (sesión passkey o `ACCESS_TOKEN`), no un webhook con token propio.

| Aspecto | Detalle |
|---------|---------|
| Dirección | Browser (`/agente`, `useChat` de `@ai-sdk/react`) → servidor |
| Auth | Gate global (misma sesión que el resto de `/api/*` protegido) |
| Payload | `{ messages: UIMessage[] }` — historial de chat en formato AI SDK. Cada mensaje puede traer `parts` de tipo `file` (imágenes, como data URL) además de `text` — el frontend permite adjuntar varias fotos en un mismo envío |
| Respuesta | Stream `UIMessageStreamResponse` (`text/event-stream`) vía `streamText().toUIMessageStreamResponse()` |
| Tools | `buscar_comercio` (consulta `comercio_mapeo`), `crear_gasto` (inserta vía `crearGastoPendiente` salvo duplicado: `buscarSimilares` bloquea el insert y pide `ignorar_duplicado` si el usuario insiste), `buscar_gastos_pendientes` (lista `pendiente`/`error_parseo` con filtros banco/estado/tipos y offset), `resumir_bandeja` (conteos agregados de la bandeja), `editar_gasto` (corrige campos — sin `estado` en su schema, chequeo server-side de que siga pendiente; con `viaje` en `campos` asigna/quita el viaje vía `asignarGastosAViaje`/`desasignarGastos`), `listar_viajes` / `resumen_viaje` (lectura, mismos datos que las tools MCP), `crear_viaje` / `cambiar_estado_viaje` (escritura directa tras confirmación del usuario en el chat, DEC-025; `crear_gasto` acepta `viaje` por nombre y si no, autodetecta el viaje en curso), `resumen_ciclo` / `buscar_gastos` (solo lectura del ciclo: semáforos y búsqueda por motivo/grupo), `listar_reservas` / `crear_reserva` / `editar_reserva` / `listar_saldos_reserva` / `registrar_saldos_reserva` (bolsillos F6: catálogo + saldos; `crear_reserva` valida grupo/subcategoría contra catálogo y no crea `presupuesto_fondo`) |
| Resultado | Gasto con `estado='pendiente'`, `origen='chat'` — crear y editar nunca confirman automáticamente, se revisan en `/bandeja` (embebida también en `/agente`). Consultas de ciclo no escriben. |
| Implementación | `server/agente.js` + `server/duplicados.js` (`buscarSimilares`) + `server/consultas/ciclo.js` + `server/presupuesto/leer.js` + `server/catalogos.js` + `server/comercios.js` + `server/gastos/crear.js` + `server/gastos/actualizar.js` + `server/gastos/pendientes.js` + `server/gastos/serializacion.js` |
| Modelo default | `gpt-5.6-luna` (familia GPT-5.6, variante más rápida/económica — function calling + streaming + visión, 1M de contexto), configurable vía `OPENAI_MODEL`. Si se cambia el modelo, verificar que siga soportando input de imágenes |
| Imágenes | El usuario puede adjuntar una o más fotos de boletas/vouchers en el mismo mensaje. `convertToModelMessages` las pasa al modelo sin transformación adicional — la conversión a `FileUIPart`/data URL ocurre en el cliente (`src/pages/AgentePage.jsx`). El prompt instruye a tratar cada imagen como un gasto potencialmente distinto y a preguntar (no asumir) si el monto de una foto no se lee con claridad |

`POST /api/agente/transcribir` — transcribe una nota de voz grabada en el navegador
(`MediaRecorder`, botón de micrófono en `AgenteChat.jsx`) vía Groq Whisper
(`server/agente/transcripcion.js`). Recibe `multipart/form-data` con el campo `audio` (límite de
20MB vía `hono/body-limit`), devuelve `{ texto }`. El texto se trata en el cliente exactamente
como si el usuario lo hubiera escrito: llena el input del chat, **no se envía solo** — el usuario
lo revisa/edita y aprieta "Enviar". A diferencia de la clasificación best-effort de
`server/ingesta/groq.js`, acá un fallo se propaga como error explícito (503 sin `GROQ_API_KEY`,
502 si Groq falla) porque el usuario está esperando activamente el resultado. Requiere
`GROQ_API_KEY` (la misma que clasificación); modelo configurable vía `GROQ_WHISPER_MODEL`
(default `whisper-large-v3-turbo`).

## Servidor MCP remoto (`/mcp`)

Servidor MCP para agentes externos (Claude, ChatGPT, el agente que sincroniza el calendario,
etc.). Corre en el mismo proceso Hono, como capa fina sobre funciones que ya usa la app. Hay dos
grupos de tools:
- **Gastos:** solo lectura, salvo `crear_gasto`, que deja el gasto **pendiente** en la bandeja
  (DEC-017).
- **Clases particulares:** crean y cambian estados, pero no borran ni deshacen nada (DEC-019).
- **Ingresos:** `registrar_ingreso` y `resumen_ingresos` (DEC-020).

**Regla común: ninguna escritura del MCP queda confirmada.** Los gastos quedan `pendiente` en la
bandeja, y los ingresos y los pagos de clases quedan `pendiente` / por confirmar en `/ingresos`.
Un humano aprueba o descarta. No hay tools para aprobar, editar ni borrar.

| Aspecto | Detalle |
|---------|---------|
| URL de producción | `https://tomas-gastos-app.venturanalytic.com/mcp` |
| Path | `POST /mcp`. `GET` y `DELETE` responden `405` porque es stateless, sin SSE ni sesiones |
| Transporte | MCP Streamable HTTP (`@modelcontextprotocol/sdk`, `WebStandardStreamableHTTPServerTransport`), respuesta JSON |
| Auth | `Authorization: Bearer <MCP_TOKEN>`, con comparación timing-safe. Es un token propio, distinto de `INGESTA_TOKEN` y `ACCESS_TOKEN`. Sin `MCP_TOKEN` o sin el Bearer correcto responde `401` siempre, también en dev. Se monta antes del gate global y queda exento de él, igual que `/api/ingesta` |
| Tools de gastos (6) | `crear_gasto` (la única escritura de gastos; `viaje` opcional por nombre), `buscar_gastos` y `resumir_gastos` (filtro `viaje` por nombre; `resumir_gastos` acepta `agrupar_por: viaje`, con el nombre como clave y `(sin viaje)` para el resto), `comparar_periodos`, `resumen_presupuesto`, `listar_catalogos` |
| Tools de viajes (4) | Lectura: `listar_viajes` (por viaje: total, `gasto_antes`/`gasto_durante`, `dias`, `por_dia`, `pct_ale`, `usd_sin_convertir`), `resumen_viaje` (`{ viaje }` → total, `restante` vs presupuesto, antes/durante, `por_dia_durante`, `por_grupo` con subcategorías y %, `pendientes_revision`, `mayores_gastos` top 5). Escritura directa (DEC-025): `crear_viaje` (`{ nombre, fecha_desde, fecha_hasta, estado?: planificado\|en_curso, presupuesto?, emoji?, nota? }`; `code: conflicto` si el nombre ya existe) y `cambiar_estado_viaje` (`{ viaje, estado }`, idempotente). Ambas devuelven `meta.aviso` si quedan dos viajes en curso con fechas cruzadas (la autodetección se apaga) |
| Tools de clases (10) | Lectura: `listar_alumnos`, `buscar_clases`, `resumen_clases`. Escritura: `crear_alumno`, `agendar_clase`, `mover_clase`, `marcar_dictada`, `marcar_cobro` (pide la plata o la desmarca; no crea ingreso, DEC-027), `cancelar_clase`, `registrar_pago` (deja el pago y el `ingreso` "Clases particulares" **por confirmar**; las clases no pasan a pagadas hasta que se aprueba) |
| Tools de ingresos (2) | `registrar_ingreso` (escritura: queda `pendiente`, `origen='mcp'`) y `resumen_ingresos` (lectura) |
| Tools de propuestas (10) | `proponer_cambio_gastos`, `_viajes`, `_ingresos`, `_clases`, `_presupuesto`, `_configuracion`, `_fondos`, `_tarjeta`: entrada `{ accion, datos, motivo? }`; la descripción de cada tool lista sus acciones y el `datos` de cada una. Más `listar_propuestas` (`{ estado?, limite? }`) y `consultar` (`{ recurso, ciclo?, estado?, id?, nombre? }`, solo lectura, ver abajo) |
| No hay | Tools para aprobar, rechazar o ejecutar directo una propuesta; para crear gastos, ingresos o pagos ya confirmados; para aprobar, descartar o confirmar ingresos y pagos de clases; para tocar passkeys, auth o la ingesta; ni SQL libre. Las edición/eliminación existen solo como propuesta. No llama a Groq ni a OpenAI |
| Implementación | `server/mcp/index.js` (transporte y auth), `server/mcp/tools.js` (schemas, descripciones y handlers de gastos), `server/mcp/toolsClases.js` (tools de clases), `server/mcp/toolsPropuestas.js` y `server/mcp/acciones.js` (propuestas y `consultar`), `server/propuestas.js` (dominio de propuestas y `/api/propuestas`), `server/internas.js` (llamadas internas), `server/mcp/errores.js` (`ErrorTool`), `server/consultas/gastos.js` (búsqueda y agregación por fechas), `server/clases/clases.js` (dominio de clases) |

### Propuestas de cambio (DEC-030)

Cada `proponer_cambio_*` valida `datos` con Zod, lee el estado actual (para el antes/después y para
validar contra los catálogos), arma una petición a la API de la app y la guarda en `propuesta` como
`pendiente`. Responde `{ lote, estado: "pendiente", propuestas: [{ id, riesgo, titulo }], mensaje }`.
Decir "ya se hizo" es un error: lo único cierto es que quedó esperando aprobación. Errores comunes:
`validacion` (datos mal formados, banco o tipo que no existe, fecha futura, o una edición que deja todo
igual), `no_encontrado` (el gasto, viaje, ingreso, etc. no existe) y `conflicto` (por ejemplo editar un
ingreso de pago de clases).

| Tool | Acciones (`accion`) | Riesgo |
|------|---------------------|--------|
| `proponer_cambio_gastos` | `editar` (campos o motivo), `confirmar` (`ids`, una propuesta por gasto), `eliminar` (`ids`), `no_duplicado` | edición / eliminación |
| `proponer_cambio_viajes` | `editar` (también renombrar), `eliminar`, `asignar_gastos`, `quitar_gastos` | edición / eliminación |
| `proponer_cambio_ingresos` | `editar`, `eliminar`, `crear_fuente`, `editar_fuente` | dinero / eliminación / edición |
| `proponer_cambio_clases` | `editar_alumno`, `crear_familia`, `editar_familia`, `eliminar_familia`, `eliminar_clase`, `deshacer_pago` | edición / eliminación / dinero |
| `proponer_cambio_presupuesto` | `editar` (montos de categorías, ingresos previstos y fondos de un ciclo; con guardia), `copiar_ciclo_anterior` | edición / eliminación |
| `proponer_cambio_configuracion` | `catalogo_crear`, `catalogo_renombrar`, `catalogo_eliminar`, `regla_crear`, `regla_editar`, `regla_eliminar`, `olvidar_comercio` | edición / eliminación |
| `proponer_cambio_fondos` | `reserva_crear`, `reserva_editar`, `reserva_saldo`, `ahorro_movimiento`, `fgp_movimiento`, `fgp_borrar_movimiento`, `fgp_traspaso`, `fgp_standby` | edición / dinero / eliminación |
| `proponer_cambio_tarjeta` | `pagar` (`origen` fondo, directo o abonos), `abono`, `borrar_abono`, `fondo_aporte`, `fondo_retiro`, `fondo_saldo`, `fondo_borrar_movimiento`, `ciclo` | dinero / eliminación / edición |

**`consultar`** devuelve lo que la UI muestra y las otras tools de lectura no. `recurso` ∈ `presupuesto`
(necesita `ciclo`), `presupuesto_ciclos`, `catalogo_grupos` (con ids y subcategorías), `catalogo_tipos`,
`catalogo_bancos`, `catalogo_contextos`, `reglas_mapeo`, `comercios`, `duplicados` (necesita `ciclo`),
`ingresos` (`ciclo?`, `estado?`), `ingresos_pendientes`, `fuentes_ingreso`, `clases_pagos`, `familias`,
`reservas`, `saldos_reserva` (necesita `id`), `ahorro_movimientos` (`nombre?`), `tarjeta_resumen`,
`tarjeta_fondo`, `tarjeta_abonos`, `tarjeta_ciclos`, `fgp_movimientos` y `fgp_standby`. Solo GET, sobre
una lista fija de rutas; las listas de más de 200 filas se cortan y `meta.cortado` lo indica.

**Aprobación (`/api/propuestas`, solo desde la app):** `GET /?estado` (por defecto `pendiente` y
`error`), `GET /contador` → `{ pendientes }`, `POST /:id/aprobar`, `POST /:id/rechazar`. Aprobar
ejecuta `peticion` con una llamada interna (`server/internas.js`) por el mismo endpoint que usa la UI;
antes verifica la lista blanca y, si hay `guardia`, que el dato no haya cambiado. Respuestas: `200` con
la propuesta, `404` si no existe, `409` si ya no está pendiente o si el endpoint falló (la propuesta
queda en `error` con el motivo y se puede reintentar).

**Lista blanca (`ESCRITURAS_PERMITIDAS`):** gastos (`PATCH`/`DELETE /:id`, `duplicados/excluir`),
ingresos (`PATCH`/`DELETE /:id`, fuentes), viajes (`PATCH`/`DELETE /:id`, `asignar`, `desasignar`),
clases (alumnos, familias, `DELETE /:id`, `DELETE /pagos/:id`), presupuesto (`PUT /:ciclo`,
`copiar-anterior`), catálogos, reglas de mapeo, comercios, reservas, fondos de ahorro, FGP y tarjeta
(ciclos, fondo, abonos, `pagar`). Fuera: `/api/auth/*`, `/api/ingesta`, `/api/propuestas`, `/api/datos`,
aprobar o descartar ingresos, confirmar pagos de clases, y las altas ya confirmadas de ingresos.

**`crear_gasto` y la bandeja:** usa el mismo insert que el chat de `/agente`
(`ejecutarCrearGasto` → `crearGastoPendiente`), con `origen='mcp'`, `estado='pendiente'` y
`es_manual=false`. Nunca confirma un gasto. La bandeja no filtra por origen, así que el gasto
aparece en `/bandeja` y `/log` y se aprueba con el mismo `PATCH` humano. `banco` tiene que ser un
nombre de `catalogo_banco` (se compara sin distinguir mayúsculas y se guarda el nombre canónico).
Si no lo es, la tool responde error con la lista de bancos y no inserta. Los `tipos` y el
`contexto` que no estén en el catálogo se descartan. Si no se mandan, se completan con la memoria
de comercios, y si el comercio no está en memoria el gasto entra sin tipos. Si `buscarSimilares`
encuentra candidatos y `ignorar_duplicado` es false, no inserta y responde `code: "duplicado"`
con esos candidatos. `viaje` (opcional) es el nombre de un viaje de `listar_viajes` (match exacto o
parcial único, sin mayúsculas); si no existe o es ambiguo responde `validacion` con la lista. Sin
`viaje`, `crearGastoPendiente` asigna el único viaje `en_curso` que cubra la fecha, si lo hay
(DEC-024). La respuesta incluye `data.viaje_id`.

**Respuesta de toda tool**: `{ "ok": true, "data": ..., "meta": ... }` o
`{ "ok": false, "error": "...", "code": "validacion|no_autorizado|duplicado|no_encontrado|conflicto|interno" }`.
La respuesta `duplicado` trae además `data.candidatos`. `conflicto` aparece en las tools de clases
cuando una transición no está permitida: mover una clase dictada o pagada, cancelar una pagada,
pagar una no dictada o ya pagada, o agendar dos veces la misma clase (en ese caso trae
`data.clase_id`). El input se valida en el servidor antes de
tocar la DB, y los objetos son estrictos: un campo extra como `estado` o `grupo` da `validacion`.

**Montos:** `monto` es el cargo nominal en CLP. `monto_ciclo` es `montoDelCiclo()`, o sea el
impacto en el sobre del ciclo (resta el split y vale 0 si lo financió un fondo).
`resumir_gastos` y `comparar_periodos` incluyen lo mismo que el gastado del dashboard: sin
descartados, sin `en_presupuesto=false` y sin USD puro. Los confirmados sin regla de mapeo
suman en el total con la clave `SIN MAPEO`. `cantidad` cuenta también las filas incluidas con
`monto_ciclo` 0. Los `porcentaje` van de 0 a 100, con un decimal.

**Fechas:** las calcula el agente consumidor en YYYY-MM-DD con la fecha local del servidor.
"Este mes" presupuestario es el ciclo YYYY-MM, que va del 29 del mes anterior al 28 del mes
nominal. El servidor corre en hora de Chile (`America/Santiago`), ver `docs/operations/env-vars.md`.

### Tools de clases particulares

Modelo y reglas en `docs/context/data_model_context.md` (sección "Clases particulares"). Todas
devuelven las clases con: `id`, `alumno_id`, `alumno`, `fecha`, `hora_inicio`, `duracion_minutos`,
`horas`, `modalidad`, `precio_hora`, `monto`, `estado`, `dictada`, `cobro`, `pago_id`, `nota`,
`notion_status` y `updated_at`.

| Tool | Input | Efecto |
|------|-------|--------|
| `listar_alumnos` | `incluir_inactivos?` (default true) | Nombre, precio por hora, activo y familia (`familia_id`, `familia`, `apoderado_nombre`, `apoderado_telefono`) |
| `buscar_clases` | `alumno?` (parte del nombre), `alumno_id?`, `familia_id?`, `desde?`, `hasta?`, `estado?`, `cobro?`, `actualizada_desde?` (ISO 8601), `limite` 1–100 (default 50), `offset` | Clases ordenadas por fecha y hora. `meta.truncado`. `actualizada_desde` sirve para sincronizar un calendario: incluye las canceladas |
| `resumen_clases` | `desde?`, `hasta?` (default: el mes calendario actual) | Horas, clases y monto dictado, y horas programadas (por fecha de la clase); `cobrado` (por fecha del pago: plata que entró en el rango, no el ciclo del ingreso ni el estado `cobrado`); `deuda_total`, `deuda_sin_pedir`, `deuda_ya_cobrado`, `deuda_por_alumno` (`deuda`, `sin_pedir`, `ya_cobrado`, `desde` = clase impaga más vieja, `clases`) y `deuda_por_familia` (por cuenta de cobro, con apoderado, teléfono y detalle por hermano). La deuda es dictada y sin pagar (`pendiente` o `cobrado`); no depende del rango |
| `crear_alumno` | `nombre`, `precio_hora?` (default 25000) | Si el nombre existe (sin distinguir mayúsculas) devuelve ese alumno con `meta.existente=true`, sin cambiar su precio; si estaba inactivo, lo reactiva |
| `agendar_clase` | `alumno` o `alumno_id`, `fecha`, `hora` (HH:MM), `horas?` (múltiplo de 0,25; default 1), `modalidad?` (default presencial), `precio_hora?`, `nota?` | Crea la clase `programada`/`pendiente`. Sin precio usa el del alumno. Si ya hay una clase de ese alumno ese día a esa hora → `conflicto` |
| `mover_clase` | `clase_id` y al menos uno de `fecha`, `hora`, `horas`, `modalidad`, `precio_hora` | Solo si sigue `programada` + `pendiente`. Recalcula `monto` |
| `marcar_dictada` | `clase_id` | `programada` → `dictada`. No cobra |
| `marcar_cobro` | `clase_ids` (1–50), `cobro` (`cobrado` \| `pendiente`) | `pendiente` → `cobrado` o al revés. Solo dictadas, sin pago. No crea ingreso y siguen en la deuda (DEC-027) |
| `cancelar_clase` | `clase_id` | → `cancelada` (no se borra), si `cobro` es `pendiente` o `cobrado` y no hay pago por confirmar |
| `registrar_pago` | `clase_ids` (1–50), `fecha` (no futura), `monto?` (verificación) | En una transacción crea el `pago` (`estado='pendiente'`) y el `ingreso` con fuente "Clases particulares", la fecha del pago y `origen='clases'`, también `pendiente`, en el ciclo del **mes siguiente a las clases** (las de octubre son ingreso del ciclo de noviembre, aunque se paguen en octubre; DEC-021). Si las clases son de meses distintos crea un pago e ingreso por ciclo (`data.pagos` / `data.ingresos`; `pago` / `ingreso` = el primero). Las clases (mismo alumno o hermanos de una misma familia, todas `dictada` y sin pagar: `pendiente` o `cobrado`) **no pasan a pagadas** (una cobrada sigue cobrada) hasta que un humano lo confirma en `/ingresos`. Si `monto` no coincide con la suma → `validacion`; si alguna clase ya tiene un pago por confirmar → `conflicto`. En ambos casos no escribe nada |

**`registrar_pago`** `{ "clase_ids": [12, 15], "fecha": "2026-10-16", "monto": 50000 }`

```json
{ "ok": true, "data": {
  "pago": { "id": 4, "alumno_id": 1, "alumno": "Cristóbal Mena", "fecha": "2026-10-16", "monto": 50000,
            "estado": "pendiente", "ingreso_id": 31, "ciclo_financiero": "2026-11",
            "clases": [{ "id": 12, "fecha": "2026-10-01", "monto": 25000 }, { "id": 15, "fecha": "2026-10-08", "monto": 25000 }] },
  "ingreso": { "id": 31, "fecha": "2026-10-16", "ciclo_financiero": "2026-11", "fuente": "Clases particulares",
               "monto": 50000, "nota": "Cristóbal Mena: 2026-10-01, 2026-10-08", "origen": "clases", "estado": "pendiente" },
  "mensaje": "El pago quedó por confirmar en /ingresos. Las clases siguen sin pagarse hasta que se apruebe."
}, "meta": { "por_confirmar": true } }
```

### Tools de ingresos

Catálogo de fuentes y reglas en `docs/context/data_model_context.md` (sección `ingreso`).

| Tool | Input | Efecto |
|------|-------|--------|
| `registrar_ingreso` | `fuente` (del catálogo, sin distinguir mayúsculas), `monto` (entero CLP > 0), `fecha` (no futura), `nota?`, `fondo?` (solo con "Uso de fondos"), `ignorar_duplicado?` | Crea el ingreso `pendiente` con `origen='mcp'`: no cuenta como ingreso real hasta que se aprueba en `/ingresos`. Fuente fuera del catálogo → `validacion` con `data.fuentes_validas`. "Clases particulares" → `validacion` (se registra con `registrar_pago`). Posible duplicado (misma fuente, monto ±10 %, fecha ±5 días) → `code: "duplicado"` con `data.candidatos`, sin insertar |
| `resumen_ingresos` | `ciclo?` (YYYY-MM, default el actual) | Por fuente: `previsto`, `real` (confirmado), `por_aprobar`, `esperado` y `estado` (`llego` / `por_aprobar` / `pendiente` / `atrasado`); en Clases además `por_cobrar`, `por_confirmar`, `mes_clases` y `real_automatico` (el `real` de Clases ya lo incluye: las clases de ese mes ya cobradas sin un pago registrado, como las importadas de Notion, se asumen como ingreso solas; DEC-021). `totales` (`previsto`, `real`, `esperado`, `por_aprobar`, `fondos`) y la lista de `pendientes` |

**`registrar_ingreso`** `{ "fuente": "Proyectos propios", "monto": 300000, "fecha": "2026-10-14", "nota": "Landing cliente" }`

```json
{ "ok": true, "data": {
  "id": 1, "fecha": "2026-10-14", "ciclo_financiero": "2026-10", "fuente": "Proyectos propios",
  "monto": 300000, "nota": "Landing cliente", "origen": "mcp", "estado": "pendiente", "fondo": null,
  "mensaje": "Quedó pendiente de aprobación en /ingresos. Todavía no cuenta como ingreso real."
}, "meta": { "origen": "mcp" } }
```

**`cancelar_clase`** sobre una clase pagada:

```json
{ "ok": false, "error": "La clase 12 ya está pagada: no se puede cancelar", "code": "conflicto" }
```

### Ejemplos

Cada `tools/call` es un `POST /mcp` con
`Authorization: Bearer <MCP_TOKEN>`, `Content-Type: application/json` y
`Accept: application/json, text/event-stream`. El resultado viene en
`result.structuredContent`, y como texto JSON en `result.content[0].text`. Los montos de abajo
son ilustrativos.

```bash
curl -s -X POST https://tomas-gastos-app.venturanalytic.com/mcp \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"listar_catalogos","arguments":{}}}'
```

**`listar_catalogos`** `{}`

```json
{ "ok": true, "data": {
  "bancos": ["Edwards", "BICE", "TC Papa", "Otro", "Transferencia", "Efectivo"],
  "tipos": ["Comida", "Transporte", "Salud", "..."],
  "contextos": ["Familia", "Trabajo", "Amigos", "Personal", "Polola"],
  "grupos": [{ "nombre": "TRANSPORTE", "subcategorias": ["Mantención", "Tag"] }, "..."]
}, "meta": {} }
```

**`crear_gasto`** `{ "fecha": "2026-10-06", "motivo": "Sushi", "monto": 23500, "usd": 0, "banco": "edwards" }`

```json
{ "ok": true, "data": {
  "id": "3f6c…", "estado": "pendiente", "fecha": "2026-10-06", "motivo": "Sushi",
  "monto": 23500, "usd": 0, "banco": "Edwards", "tipos": [], "contexto": "",
  "ciclo_financiero": "2026-10",
  "mensaje": "Quedó en la bandeja (/bandeja) como pendiente, esperando aprobación humana. Todavía no está confirmado."
}, "meta": { "origen": "mcp", "tipos_descartados": [], "contexto_descartado": null } }
```

Banco inexistente (`"banco": "Cheque"`):

```json
{ "ok": false, "code": "validacion",
  "error": "banco \"Cheque\" no existe en el catálogo. Bancos válidos: Edwards, BICE, TC Papa, Otro, Transferencia, Efectivo" }
```

Posible duplicado:

```json
{ "ok": false, "code": "duplicado", "error": "No se creó: hay 1 posible(s) duplicado(s). …",
  "data": { "candidatos": [{ "id": "9965…", "fecha": "2026-10-05", "motivo": "SUSHI", "monto": 23500, "usd": 0, "banco": "Edwards", "estado": "confirmado" }] } }
```

**`buscar_gastos`** `{ "orden": "creado_desc", "limite": 2 }`

```json
{ "ok": true, "data": [
  { "id": "d241…", "fecha": "2026-10-03", "motivo": "Farmacia", "monto": 14050, "usd": 0, "monto_ciclo": 14050,
    "banco": "BICE", "estado": "confirmado", "origen": "telefono", "grupo": "SALUD", "subcategoria": "Farmacia" },
  { "id": "7a10…", "fecha": "2026-10-03", "motivo": "Uber", "monto": 6900, "usd": 0, "monto_ciclo": 6900,
    "banco": "Edwards", "estado": "pendiente", "origen": "mail", "grupo": "SIN CLASIFICAR", "subcategoria": "Por revisar" }
], "meta": { "total": 1037, "devueltos": 2, "offset": 0, "limite": 2, "truncado": true } }
```

**`resumir_gastos`** `{ "ciclo": "2026-09", "agrupar_por": "banco" }`

```json
{ "ok": true, "data": {
  "total_ciclo": 1500000, "total_nominal": 1480000, "cantidad": 60, "promedio": 25000, "minimo": 250, "maximo": 300000,
  "grupos": [
    { "clave": "Edwards", "total_ciclo": 900000, "cantidad": 35, "porcentaje": 60 },
    { "clave": "BICE", "total_ciclo": 600000, "cantidad": 25, "porcentaje": 40 }
  ]
}, "meta": { "agrupar_por": "banco", "grupos_totales": 2, "truncado": false } }
```

**`comparar_periodos`** `{}` (modo ciclos: compara el ciclo anterior con el actual)

```json
{ "ok": true, "data": {
  "a": { "etiqueta": "2026-09", "desde": "2026-08-29", "hasta": "2026-09-28", "total_ciclo": 1500000, "cantidad": 60 },
  "b": { "etiqueta": "2026-10", "desde": "2026-09-29", "hasta": "2026-10-28", "total_ciclo": 600000, "cantidad": 15 },
  "diferencia_absoluta": -900000, "diferencia_porcentual": -60,
  "desglose": [{ "clave": "TRANSPORTE", "total_a": 80000, "total_b": 50000, "diferencia": -30000 }, "..."]
}, "meta": { "modo": "ciclos", "filtro": {} } }
```

Modo rangos: `{ "modo": "rangos", "fecha_desde_a": "2026-09-01", "fecha_hasta_a": "2026-09-30", "fecha_desde_b": "2026-10-01", "fecha_hasta_b": "2026-10-31", "banco": "BICE" }`.

**`resumen_presupuesto`** `{}` (ciclo actual)

```json
{ "ok": true, "data": {
  "ciclo": "2026-10", "rango": { "desde": "2026-09-29", "hasta": "2026-10-28" }, "dia": 8, "duracion": 30,
  "ingresos": 1800000, "previsto": 2000000, "gastado": 600000, "restante": 1400000, "sin_clasificar": 0,
  "hay_presupuesto": true,
  "semaforos": [{ "grupo": "TRANSPORTE", "real": 50000, "previsto": 60000, "restante": 10000, "estado": "amarillo" }],
  "en_rojo": []
}, "meta": { "ciclo_default": true } }
```

Un ciclo sin `presupuesto_ciclo` devuelve `hay_presupuesto: false` y `previsto: 0`. El
`gastado` sigue siendo el real.

## AI / OCR

**Groq** (`server/ingesta/groq.js`, `server/agente/transcripcion.js`) — dos usos en la ingesta:
fallback de extracción de campos cuando el parser no reconoce el mail, y clasificación de
respaldo si el clasificador del agente no devuelve tipos/contexto (best-effort, nunca bloquea
la ingesta ni confirma un gasto por sí solo — ver invariante en `server/ingesta.js`). También
transcribe notas de voz del chat (`POST /api/agente/transcribir`, no best-effort: un fallo se
muestra al usuario). Variable `GROQ_API_KEY` (opcional — sin ella, la extracción queda en el
parser determinista y la clasificación, en el agente o sin tipos; el botón de nota de voz
responde 503).

**OpenAI** (`server/agente.js`, `server/ingesta/agente.js`) — dos usos del mismo modelo
(`OPENAI_MODEL`): el agente conversacional F3, con tool calling y streaming (DEC-011), y la
clasificación one-shot de un mail cuyo comercio no está en memoria (DEC-012). Esa clasificación
no abre chat, no streamea y no escribe: si falta la key, el modelo falla o devuelve vacío, la
ingesta sigue con Groq. Variable `OPENAI_API_KEY` (opcional — sin ella, `POST /api/agente/chat`
responde 503; la ingesta de mail no se corta).

La memoria de comercios (`comercio_mapeo`, ver `docs/context/data_model_context.md`) es la
primera etapa de la cascada, antes del agente y de Groq. En el mail: memoria → agente → Groq
→ sin clasificar.

## Email / pagos / bancos

Los datos bancarios llegan indirectamente vía n8n. GAP: detalle de conexiones bancarias en n8n.

## Credenciales requeridas

| Credencial | Dónde | Entorno |
|------------|-------|---------|
| `DATABASE_URL` | Railway / .env | Todos |
| `ACCESS_TOKEN` | Railway / .env | Producción (legacy, en paralelo — ver DEC-009) |
| `PASSKEY_RP_ID`, `PASSKEY_RP_NAME`, `PASSKEY_ORIGIN` | Railway / .env | Producción (dev usa defaults `localhost`) |
| `PASSKEY_BOOTSTRAP_SECRET` | Railway / .env | Todos (solo se usa mientras no exista ninguna passkey) |
| `VITE_N8N_WEBHOOK_URL` | .env (build time) | Dev + prod |
| `CORS_ORIGIN` | .env | Dev (default localhost:6001) |
| `INGESTA_TOKEN` | Railway / .env | Todos (requerida para que `POST /api/ingesta` acepte requests) |
| `GROQ_API_KEY` | Railway / .env | Todos (opcional — extracción y clasificación de respaldo en la ingesta, y transcripción de voz) |
| `GROQ_WHISPER_MODEL` | Railway / .env | Todos (opcional, default `whisper-large-v3-turbo`) |
| `OPENAI_API_KEY` | Railway / .env | Todos (opcional — sin ella, `/api/agente/chat` responde 503 y la ingesta clasifica con Groq o sin tipos) |
| `MCP_TOKEN` | Railway / .env | Todos (opcional — sin ella, `/mcp` responde 401 siempre) |

## Entornos

| Integración | Local | Producción |
|-------------|-------|------------|
| PostgreSQL | Local o remoto | PostgreSQL de Railway |
| n8n | Misma URL o instancia dev | Instancia prod (GAP) |
| Railway | N/A | Hosting de API + frontend estático (`railway.json`) |

## Gaps

- GAP: instancia n8n exacta y credenciales de workflows.
- GAP: monitoreo de salud del webhook n8n.
- GAP: `/mcp` no tiene rate limiting. Solo lo protege el Bearer, igual que `/api/ingesta`.
- GAP: propuestas (DEC-030) — un cliente MCP puede llenar `/aprobaciones` de propuestas sin tope ni
  limpieza: no hay límite por lote ni expiración, y las aprobadas o rechazadas se acumulan. El detalle
  antes/después no oculta montos con el modo privacidad. Solo el presupuesto tiene guardia contra
  cambios entre proponer y aprobar; las demás propuestas por campo se aplican sobre el dato vigente.
  Renombrar o borrar un elemento de un catálogo no actualiza los gastos ya guardados. Cambiar el
  `dia_pago` o el saldo del fondo TC no valida contra los pagos pendientes. `deshacer_pago` solo
  encuentra un pago entre los últimos 500, y `borrar_abono` / `fondo_borrar_movimiento` entre los
  últimos 50 movimientos (lo mismo que muestran `/api/tarjeta/abonos` y `/api/tarjeta/fondo`).
- GAP: `buscar_gastos` y `resumir_gastos` cargan todas las filas que pasan los filtros SQL y
  paginan o agregan en memoria, porque el filtro por grupo depende de `resolverCategoria`. Sin
  filtros eso es toda la tabla (~1000 filas hoy). Revisar si el volumen crece mucho.
