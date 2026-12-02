// Propuestas de cambio (DEC-030). El MCP no edita ni borra nada: arma una petición a la API de la
// app y la deja acá como `pendiente`. Un humano la aprueba en /aprobaciones y recién ahí se
// ejecuta, por el mismo endpoint que usa la UI (con sus validaciones, transacciones y efectos
// colaterales como el aprendizaje de comercios). Aprobar y rechazar solo existen en /api/propuestas,
// detrás del gate global; el token del MCP no llega ahí.

import { createHash, randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import sql from './db/client.js'
import { llamarInterno } from './internas.js'

export const RIESGOS = ['edicion', 'eliminacion', 'dinero']
const ESTADOS = ['pendiente', 'aprobada', 'rechazada', 'error']

const SEG = '[^/?#]+'
const re = (patron) => new RegExp(`^${patron}$`)

// Lista blanca de lo que una propuesta puede ejecutar. Deja afuera a propósito: auth, ingesta, el
// propio /api/propuestas, aprobar/descartar ingresos, confirmar pagos de clases (son aprobaciones
// humanas) y las altas ya confirmadas de ingresos o gastos (para eso están registrar_ingreso y
// crear_gasto, que nacen pendientes).
export const ESCRITURAS_PERMITIDAS = [
  ['PATCH', re(`/api/gastos/${SEG}`)],
  ['DELETE', re(`/api/gastos/${SEG}`)],
  ['POST', re('/api/gastos/duplicados/excluir')],
  ['PATCH', re(`/api/ingresos/${SEG}`)],
  ['DELETE', re(`/api/ingresos/${SEG}`)],
  ['POST', re('/api/ingresos/fuentes')],
  ['PATCH', re(`/api/ingresos/fuentes/${SEG}`)],
  ['PATCH', re(`/api/viajes/${SEG}`)],
  ['DELETE', re(`/api/viajes/${SEG}`)],
  ['POST', re(`/api/viajes/${SEG}/asignar`)],
  ['POST', re('/api/viajes/desasignar')],
  ['PATCH', re(`/api/clases/alumnos/${SEG}`)],
  ['POST', re('/api/clases/familias')],
  ['PATCH', re(`/api/clases/familias/${SEG}`)],
  ['DELETE', re(`/api/clases/familias/${SEG}`)],
  ['DELETE', re(`/api/clases/${SEG}`)],
  ['DELETE', re(`/api/clases/pagos/${SEG}`)],
  ['PUT', re(`/api/presupuesto/${SEG}`)],
  ['POST', re(`/api/presupuesto/${SEG}/copiar-anterior`)],
  ['POST', re(`/api/catalogos/${SEG}`)],
  ['PUT', re(`/api/catalogos/${SEG}/${SEG}`)],
  ['DELETE', re(`/api/catalogos/${SEG}/${SEG}`)],
  ['POST', re('/api/reglas-mapeo')],
  ['PUT', re(`/api/reglas-mapeo/${SEG}`)],
  ['DELETE', re(`/api/reglas-mapeo/${SEG}`)],
  ['DELETE', re(`/api/comercios/${SEG}`)],
  ['POST', re('/api/reservas')],
  ['PATCH', re(`/api/reservas/${SEG}`)],
  ['POST', re(`/api/reservas/${SEG}/saldos`)],
  ['POST', re(`/api/fondos-ahorro/${SEG}/movimientos`)],
  ['PUT', re(`/api/tarjeta/ciclos/${SEG}`)],
  ['POST', re('/api/tarjeta/fondo/aportes')],
  ['POST', re('/api/tarjeta/fondo/retiros')],
  ['PUT', re('/api/tarjeta/fondo/saldo')],
  ['DELETE', re(`/api/tarjeta/fondo/movimientos/${SEG}`)],
  ['POST', re('/api/tarjeta/abonos')],
  ['DELETE', re(`/api/tarjeta/abonos/${SEG}`)],
  ['POST', re('/api/tarjeta/pagar')],
  ['POST', re('/api/fgp/movimientos')],
  ['DELETE', re(`/api/fgp/movimientos/${SEG}`)],
  ['POST', re('/api/fgp/traspasos')],
  ['PUT', re('/api/fgp/standby')],
]

export function escrituraPermitida(metodo, ruta) {
  return typeof ruta === 'string'
    && !ruta.includes('..')
    && ESCRITURAS_PERMITIDAS.some(([m, patron]) => m === metodo && patron.test(ruta))
}

export function huellaDe(valor) {
  return createHash('sha256').update(JSON.stringify(valor ?? null)).digest('hex')
}

function serializar(row) {
  return {
    id: Number(row.id),
    lote: row.lote,
    accion: row.accion,
    riesgo: row.riesgo,
    titulo: row.titulo,
    detalle: row.detalle ?? [],
    peticion: row.peticion,
    estado: row.estado,
    origen: row.origen,
    motivo: row.motivo ?? null,
    resultado: row.resultado ?? null,
    error: row.error ?? null,
    created_at: row.created_at,
    resuelta_at: row.resuelta_at ?? null,
  }
}

const validacion = (error) => ({ error, status: 400 })

/**
 * Guarda propuestas pendientes. `items` = [{ accion, riesgo, titulo, detalle?, peticion, guardia? }].
 * Todas salen con el mismo `lote`. No ejecuta nada.
 */
export async function crearPropuestas(items, { origen = 'mcp', motivo = null } = {}, db = sql) {
  if (!Array.isArray(items) || items.length === 0) return validacion('No hay nada que proponer')
  for (const item of items) {
    if (!RIESGOS.includes(item.riesgo)) return validacion(`riesgo inválido: ${item.riesgo}`)
    if (!item.titulo) return validacion('Falta el título de la propuesta')
    const { metodo, ruta } = item.peticion || {}
    if (!escrituraPermitida(metodo, ruta)) return validacion(`Petición no permitida: ${metodo} ${ruta}`)
  }
  const lote = randomUUID()
  const motivoLimpio = typeof motivo === 'string' && motivo.trim() ? motivo.trim().slice(0, 300) : null
  // Todo el lote o nada. postgres.js expone .begin(); la db falsa de los tests no, y ahí basta en línea.
  const insertar = async (tx) => {
    const creadas = []
    for (const item of items) {
      const [row] = await tx`
        INSERT INTO propuesta (lote, accion, riesgo, titulo, detalle, peticion, guardia, origen, motivo)
        VALUES (
          ${lote}, ${item.accion}, ${item.riesgo}, ${item.titulo.slice(0, 300)},
          ${item.detalle ?? []}, ${item.peticion}, ${item.guardia ?? null}, ${origen}, ${motivoLimpio}
        )
        RETURNING *
      `
      creadas.push(serializar(row))
    }
    return creadas
  }
  const creadas = typeof db.begin === 'function' ? await db.begin(insertar) : await insertar(db)
  return { lote, propuestas: creadas }
}

// Por defecto lo que pide atención: pendientes y las que fallaron al aprobar.
export async function listarPropuestas({ estado, limite = 200 } = {}, db = sql) {
  const tope = Math.min(Math.max(Number(limite) || 200, 1), 500)
  if (estado && !ESTADOS.includes(estado)) return validacion(`estado debe ser uno de: ${ESTADOS.join(', ')}`)
  const filas = estado
    ? await db`SELECT * FROM propuesta WHERE estado = ${estado} ORDER BY created_at DESC, id DESC LIMIT ${tope}`
    : await db`SELECT * FROM propuesta WHERE estado IN ('pendiente', 'error') ORDER BY created_at DESC, id DESC LIMIT ${tope}`
  return { propuestas: filas.map(serializar) }
}

export async function contarPropuestas(db = sql) {
  const [fila] = await db`SELECT COUNT(*)::int AS n FROM propuesta WHERE estado IN ('pendiente', 'error')`
  return fila?.n ?? 0
}

function mensajeDeError(r) {
  return r.json?.error || r.json?.message || (r.texto ? r.texto.slice(0, 200) : `Error ${r.status}`)
}

async function marcarError(id, mensaje, db) {
  const [row] = await db`
    UPDATE propuesta SET estado = 'error', error = ${String(mensaje).slice(0, 500)}, resuelta_at = NOW()
    WHERE id = ${id} RETURNING *
  `
  return { error: String(mensaje), status: 409, propuesta: serializar(row) }
}

/**
 * Aprueba y ejecuta. Se toma la fila con un UPDATE atómico (pendiente/error → aprobada) para que dos
 * clics no ejecuten la petición dos veces; si falla, queda en `error` con el motivo y se puede
 * reintentar o rechazar.
 */
export async function aprobarPropuesta(id, { llamar = llamarInterno } = {}, db = sql) {
  const propuestaId = Number(id)
  if (!Number.isInteger(propuestaId) || propuestaId <= 0) return validacion('Id inválido')

  const [tomada] = await db`
    UPDATE propuesta SET estado = 'aprobada', error = NULL, resuelta_at = NOW()
    WHERE id = ${propuestaId} AND estado IN ('pendiente', 'error')
    RETURNING *
  `
  if (!tomada) {
    const [existe] = await db`SELECT estado FROM propuesta WHERE id = ${propuestaId}`
    if (!existe) return { error: 'Propuesta no encontrada', status: 404 }
    return { error: `La propuesta ya está ${existe.estado}`, status: 409 }
  }

  const { metodo, ruta, body } = tomada.peticion
  if (!escrituraPermitida(metodo, ruta)) return marcarError(propuestaId, `Petición no permitida: ${metodo} ${ruta}`, db)

  try {
    if (tomada.guardia) {
      const actual = await llamar({ metodo: 'GET', ruta: tomada.guardia.ruta })
      if (!actual.ok || huellaDe(actual.json) !== tomada.guardia.huella) {
        return marcarError(propuestaId, 'Los datos cambiaron desde que se propuso. Rechazala y pedí una propuesta nueva.', db)
      }
    }
    const r = await llamar({ metodo, ruta, body })
    if (!r.ok) return marcarError(propuestaId, mensajeDeError(r), db)
    const [row] = await db`
      UPDATE propuesta SET resultado = ${r.json ?? null}
      WHERE id = ${propuestaId} RETURNING *
    `
    return { propuesta: serializar(row) }
  } catch (e) {
    console.error('[propuestas] falló al aprobar:', e?.message || e)
    return marcarError(propuestaId, 'Error interno al ejecutar la propuesta', db)
  }
}

export async function rechazarPropuesta(id, db = sql) {
  const propuestaId = Number(id)
  if (!Number.isInteger(propuestaId) || propuestaId <= 0) return validacion('Id inválido')
  const [row] = await db`
    UPDATE propuesta SET estado = 'rechazada', resuelta_at = NOW()
    WHERE id = ${propuestaId} AND estado IN ('pendiente', 'error')
    RETURNING *
  `
  if (row) return { propuesta: serializar(row) }
  const [existe] = await db`SELECT estado FROM propuesta WHERE id = ${propuestaId}`
  if (!existe) return { error: 'Propuesta no encontrada', status: 404 }
  return { error: `La propuesta ya está ${existe.estado}`, status: 409 }
}

export function createPropuestaRouter({ db = sql, llamar = llamarInterno } = {}) {
  const router = new Hono()

  const responder = (c, r, status = 200) => (r.error
    ? c.json({ error: r.error, ...(r.propuesta && { propuesta: r.propuesta }) }, r.status)
    : c.json(r, status))

  router.get('/', async (c) => responder(c, await listarPropuestas({ estado: c.req.query('estado') || undefined }, db)))
  router.get('/contador', async (c) => c.json({ pendientes: await contarPropuestas(db) }))
  router.post('/:id/aprobar', async (c) => responder(c, await aprobarPropuesta(c.req.param('id'), { llamar }, db)))
  router.post('/:id/rechazar', async (c) => responder(c, await rechazarPropuesta(c.req.param('id'), db)))

  return router
}

export const propuestaRouter = createPropuestaRouter()
