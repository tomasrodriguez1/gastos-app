import { AsyncLocalStorage } from 'node:async_hooks'
import postgres from 'postgres'

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required')
}

const isProduction = process.env.NODE_ENV === 'production'
const databaseUrl = process.env.DATABASE_URL

const options = {
  max: 10,
  idle_timeout: 20,
  connect_timeout: 10,
  types: {
    numeric: {
      to: 1700,
      from: [1700],
      serialize: (x) => '' + x,
      // String desde PG preserva exactitud; convertir con toMonto() en la API
      parse: (x) => x,
    },
  },
}

// Railway: SSL en prod si la URL no declara sslmode
if (isProduction && !databaseUrl.includes('sslmode=')) {
  options.ssl = 'require'
}

export const sqlBase = postgres(databaseUrl, options)

// ─── Conexión del contexto (historial de cambios, DEC-031) ──────────────────────
// Mientras corre una operación que va al historial, todo el código que usa `sql` (los routers no
// saben nada de esto) habla por una conexión reservada que tiene `app.cambio_id` puesto, y así el
// trigger cambio_historial sabe a qué operación pertenece cada fila. Fuera de ese contexto, `sql` es
// el pool de siempre. Ver server/historial.js.

const contexto = new AsyncLocalStorage()

function destino() {
  const store = contexto.getStore()
  return store?.activa ? store.conn : sqlBase
}

// Una conexión reservada de postgres.js no trae .begin(): se emula con BEGIN/COMMIT en la misma
// conexión, con la misma semántica (rollback si `fn` lanza).
async function beginEnReservada(conn, opciones, fn) {
  if (!fn) fn = opciones
  await conn`begin`
  try {
    const x = fn(conn)
    const resultado = await (Array.isArray(x) ? Promise.all(x) : x)
    await conn`commit`
    return resultado
  } catch (e) {
    await conn`rollback`.catch(() => {})
    throw e
  }
}

const sql = new Proxy(sqlBase, {
  apply(_target, _this, args) {
    return destino()(...args)
  },
  get(_target, prop) {
    const d = destino()
    if (d !== sqlBase && prop === 'begin') return (opciones, fn) => beginEnReservada(d, opciones, fn)
    const dueño = prop in d ? d : sqlBase
    const valor = dueño[prop]
    return typeof valor === 'function' ? valor.bind(dueño) : valor
  },
})

/**
 * Corre `fn` con `conn` (una conexión reservada) como destino de `sql`. Al terminar `fn` el
 * contexto se apaga: una consulta tardía que siga viva vuelve al pool y no usa una conexión ya
 * liberada.
 */
export async function usarConexion(conn, fn) {
  const store = { conn, activa: true }
  return contexto.run(store, async () => {
    try {
      return await fn()
    } finally {
      store.activa = false
    }
  })
}

export default sql
