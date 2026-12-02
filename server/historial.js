// Historial de cambios (DEC-031). Reemplaza las aprobaciones de DEC-030: la UI, el MCP y el agente
// escriben directo, y todo queda acá con el antes y el después de cada fila para deshacerlo con un
// botón en /historial, de a una operación o un grupo entero.
//
// Cómo se registra: registrarCambios() crea una fila `cambio`, reserva una conexión con
// `app.cambio_id` y corre el trabajo con esa conexión como destino de `sql` (server/db/client.js).
// El trigger cambio_historial de cada tabla deja en `cambio_fila` lo que pasó. Si al final no se
// escribió nada, la fila `cambio` se borra. Lo usan:
//   - el middleware HTTP (toda escritura bajo /api/*, salvo RUTAS_SIN_HISTORIAL), humano o IA
//     según el autor de la llamada interna (server/internas.js);
//   - las tools de escritura del MCP y del agente, una operación por llamada.
// Deshacer: cambio_revertir() en SQL (ver migrate-historial.js), dentro de una transacción, y queda
// también en el historial como operación propia (que a su vez se puede deshacer = rehacer).

import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { sqlBase, usarConexion } from './db/client.js'
import { autorInterno } from './internas.js'

const ESCRITURAS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

// Escrituras que no van al historial: el chat del agente (registra por tool), la sincronización
// n8n (reescribe cientos de gastos en cada pasada), el propio historial, auth e ingesta (además
// montadas antes del gate) y la prueba de reglas, que no escribe.
export const RUTAS_SIN_HISTORIAL = ['/api/agente', '/api/datos', '/api/historial', '/api/auth', '/api/ingesta', '/api/reglas-mapeo/test']

const ACTORES = ['humano', 'ia']
const recortar = (texto, n) => (typeof texto === 'string' && texto.trim() ? texto.trim().slice(0, n) : null)

/**
 * Corre `fn` registrando lo que escriba como una operación del historial.
 * `autor` = { actor: 'humano'|'ia', canal: 'web'|'mcp'|'agente', grupo?, titulo?, motivo? }.
 */
export async function registrarCambios(autor, fn, { metodo = null, ruta = null } = {}) {
  const actor = ACTORES.includes(autor?.actor) ? autor.actor : 'humano'
  const [cambio] = await sqlBase`
    INSERT INTO cambio (grupo, actor, canal, titulo, motivo, metodo, ruta)
    VALUES (
      ${autor?.grupo || randomUUID()}, ${actor}, ${autor?.canal || 'web'},
      ${recortar(autor?.titulo, 300)}, ${recortar(autor?.motivo, 300)}, ${metodo}, ${ruta}
    )
    RETURNING id
  `
  const conn = await sqlBase.reserve()
  try {
    await conn`SELECT set_config('app.cambio_id', ${String(cambio.id)}, false)`
    return await usarConexion(conn, fn)
  } finally {
    try {
      await conn`SELECT set_config('app.cambio_id', '', false)`
    } catch (e) {
      console.error('[historial] no se pudo limpiar app.cambio_id:', e?.message || e)
    }
    conn.release()
    await sqlBase`
      DELETE FROM cambio c
      WHERE c.id = ${cambio.id} AND NOT EXISTS (SELECT 1 FROM cambio_fila f WHERE f.cambio_id = c.id)
    `.catch(e => console.error('[historial] no se pudo limpiar una operación vacía:', e?.message || e))
  }
}

// Middleware HTTP: cada escritura bajo /api/* es una operación. Va después del gate global.
export function historialMiddleware() {
  return async (c, next) => {
    if (!ESCRITURAS.has(c.req.method)) return next()
    const ruta = new URL(c.req.url).pathname
    if (!ruta.startsWith('/api/') || RUTAS_SIN_HISTORIAL.some(p => ruta === p || ruta.startsWith(`${p}/`))) return next()
    const autor = autorInterno(c.req.raw) || { actor: 'humano', canal: 'web' }
    await registrarCambios(autor, () => next(), { metodo: c.req.method, ruta })
  }
}

