# Changelog

## Unreleased

- Historial de cambios en vez de aprobaciones: la IA (MCP y chat del agente) escribe directo, y todo lo que cambia en la app —hecho por ti o por la IA— queda en la nueva pantalla `/historial` con el antes y el después. Se puede deshacer una operación, un grupo entero (una llamada de la IA) o varias seleccionadas, y rehacer. Las tools `proponer_cambio_*` pasan a `cambiar_*` y `listar_propuestas` a `ver_historial`. `/aprobaciones` redirige a `/historial`. Lo que crea la IA también queda confirmado al tiro: gastos fuera de la bandeja (aprenden el comercio), ingresos y pagos de clases fuera de "por aprobar"; el agente del chat ahora puede corregir gastos ya confirmados. La bandeja queda para lo que llega por mail. Ver DEC-031.
- MCP: ahora puede proponer editar, renombrar, eliminar y mover plata (gastos, ingresos, viajes, clases, presupuesto, catálogos, reglas de mapeo, comercios, fondos, reservas, FGP y tarjetas) con 8 tools `proponer_cambio_*`, más `consultar` y `listar_propuestas` (22 → 32 tools). Nada se ejecuta: cada cambio queda en la nueva pantalla `/aprobaciones` con el antes y el después, y una persona lo aprueba o rechaza. Ver DEC-030.
- Fix: el chat del agente ya no se corta con "network error" en pedidos largos o masivos. Bun cerraba toda conexión con más de 10s sin enviar bytes (razonamiento o tools del agente, respuestas JSON de `/mcp`); ahora `idleTimeout` es 120s.
- Se retira el canal Telegram: endpoints `/api/agente/telegram/*`, avisos de gastos flacos desde la ingesta, migración `telegram_avisos` y variables `TELEGRAM_AGENTE_TOKEN` / `N8N_TELEGRAM_AVISO_URL`. Ver DEC-029.
- Fix: detección de duplicados menos ruidosa. Baja exige monto similar (antes proponía "Uber" y "Uber" de importes distintos), media usa ±1% sin el piso de $100 y, con el mismo banco, pide una palabra en común; los gastos en $0 ya no se agrupan entre sí, los grupos solo juntan gastos parecidos entre todos sus miembros y alta respeta los pares marcados "no es duplicado".
- Gastos de efectivo, transferencia o débito quedan marcados como pagados al crearlos, al cambiar el medio de pago y en los que ya estaban cargados.
- Viajes: descartar posibles gastos individualmente o todos, con persistencia por viaje y opción para volver a mostrarlos, sin alterar gastos ni presupuesto.

- Fix: el FGP solo propone mover al fondo TC los gastos confirmados e impagos del ciclo financiero actual; excluye ciclos ya cerrados y cargos ya pagados también en la API.
- Navegación reorganizada por tarea: grupos para el día, planificación y análisis en desktop; barra mobile con acceso rápido para registrar gastos, bandeja priorizada y menú de secciones secundarias.
- Vista `/agente`: layout en dos columnas (chat a la izquierda, bandeja a la derecha en desktop; en móvil el chat queda arriba).
- Agente conversacional: triage de bandeja (`resumir_bandeja`, filtros/offset), consultas de solo lectura del ciclo (`resumen_ciclo`, `buscar_gastos`) y aviso server-side de duplicados al crear un gasto (`buscarSimilares` + `ignorar_duplicado`). El agente sigue sin confirmar gastos.
- Nueva página `/log`: log de últimos gastos ingresados (todos los meses, ordenado por `created_at`), con resaltado de gastos nuevos desde la última visita y edición/borrado inline. Acceso desde botón "Log" en `/gastos`.
- Fix: `useGastosLocales.agregar()` generaba `created_at` en un formato inconsistente con el que devuelve el servidor, lo que podía hacer que un gasto manual recién creado se ordenara antes de tiempo en vistas ordenadas por fecha de inserción.
- Estandarización de documentación al estándar Zalantos.
- Actualización de `.env.example` (eliminado token real, agregadas variables detectadas).
- Documentación canónica movida a `docs/`.

- Fix: `useGastosLocales.agregar()` generaba `created_at` en un formato inconsistente con el que devuelve el servidor, lo que podía hacer que un gasto manual recién creado se ordenara antes de tiempo en vistas ordenadas por fecha de inserción.
- Estandarización de documentación al estándar Zalantos.
- Actualización de `.env.example` (eliminado token real, agregadas variables detectadas).
- Documentación canónica movida a `docs/`.
