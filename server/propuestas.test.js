import { afterEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import {
  aprobarPropuesta,
  contarPropuestas,
  createPropuestaRouter,
  crearPropuestas,
  escrituraPermitida,
  huellaDe,
  listarPropuestas,
  rechazarPropuesta,
} from './propuestas.js'
import { dbPropuestasFalsa } from './propuestas.testutil.js'
import { createAuthMiddleware } from './auth.js'
import { llamarInterno, registrarManejador } from './internas.js'

const item = (extra = {}) => ({
  accion: 'gastos.editar',
  riesgo: 'edicion',
  titulo: 'Editar gasto "Uber"',
  detalle: [{ campo: 'monto', antes: 5000, despues: 6000 }],
  peticion: { metodo: 'PATCH', ruta: '/api/gastos/g1', body: { monto: 6000 } },
  ...extra,
})

describe('lista blanca de peticiones', () => {
  test('acepta las escrituras que el MCP puede proponer', () => {
    expect(escrituraPermitida('PATCH', '/api/gastos/abc%20def')).toBe(true)
    expect(escrituraPermitida('DELETE', '/api/gastos/abc')).toBe(true)
    expect(escrituraPermitida('PUT', '/api/presupuesto/2026-11')).toBe(true)
    expect(escrituraPermitida('PUT', '/api/catalogos/bancos/Edwards')).toBe(true)
    expect(escrituraPermitida('POST', '/api/tarjeta/pagar')).toBe(true)
    expect(escrituraPermitida('POST', '/api/viajes/v1/asignar')).toBe(true)
  })

  test('rechaza auth, ingesta, propuestas, aprobaciones y altas ya confirmadas', () => {
    expect(escrituraPermitida('POST', '/api/auth/logout')).toBe(false)
    expect(escrituraPermitida('DELETE', '/api/auth/passkeys/1')).toBe(false)
    expect(escrituraPermitida('POST', '/api/ingesta')).toBe(false)
    expect(escrituraPermitida('POST', '/api/propuestas/1/aprobar')).toBe(false)
    expect(escrituraPermitida('POST', '/api/ingresos/5/confirmar')).toBe(false)
    expect(escrituraPermitida('POST', '/api/ingresos/5/descartar')).toBe(false)
    expect(escrituraPermitida('POST', '/api/clases/pagos/5/confirmar')).toBe(false)
    expect(escrituraPermitida('POST', '/api/ingresos')).toBe(false)
    expect(escrituraPermitida('POST', '/api/datos')).toBe(false)
    expect(escrituraPermitida('POST', '/mcp')).toBe(false)
  })

  test('rechaza método equivocado, query, path traversal y rutas con barras extra', () => {
    expect(escrituraPermitida('GET', '/api/gastos/abc')).toBe(false)
    expect(escrituraPermitida('PATCH', '/api/gastos/abc?x=1')).toBe(false)
    expect(escrituraPermitida('PATCH', '/api/gastos/../auth/logout')).toBe(false)
    expect(escrituraPermitida('PATCH', '/api/gastos/a/b')).toBe(false)
    expect(escrituraPermitida('PATCH', undefined)).toBe(false)
  })
})

describe('crearPropuestas', () => {
  test('guarda pendientes con un mismo lote y no ejecuta nada', async () => {
    const db = dbPropuestasFalsa()
    const r = await crearPropuestas([item(), item({ titulo: 'Otra' })], { origen: 'mcp', motivo: ' corrección ' }, db)
    expect(r.propuestas).toHaveLength(2)
    expect(r.propuestas.every(p => p.estado === 'pendiente' && p.lote === r.lote && p.motivo === 'corrección')).toBe(true)
    expect(await contarPropuestas(db)).toBe(2)
  })

  test('rechaza una petición fuera de la lista blanca sin guardar nada', async () => {
    const db = dbPropuestasFalsa()
    const r = await crearPropuestas([item(), item({ peticion: { metodo: 'POST', ruta: '/api/auth/logout' } })], {}, db)
    expect(r.error).toMatch(/no permitida/)
    expect(db.state.filas).toHaveLength(0)
  })

  test('valida riesgo y título', async () => {
    const db = dbPropuestasFalsa()
    expect((await crearPropuestas([item({ riesgo: 'x' })], {}, db)).error).toMatch(/riesgo/)
    expect((await crearPropuestas([item({ titulo: '' })], {}, db)).error).toMatch(/título/)
    expect((await crearPropuestas([], {}, db)).error).toBeTruthy()
  })
})

describe('aprobarPropuesta', () => {
  test('ejecuta la petición guardada y deja la propuesta aprobada con su resultado', async () => {
    const db = dbPropuestasFalsa()
    const { propuestas: [p] } = await crearPropuestas([item()], {}, db)
    const llamar = mock(async () => ({ ok: true, status: 200, json: { ok: true } }))
    const r = await aprobarPropuesta(p.id, { llamar }, db)
    expect(llamar).toHaveBeenCalledTimes(1)
    expect(llamar.mock.calls[0][0]).toEqual({ metodo: 'PATCH', ruta: '/api/gastos/g1', body: { monto: 6000 } })
    expect(r.propuesta).toMatchObject({ estado: 'aprobada', resultado: { ok: true } })
  })

  test('dos aprobaciones seguidas ejecutan una sola vez', async () => {
    const db = dbPropuestasFalsa()
    const { propuestas: [p] } = await crearPropuestas([item()], {}, db)
    const llamar = mock(async () => ({ ok: true, status: 200, json: {} }))
    await aprobarPropuesta(p.id, { llamar }, db)
    const segunda = await aprobarPropuesta(p.id, { llamar }, db)
    expect(segunda).toMatchObject({ status: 409, error: 'La propuesta ya está aprobada' })
    expect(llamar).toHaveBeenCalledTimes(1)
  })

  test('si el endpoint falla queda en error con el motivo y se puede reintentar', async () => {
    const db = dbPropuestasFalsa()
    const { propuestas: [p] } = await crearPropuestas([item()], {}, db)
    const falla = mock(async () => ({ ok: false, status: 409, json: { error: 'Ya está pagado' } }))
    const r = await aprobarPropuesta(p.id, { llamar: falla }, db)
    expect(r).toMatchObject({ status: 409, error: 'Ya está pagado', propuesta: { estado: 'error', error: 'Ya está pagado' } })
    expect(await contarPropuestas(db)).toBe(1)

    const bien = mock(async () => ({ ok: true, status: 200, json: {} }))
    expect((await aprobarPropuesta(p.id, { llamar: bien }, db)).propuesta.estado).toBe('aprobada')
    expect(await contarPropuestas(db)).toBe(0)
  })

  test('una excepción al ejecutar no filtra el detalle y deja la propuesta en error', async () => {
    const db = dbPropuestasFalsa()
    const { propuestas: [p] } = await crearPropuestas([item()], {}, db)
    const r = await aprobarPropuesta(p.id, { llamar: async () => { throw new Error('password=secreto') } }, db)
    expect(r.error).toBe('Error interno al ejecutar la propuesta')
    expect(db.state.filas[0].estado).toBe('error')
  })

  test('la guardia detiene la aprobación si los datos cambiaron', async () => {
    const db = dbPropuestasFalsa()
    const antes = { categorias: { A: 1 } }
    const { propuestas: [p] } = await crearPropuestas([
      item({ peticion: { metodo: 'PUT', ruta: '/api/presupuesto/2026-11', body: {} }, guardia: { ruta: '/api/presupuesto/2026-11', huella: huellaDe(antes) } }),
    ], {}, db)
    const llamar = mock(async ({ metodo }) => (metodo === 'GET'
      ? { ok: true, status: 200, json: { categorias: { A: 2 } } }
      : { ok: true, status: 200, json: {} }))
    const r = await aprobarPropuesta(p.id, { llamar }, db)
    expect(r.error).toMatch(/cambiaron/)
    expect(llamar).toHaveBeenCalledTimes(1) // solo la lectura de la guardia, nunca el PUT
  })

  test('la guardia deja pasar si los datos siguen iguales', async () => {
    const db = dbPropuestasFalsa()
    const actual = { categorias: { A: 1 } }
    const { propuestas: [p] } = await crearPropuestas([
      item({ peticion: { metodo: 'PUT', ruta: '/api/presupuesto/2026-11', body: {} }, guardia: { ruta: '/api/presupuesto/2026-11', huella: huellaDe(actual) } }),
    ], {}, db)
    const llamar = mock(async ({ metodo }) => ({ ok: true, status: 200, json: metodo === 'GET' ? actual : {} }))
    expect((await aprobarPropuesta(p.id, { llamar }, db)).propuesta.estado).toBe('aprobada')
    expect(llamar).toHaveBeenCalledTimes(2)
  })

  test('re-chequea la lista blanca al aprobar aunque la fila esté adulterada', async () => {
    const db = dbPropuestasFalsa()
    const { propuestas: [p] } = await crearPropuestas([item()], {}, db)
    db.state.filas[0].peticion = { metodo: 'POST', ruta: '/api/auth/logout' }
    const llamar = mock(async () => ({ ok: true, status: 200, json: {} }))
    const r = await aprobarPropuesta(p.id, { llamar }, db)
    expect(r.error).toMatch(/no permitida/)
    expect(llamar).not.toHaveBeenCalled()
  })

  test('id inexistente → 404 e id inválido → 400', async () => {
    const db = dbPropuestasFalsa()
    expect(await aprobarPropuesta(99, {}, db)).toMatchObject({ status: 404 })
    expect(await aprobarPropuesta('abc', {}, db)).toMatchObject({ status: 400 })
  })
})

describe('rechazar y listar', () => {
  test('rechazar no ejecuta y una rechazada no se puede aprobar', async () => {
    const db = dbPropuestasFalsa()
    const { propuestas: [p] } = await crearPropuestas([item()], {}, db)
    expect((await rechazarPropuesta(p.id, db)).propuesta.estado).toBe('rechazada')
    const llamar = mock(async () => ({ ok: true, status: 200, json: {} }))
    expect(await aprobarPropuesta(p.id, { llamar }, db)).toMatchObject({ status: 409 })
    expect(llamar).not.toHaveBeenCalled()
    expect(await rechazarPropuesta(p.id, db)).toMatchObject({ status: 409 })
  })

  test('por defecto lista pendientes y con error; con estado filtra', async () => {
    const db = dbPropuestasFalsa()
    const { propuestas: [a, b] } = await crearPropuestas([item(), item({ titulo: 'B' })], {}, db)
    await rechazarPropuesta(b.id, db)
    expect((await listarPropuestas({}, db)).propuestas.map(p => p.id)).toEqual([a.id])
    expect((await listarPropuestas({ estado: 'rechazada' }, db)).propuestas.map(p => p.id)).toEqual([b.id])
    expect((await listarPropuestas({ estado: 'otra' }, db)).error).toBeTruthy()
  })
})

describe('router /api/propuestas', () => {
  test('aprobar y rechazar por HTTP, con 404 y 409', async () => {
    const db = dbPropuestasFalsa()
    const llamar = async () => ({ ok: true, status: 200, json: {} })
    const app = new Hono().route('/api/propuestas', createPropuestaRouter({ db, llamar }))
    const { propuestas: [a, b] } = await crearPropuestas([item(), item({ titulo: 'B' })], {}, db)

    const ok = await app.request(`/api/propuestas/${a.id}/aprobar`, { method: 'POST' })
    expect(ok.status).toBe(200)
    expect((await ok.json()).propuesta.estado).toBe('aprobada')
    expect((await app.request(`/api/propuestas/${a.id}/aprobar`, { method: 'POST' })).status).toBe(409)
    expect((await app.request('/api/propuestas/999/rechazar', { method: 'POST' })).status).toBe(404)
    expect((await app.request(`/api/propuestas/${b.id}/rechazar`, { method: 'POST' })).status).toBe(200)

    const contador = await (await app.request('/api/propuestas/contador')).json()
    expect(contador).toEqual({ pendientes: 0 })
  })
})

describe('llamadas internas y gate global', () => {
  const eraProd = process.env.NODE_ENV
  afterEach(() => { process.env.NODE_ENV = eraProd })

  function appConGate() {
    process.env.NODE_ENV = 'production'
    const app = new Hono()
    app.use('*', createAuthMiddleware('secreto'))
    app.patch('/api/gastos/:id', async (c) => c.json({ ok: true, id: c.req.param('id'), body: await c.req.json() }))
    registrarManejador(app.fetch)
    return app
  }

  test('una petición externa sin login es rechazada pero la interna pasa el gate', async () => {
    const app = appConGate()
    const externa = await app.request('/api/gastos/g1', { method: 'PATCH', body: '{}', headers: { 'content-type': 'application/json' } })
    expect(externa.status).toBe(401)

    const interna = await llamarInterno({ metodo: 'PATCH', ruta: '/api/gastos/g1', body: { monto: 5 } })
    expect(interna).toMatchObject({ ok: true, status: 200, json: { ok: true, id: 'g1', body: { monto: 5 } } })
  })

  test('copiar el header o la URL de una llamada interna no sirve: la marca es el objeto Request', async () => {
    const app = appConGate()
    const falsa = new Request('http://interno/api/gastos/g1', { method: 'PATCH', body: '{}', headers: { 'content-type': 'application/json' } })
    expect((await app.fetch(falsa)).status).toBe(401)
  })
})