// Envuelve las tools de escritura del agente: cada llamada es una operación de la IA, y todas las
// de un mismo turno comparten grupo.
export function conHistorial(tools, nombres, { canal, grupo }) {
  const envueltas = { ...tools }
  for (const nombre of nombres) {
    const t = tools[nombre]
    if (!t?.execute) continue
    envueltas[nombre] = {
      ...t,
      execute: (input, opciones) => registrarCambios(
        { actor: 'ia', canal, grupo },
        () => t.execute(input, opciones),
        { metodo: 'TOOL', ruta: nombre },
      ),
    }
  }
  return envueltas
}

// ─── Lectura: de filas a algo que se entienda ────────────────────────────────

const ENTIDADES = {
  gastos: ['gasto', 'gastos'],
  viaje: ['viaje', 'viajes'],
  presupuesto_ciclo: ['presupuesto', 'presupuestos'],
  presupuesto_categoria: ['categoría del presupuesto', 'categorías del presupuesto'],
  presupuesto_ingreso: ['ingreso previsto', 'ingresos previstos'],
  presupuesto_fondo: ['fondo de ahorro', 'fondos de ahorro'],
  catalogo_grupo: ['grupo', 'grupos'],
  catalogo_subcategoria: ['subcategoría', 'subcategorías'],
  catalogo_tipo: ['tipo', 'tipos'],
  catalogo_banco: ['banco', 'bancos'],
  catalogo_contexto: ['contexto', 'contextos'],
  regla_mapeo: ['regla de mapeo', 'reglas de mapeo'],
  comercio_mapeo: ['comercio aprendido', 'comercios aprendidos'],
  duplicado_exclusion: ['marca de "no es duplicado"', 'marcas de "no es duplicado"'],
  config: ['ajuste', 'ajustes'],
  reserva_tarjeta: ['reserva de tarjeta', 'reservas de tarjeta'],
  tarjeta_ciclo: ['ciclo de tarjeta', 'ciclos de tarjeta'],
  fondo_tarjeta_movimiento: ['movimiento del fondo TC', 'movimientos del fondo TC'],
  tarjeta_abono: ['abono a tarjeta', 'abonos a tarjeta'],
  reserva: ['reserva', 'reservas'],
  reserva_saldo: ['saldo de reserva', 'saldos de reserva'],
  fgp_movimiento: ['movimiento FGP', 'movimientos FGP'],
  fgp_standby: ['gasto FGP en standby', 'gastos FGP en standby'],
  fondo_ahorro_movimiento: ['movimiento de fondo de ahorro', 'movimientos de fondos de ahorro'],
  ingreso: ['ingreso', 'ingresos'],
  fuente_ingreso: ['fuente de ingreso', 'fuentes de ingreso'],
  alumno: ['alumno', 'alumnos'],
  familia: ['familia', 'familias'],
  clase: ['clase', 'clases'],
  pago: ['pago de clases', 'pagos de clases'],
  pago_clase: ['pago asignado a clase', 'pagos asignados a clases'],
  clase_import_descartada: ['importación descartada', 'importaciones descartadas'],
}

const entidad = (tabla, n = 1) => (ENTIDADES[tabla] ? ENTIDADES[tabla][n === 1 ? 0 : 1] : tabla)

const CAMPOS_NOMBRE = ['motivo', 'nombre', 'fuente', 'descripcion', 'comercio_normalizado', 'subcategoria', 'clave', 'banco', 'ciclo']
const CAMPOS_OCULTOS = new Set(['updated_at', 'created_at'])

// Presupuesto se guarda borrando y reinsertando todo el ciclo: estas claves emparejan el borrado
// con su reinserción para mostrar solo lo que de verdad cambió.
const CLAVES_NATURALES = {
  presupuesto_categoria: ['ciclo', 'grupo', 'subcategoria'],
  presupuesto_ingreso: ['ciclo', 'fuente'],
  presupuesto_fondo: ['ciclo', 'nombre'],
}

function nombreDe(fila) {
  if (!fila) return null
  for (const campo of CAMPOS_NOMBRE) {
    if (fila[campo] !== null && fila[campo] !== undefined && fila[campo] !== '') {
      if (fila.grupo && campo === 'subcategoria') return `${fila.grupo} › ${fila.subcategoria}`
      const extra = fila.fecha && campo === 'motivo' ? ` (${fila.fecha})` : ''
      return `${fila[campo]}${extra}`
    }
  }
  return fila.fecha || (fila.id !== undefined ? `#${fila.id}` : null)
}

const igual = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

function camposCambiados(antes, despues) {
  const claves = new Set([...Object.keys(antes || {}), ...Object.keys(despues || {})])
  return [...claves]
    .filter(c => !CAMPOS_OCULTOS.has(c) && !igual(antes?.[c], despues?.[c]))
    .map(c => ({ campo: c, antes: antes?.[c] ?? null, despues: despues?.[c] ?? null }))
}

/**
 * Pasa las filas crudas de una operación a una lista legible:
 * [{ tabla, entidad, operacion, nombre, campos: [{ campo, antes, despues }] }].
 * Un borrado y una inserción de la misma fila (por clave natural) se muestran como edición, y si no
 * cambió nada desaparecen.
 */
export function detalleDe(filas) {
  const salida = []
  const pendientesInsert = new Map()
  const borrados = []
  for (const f of filas) {
    const natural = CLAVES_NATURALES[f.tabla]
    if (natural && f.operacion === 'DELETE') { borrados.push(f); continue }
    if (natural && f.operacion === 'INSERT') {
      pendientesInsert.set(`${f.tabla}|${JSON.stringify(natural.map(k => f.despues?.[k]))}`, f)
      continue
    }
    salida.push(f)
  }
  for (const b of borrados) {
    const clave = `${b.tabla}|${JSON.stringify(CLAVES_NATURALES[b.tabla].map(k => b.antes?.[k]))}`
    const ins = pendientesInsert.get(clave)
    if (!ins) { salida.push(b); continue }
    pendientesInsert.delete(clave)
    const sinId = (x) => Object.fromEntries(Object.entries(x || {}).filter(([k]) => k !== 'id'))
    if (camposCambiados(sinId(b.antes), sinId(ins.despues)).length) {
      salida.push({ ...ins, operacion: 'UPDATE', antes: b.antes, despues: ins.despues, _sinId: true })
    }
  }
  salida.push(...pendientesInsert.values())

  return salida
    .map(f => {
      const fila = f.despues || f.antes
      const campos = f.operacion === 'UPDATE'
        ? camposCambiados(f._sinId ? { ...f.antes, id: undefined } : f.antes, f._sinId ? { ...f.despues, id: undefined } : f.despues)
        : []
      return { tabla: f.tabla, entidad: entidad(f.tabla), operacion: f.operacion, nombre: nombreDe(fila), campos, fila: f.operacion === 'UPDATE' ? null : fila }
    })
    .filter(d => d.operacion !== 'UPDATE' || d.campos.length > 0)
}

const VERBOS = { INSERT: 'Creó', UPDATE: 'Editó', DELETE: 'Eliminó' }

// Efectos colaterales que no deberían dar nombre a la operación (ej. la memoria de comercios que
// aprende al registrar un gasto): el título sale de lo principal.
const TABLAS_SECUNDARIAS = new Set(['comercio_mapeo'])

export function tituloGenerado(detalleCompleto) {
  if (detalleCompleto.length === 0) return 'Sin cambios visibles'
  const principales = detalleCompleto.filter(d => !TABLAS_SECUNDARIAS.has(d.tabla))
  const detalle = principales.length ? principales : detalleCompleto
  if (detalle.length === 1) {
    const [d] = detalle
    const campos = d.operacion === 'UPDATE' ? ` (${d.campos.map(c => c.campo).join(', ')})` : ''
    return `${VERBOS[d.operacion]} ${d.entidad}${d.nombre ? ` «${d.nombre}»` : ''}${campos}`
  }
  // Varias filas: por tabla, ordenado por la que más se tocó.
  const porTabla = new Map()
  for (const d of detalle) {
    const k = `${d.operacion}|${d.tabla}`
    porTabla.set(k, (porTabla.get(k) || 0) + 1)
  }
  const partes = [...porTabla.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => {
      const [op, tabla] = k.split('|')
      return `${VERBOS[op].toLowerCase()} ${n} ${entidad(tabla, n)}`
    })
  const texto = partes.slice(0, 3).join(', ') + (partes.length > 3 ? '…' : '')
  return texto.charAt(0).toUpperCase() + texto.slice(1)
}

function serializar(c, filas, filasOriginal) {
  const detalle = detalleDe(filas)
  // El título sale de las filas (mismo estilo para personas e IA); el que mandó la IA queda de respaldo.
  const propio = detalle.length ? tituloGenerado(detalle) : (c.titulo || tituloGenerado(detalle))
  const original = c.revierte_id
    ? (filasOriginal?.length ? tituloGenerado(detalleDe(filasOriginal)) : c.titulo_original)
    : null
  return {
    id: Number(c.id),
    grupo: c.grupo,
    actor: c.actor,
    canal: c.canal,
    titulo: c.revierte_id ? `Deshizo #${c.revierte_id}: ${original || propio}` : propio,
    motivo: c.motivo ?? null,
    metodo: c.metodo ?? null,
    ruta: c.ruta ?? null,
    revierte_id: c.revierte_id ? Number(c.revierte_id) : null,
    revertido_por: c.revertido_por ? Number(c.revertido_por) : null,
    created_at: c.created_at,
    filas: filas.length,
    detalle,
  }
}

export async function listarHistorial({ actor, limite = 50, antesDe } = {}, db = sqlBase) {
  if (actor && !ACTORES.includes(actor)) return { error: `actor debe ser ${ACTORES.join(' o ')}`, status: 400 }
  const tope = Math.min(Math.max(Number(limite) || 50, 1), 200)
  const cursor = Number(antesDe) > 0 ? Number(antesDe) : null
  const cambios = await db`
    SELECT c.*, o.titulo AS titulo_original
    FROM cambio c
    LEFT JOIN cambio o ON o.id = c.revierte_id
    WHERE TRUE
      ${actor ? db`AND c.actor = ${actor}` : db``}
      ${cursor ? db`AND c.id < ${cursor}` : db``}
      AND EXISTS (SELECT 1 FROM cambio_fila f WHERE f.cambio_id = c.id)
    ORDER BY c.id DESC
    LIMIT ${tope + 1}
  `
  const pagina = cambios.slice(0, tope)
  // También las filas de lo que deshizo cada "deshacer", para titularlo con lo que se deshizo.
  const ids = [...new Set([...pagina.map(c => c.id), ...pagina.filter(c => c.revierte_id).map(c => c.revierte_id)])]
  const filas = ids.length
    ? await db`SELECT * FROM cambio_fila WHERE cambio_id = ANY(${ids}::bigint[]) ORDER BY id`
    : []
  const porCambio = new Map()
  for (const f of filas) {
    const k = String(f.cambio_id)
    if (!porCambio.has(k)) porCambio.set(k, [])
    porCambio.get(k).push(f)
  }
  return {
    cambios: pagina.map(c => serializar(c, porCambio.get(String(c.id)) || [], porCambio.get(String(c.revierte_id)))),
    siguiente: cambios.length > tope ? Number(pagina[pagina.length - 1].id) : null,
  }
}

// ─── Deshacer ────────────────────────────────────────────────────────────────

async function explicarConflicto(error, cambio, db) {
  let info = {}
  try {
    info = JSON.parse(error.detail || '{}')
  } catch {
    // sin detalle: queda el mensaje genérico
  }
  const [posterior] = info.tabla
    ? await db`
        SELECT c.id, c.titulo FROM cambio c
        WHERE c.id = cambio_posterior(${info.tabla}, ${db.json(info.pk)}, ${cambio.id})
      `
    : []
  const que = info.tabla ? ` (${entidad(info.tabla)})` : ''
  const despues = posterior
    ? ` Hay un cambio posterior sobre lo mismo (#${posterior.id}${posterior.titulo ? `: ${posterior.titulo}` : ''}); deshacé ese primero.`
    : ''
  return {
    error: `No se puede deshacer #${cambio.id}: ${error.message}${que}.${despues}`,
    status: 409,
    conflicto: { cambio_id: Number(cambio.id), posterior_id: posterior ? Number(posterior.id) : null },
  }
}

/**
 * Deshace operaciones: `ids` sueltos o un `grupo` completo. Todo en una transacción, de la más
 * nueva a la más vieja; si una choca con un cambio posterior no se deshace nada.
 */
export async function revertirCambios({ ids, grupo } = {}, db = sqlBase) {
  let objetivos
  if (grupo) {
    objetivos = await db`SELECT * FROM cambio WHERE grupo = ${String(grupo)} AND revertido_por IS NULL ORDER BY id DESC`
  } else {
    const lista = [...new Set((Array.isArray(ids) ? ids : []).map(Number))].filter(n => Number.isInteger(n) && n > 0)
    if (lista.length === 0) return { error: 'Indicá qué deshacer (ids o grupo)', status: 400 }
    if (lista.length > 200) return { error: 'Máximo 200 operaciones a la vez', status: 400 }
    objetivos = await db`SELECT * FROM cambio WHERE id = ANY(${lista}::bigint[]) ORDER BY id DESC`
    if (objetivos.length !== lista.length) return { error: 'Alguna operación no existe', status: 404 }
    const yaDeshecha = objetivos.find(c => c.revertido_por)
    if (yaDeshecha) return { error: `La operación #${yaDeshecha.id} ya está deshecha`, status: 409 }
  }
  if (objetivos.length === 0) return { error: 'No hay nada que deshacer en ese grupo', status: 404 }

  const grupoNuevo = randomUUID()
  let actual = null
  try {
    await db.begin(async (tx) => {
      for (const c of objetivos) {
        actual = c
        const [r] = await tx`
          INSERT INTO cambio (grupo, actor, canal, revierte_id)
          VALUES (${grupoNuevo}, 'humano', 'web', ${c.id})
          RETURNING id
        `
        await tx`SELECT set_config('app.cambio_id', ${String(r.id)}, true)`
        await tx`SELECT cambio_revertir(${c.id})`
        await tx`UPDATE cambio SET revertido_por = ${r.id} WHERE id = ${c.id}`
        // Deshacer un "deshacer" = rehacer: el original vuelve a estar vigente.
        if (c.revierte_id) await tx`UPDATE cambio SET revertido_por = NULL WHERE id = ${c.revierte_id}`
      }
      await tx`SELECT set_config('app.cambio_id', '', true)`
    })
  } catch (e) {
    if (e?.code === 'HC001') return explicarConflicto(e, actual, db)
    if (e?.code === 'HC002' || e?.code === '23503' || e?.code === '23505') {
      return {
        error: `No se puede deshacer #${actual?.id}: depende de datos que ya no existen o chocan con otros (${e.message}).`,
        status: 409,
        conflicto: { cambio_id: Number(actual?.id), posterior_id: null },
      }
    }
    throw e
  }
  return { ok: true, deshechas: objetivos.map(c => Number(c.id)), grupo: grupoNuevo }
}

export function createHistorialRouter({ db = sqlBase } = {}) {
  const router = new Hono()
  const responder = (c, r) => (r.error ? c.json({ error: r.error, ...(r.conflicto && { conflicto: r.conflicto }) }, r.status) : c.json(r))

  router.get('/', async (c) => responder(c, await listarHistorial({
    actor: c.req.query('actor') || undefined,
    limite: c.req.query('limite'),
    antesDe: c.req.query('antes'),
  }, db)))

  router.post('/revertir', async (c) => {
    let body
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'Body inválido' }, 400)
    }
    return responder(c, await revertirCambios({ ids: body?.ids, grupo: body?.grupo }, db))
  })

  return router
}

export const historialRouter = createHistorialRouter()

