import { describe, test, expect, mock, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createMcpRouter } from './index.js'
import { depsPorDefecto } from './tools.js'
import { agregarFilas } from '../consultas/gastos.js'

// Dependencias inyectadas (mismo criterio que createIngestaRouter({ ia })):
// acá se prueba la capa MCP — auth, validación, forma de respuesta, defaults —
// sin escribir en la DB. El camino real a Postgres está en
// server/consultas/gastos.test.js y en el test de integración de abajo.

const TOKEN = 'mcp-test-token'
const AHORA = new Date(2026, 9, 6, 12, 0, 0) // 2026-10-06 local → ciclo 2026-10

const CATALOGOS = {
  bancos: ['Edwards', 'BICE', 'Efectivo'],
  tipos: ['Comida', 'Transporte'],
  contextos: ['Personal', 'Polola'],
  grupos: [{ id: 7, nombre: 'COMIDA', subcategorias: [{ id: 70, nombre: 'Restaurantes' }] }],
}

const CLASE = {
  id: 10, alumno_id: 1, alumno: 'Cristóbal Mena', fecha: '2026-10-08', hora_inicio: '19:00', duracion_minutos: 60,
  horas: 1, modalidad: 'presencial', precio_hora: 25000, monto: 25000, estado: 'programada', dictada: false,
  cobro: 'pendiente', pago_id: null, nota: null, notion_status: null, updated_at: '2026-10-06T15:00:00.000Z',
}

function resumenFalso(ciclo, gastado, extra = {}) {
  return {
    ciclo,
    rango: { desde: `${ciclo}-01`, hasta: `${ciclo}-28` },
    dia: 8,
    duracion: 30,
    ingresos: 0,
    previsto: 0,
    gastado,
    restante: -gastado,
    sin_clasificar: 0,
    semaforos: [],
    en_rojo: [],
    hay_presupuesto: false,
    ...extra,
  }
}

const deps = {
  cargarCatalogos: mock(async () => CATALOGOS),
  ejecutarCrearGasto: mock(async () => ({ gastoId: 'nuevo-id', estado: 'pendiente' })),
  obtenerGasto: mock(async () => ({ tipos: ['Comida'], contexto: '', ciclo_financiero: '2026-10' })),
  buscarGastos: mock(async ({ limite, offset }) => ({
    filas: [],
    meta: { total: 60, devueltos: limite, offset, limite, truncado: offset + limite < 60 },
  })),
  resumirGastos: mock(async ({ agrupar_por }) => agregarFilas([], { agrupar_por })),
  resumenCiclo: mock(async ({ ciclo }) => resumenFalso(ciclo, 1000)),
  listarViajes: mock(async () => [
    { id: 'v-peru', nombre: 'Perú 2026', fecha_desde: '2026-10-01', fecha_hasta: '2026-10-10', estado: 'en_curso', presupuesto: null, total_gastos: 50000, n_gastos: 2, por_dia: 5000, pct_ale: 60 },
    { id: 'v-sur', nombre: 'Sur', fecha_desde: '2026-02-01', fecha_hasta: '2026-02-05', estado: 'cerrado', presupuesto: 300000, total_gastos: 0, n_gastos: 0, por_dia: 0, pct_ale: 0 },
  ]),
  resumenViaje: mock(async (id) => ({ viaje: { id, nombre: 'Perú 2026' }, total: 50000, pendientes_revision: 1, por_grupo: [] })),
  crearViaje: mock(async (datos) => ({ viaje: { id: 'v-nuevo', ...datos } })),
  editarViaje: mock(async (id, cambios) => ({ viaje: { id, nombre: 'Sur', fecha_desde: '2026-02-01', fecha_hasta: '2026-02-05', ...cambios } })),
  listarAlumnos: mock(async () => [{ id: 1, nombre: 'Cristóbal Mena', precio_hora_default: 25000, activo: true }]),
  buscarClases: mock(async ({ limite, offset }) => ({
    filas: [CLASE],
    meta: { total: 1, devueltos: 1, offset, limite, truncado: false },
  })),
  resumenClases: mock(async ({ desde, hasta }) => ({ rango: { desde, hasta }, horas_dictadas: 9, deuda_total: 50000, deuda_por_alumno: [] })),
  crearAlumno: mock(async ({ nombre, precio_hora_default }) => ({
    alumno: { id: 2, nombre, precio_hora_default, activo: true }, existente: false, reactivado: false,
  })),
  agendarClase: mock(async () => ({ clase: CLASE })),
  moverClase: mock(async () => ({ clase: CLASE })),
  marcarDictada: mock(async () => ({ clase: { ...CLASE, estado: 'dictada', dictada: true } })),
  marcarCobro: mock(async ({ cobro }) => ({ clases: [{ ...CLASE, estado: 'dictada', dictada: true, cobro }] })),
  cancelarClase: mock(async () => ({ error: 'La clase 10 ya está pagada: no se puede cancelar', code: 'conflicto', status: 409 })),
  buscarIngresosSimilares: mock(async () => []),
  crearIngreso: mock(async (d) => ({
    ingreso: { id: 31, fecha: d.fecha, ciclo_financiero: '2026-10', fuente: 'Proyectos propios', monto: d.monto, nota: d.nota || null, origen: d.origen, estado: 'pendiente', fondo: d.fondo || null },
  })),
  resumenIngresosCiclo: mock(async (ciclo) => ({
    ciclo: ciclo || '2026-10', rango: { desde: '2026-09-29', hasta: '2026-10-28' }, fuentes: [],
    totales: { previsto: 0, real: 0, esperado: 0, por_aprobar: 0, fondos: 0 },
  })),
  listarPendientes: mock(async () => [{ id: 31, fuente: 'Proyectos propios', monto: 300000, estado: 'pendiente', origen: 'mcp' }]),
  registrarPago: mock(async ({ claseIds, fecha }) => {
    const pago = { id: 5, alumno_id: 1, fecha, monto: 50000, ingreso_id: 9, ciclo_financiero: '2026-10', clases: claseIds.map(id => ({ id })) }
    const ingreso = { id: 9, fecha, fuente: 'Clases particulares', monto: 50000, origen: 'clases', ciclo_financiero: '2026-10' }
    return { pago, ingreso, pagos: [pago], ingresos: [ingreso] }
  }),
  ahora: () => AHORA,
}

afterEach(() => {
  for (const fn of Object.values(deps)) fn.mockClear?.()
})

function appCon({ token = TOKEN, d = deps } = {}) {
  const app = new Hono()
  app.route('/mcp', createMcpRouter({ token, deps: d }))
  return app
}

async function conectar(app = appCon(), bearer = TOKEN) {
  const client = new Client({ name: 'test', version: '0' })
  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => app.fetch(new Request(url, init)),
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
  })
  await client.connect(transport)
  return client
}

async function llamar(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args })
  return JSON.parse(res.content[0].text)
}

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } },
}

function postCrudo(app, headers = {}) {
  return app.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(INIT),
  })
}

describe('auth /mcp', () => {
  test('sin Bearer → 401 aunque NODE_ENV no sea production', async () => {
    expect(process.env.NODE_ENV).not.toBe('production')
    const res = await postCrudo(appCon())
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ ok: false, error: 'No autorizado', code: 'no_autorizado' })
  })

  test('Bearer incorrecto → 401', async () => {
    const res = await postCrudo(appCon(), { Authorization: 'Bearer otro-token' })
    expect(res.status).toBe(401)
  })

  test('sin MCP_TOKEN configurado → 401 incluso con un Bearer cualquiera', async () => {
    const app = appCon({ token: undefined })
    expect((await postCrudo(app, { Authorization: 'Bearer ' })).status).toBe(401)
    expect((await postCrudo(app, { Authorization: 'Bearer undefined' })).status).toBe(401)
  })

  test('no acepta otros tokens de la app', async () => {
    const res = await postCrudo(appCon({ token: TOKEN }), { Authorization: `Bearer ${process.env.INGESTA_TOKEN || 'x'}` })
    expect(res.status).toBe(401)
  })

  test('el gate global deja /mcp a cargo de su propio token', async () => {
    const { createAuthMiddleware } = await import('../auth.js')
    const app = new Hono()
    app.use('*', createAuthMiddleware('access-token'))
    app.route('/mcp', createMcpRouter({ token: TOKEN, deps }))
    const res = await app.request('/mcp?t=access-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(INIT),
    })
    expect(res.status).toBe(401)
  })

  test('GET → 405 (stateless, sin SSE)', async () => {
    const res = await appCon().request('/mcp', { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(res.status).toBe(405)
  })
})

describe('descubrimiento', () => {
  test('expone exactamente las 32 tools (6 de gastos + 4 de viajes + 10 de clases + 2 de ingresos + 10 de propuestas y lectura), sin escrituras extra', async () => {
    const client = await conectar()
    const { tools } = await client.listTools()
    expect(tools.map(t => t.name).sort()).toEqual([
      'agendar_clase', 'buscar_clases', 'buscar_gastos', 'cambiar_estado_viaje', 'cancelar_clase', 'comparar_periodos', 'crear_alumno',
      'crear_gasto', 'crear_viaje', 'listar_alumnos', 'listar_catalogos', 'listar_viajes', 'marcar_cobro', 'marcar_dictada', 'mover_clase', 'registrar_ingreso',
      'registrar_pago', 'resumen_clases', 'resumen_ingresos', 'resumen_presupuesto', 'resumen_viaje', 'resumir_gastos',
      'consultar', 'listar_propuestas', 'proponer_cambio_clases', 'proponer_cambio_configuracion', 'proponer_cambio_fondos',
      'proponer_cambio_gastos', 'proponer_cambio_ingresos', 'proponer_cambio_presupuesto', 'proponer_cambio_tarjeta', 'proponer_cambio_viajes',
    ].sort())
    const escrituras = [
      'proponer_cambio_clases', 'proponer_cambio_configuracion', 'proponer_cambio_fondos', 'proponer_cambio_gastos',
      'proponer_cambio_ingresos', 'proponer_cambio_presupuesto', 'proponer_cambio_tarjeta', 'proponer_cambio_viajes',
      'crear_gasto', 'crear_viaje', 'cambiar_estado_viaje', 'crear_alumno', 'agendar_clase', 'mover_clase', 'marcar_dictada', 'marcar_cobro', 'cancelar_clase', 'registrar_pago', 'registrar_ingreso']
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object')
      expect(t.description.length).toBeGreaterThan(80)
      expect(t.annotations.readOnlyHint).toBe(!escrituras.includes(t.name))
      if (!t.annotations.readOnlyHint) expect(t.annotations.destructiveHint).toBe(false)
    }
    await client.close()
  })

  test('ninguna tool borra, deshace, reabre, aprueba ni edita directo: toda escritura queda pendiente o es una propuesta', async () => {
    const client = await conectar()
    const { tools } = await client.listTools()
    for (const t of tools) {
      expect(t.name).not.toMatch(/borrar|eliminar|deshacer|reabrir|confirmar|aprobar|descartar|editar|presupuesto_/)
    }
    await client.close()
  })

  test('tool desconocida → no_encontrado', async () => {
    const client = await conectar()
    expect(await llamar(client, 'editar_gasto', { id: 'x' })).toMatchObject({ ok: false, code: 'no_encontrado' })
    await client.close()
  })
})

describe('crear_gasto', () => {
  const base = { fecha: '2026-10-06', motivo: 'Sushi', monto: 23500, usd: 0, banco: 'edwards' }

  test('éxito: banco canónico, origen mcp, estado pendiente', async () => {
    const client = await conectar()
    const r = await llamar(client, 'crear_gasto', { ...base, tipos: ['comida', 'Inventado'], contexto: 'nadie' })
    expect(r.ok).toBe(true)
    expect(r.data).toMatchObject({
      id: 'nuevo-id', estado: 'pendiente', banco: 'Edwards', monto: 23500, usd: 0,
      ciclo_financiero: '2026-10', tipos: ['Comida'],
    })
    expect(r.data.mensaje).toContain('pendiente')
    expect(r.data.mensaje).not.toMatch(/quedó confirmado/i)
    expect(r.meta).toMatchObject({ origen: 'mcp', tipos_descartados: ['Inventado'], contexto_descartado: 'nadie' })

    const [catalogos, input, opciones] = deps.ejecutarCrearGasto.mock.calls[0]
    expect(catalogos).toBe(CATALOGOS)
    expect(input).toMatchObject({ banco: 'Edwards', tipos: ['Comida'], contexto: '', ignorar_duplicado: false })
    expect(opciones).toEqual({ origen: 'mcp' })
    await client.close()
  })

  test('banco inválido → validacion con la lista, sin insertar', async () => {
    const client = await conectar()
    const r = await llamar(client, 'crear_gasto', { ...base, banco: 'Transferencia' })
    expect(r).toMatchObject({ ok: false, code: 'validacion' })
    expect(r.error).toContain('Edwards, BICE, Efectivo')
    expect(deps.ejecutarCrearGasto).not.toHaveBeenCalled()
    await client.close()
  })

  test('monto y usd ambiguos: ambos > 0 o ambos 0', async () => {
    const client = await conectar()
    expect(await llamar(client, 'crear_gasto', { ...base, usd: 10 })).toMatchObject({ ok: false, code: 'validacion' })
    expect(await llamar(client, 'crear_gasto', { ...base, monto: 0 })).toMatchObject({ ok: false, code: 'validacion' })
    expect(deps.cargarCatalogos).not.toHaveBeenCalled()
    expect(deps.ejecutarCrearGasto).not.toHaveBeenCalled()
    await client.close()
  })

  test('solo USD es válido', async () => {
    const client = await conectar()
    const r = await llamar(client, 'crear_gasto', { ...base, monto: 0, usd: 12.5 })
    expect(r.ok).toBe(true)
    expect(deps.ejecutarCrearGasto.mock.calls[0][1]).toMatchObject({ monto: 0, usd: 12.5 })
    await client.close()
  })

  test('fecha futura, inexistente o campos fuera de contrato → validacion', async () => {
    const client = await conectar()
    expect(await llamar(client, 'crear_gasto', { ...base, fecha: '2026-10-07' })).toMatchObject({ ok: false, code: 'validacion' })
    expect(await llamar(client, 'crear_gasto', { ...base, fecha: '2026-02-30' })).toMatchObject({ ok: false, code: 'validacion' })
    expect(await llamar(client, 'crear_gasto', { ...base, motivo: '   ' })).toMatchObject({ ok: false, code: 'validacion' })
    for (const extra of [{ estado: 'confirmado' }, { grupo: 'COMIDA' }, { ciclo: '2026-10' }, { es_manual: true }]) {
      expect(await llamar(client, 'crear_gasto', { ...base, ...extra })).toMatchObject({ ok: false, code: 'validacion' })
    }
    expect(deps.ejecutarCrearGasto).not.toHaveBeenCalled()
    await client.close()
  })

  test('duplicado bloqueado → code duplicado con candidatos', async () => {
    deps.ejecutarCrearGasto.mockImplementationOnce(async () => ({
      bloqueado: true,
      candidatos: [{
        gastoId: 'viejo', fecha: '2026-10-05', motivo: 'Sushi', monto: 23500, usd: 0,
        banco: 'Edwards', estado: 'confirmado', origen: 'mail', confianza: 'alta', razon: 'x',
      }],
    }))
    const client = await conectar()
    const r = await llamar(client, 'crear_gasto', base)
    expect(r).toMatchObject({ ok: false, code: 'duplicado' })
    expect(r.data.candidatos).toEqual([{
      id: 'viejo', fecha: '2026-10-05', motivo: 'Sushi', monto: 23500, usd: 0, banco: 'Edwards', estado: 'confirmado',
    }])
    expect(deps.obtenerGasto).not.toHaveBeenCalled()
    await client.close()
  })

  test('error inesperado → interno, sin stack', async () => {
    deps.ejecutarCrearGasto.mockImplementationOnce(async () => { throw new Error('connection refused at 10.0.0.1') })
    const client = await conectar()
    const r = await llamar(client, 'crear_gasto', base)
    expect(r).toEqual({ ok: false, error: 'Error interno al ejecutar la tool', code: 'interno' })
    await client.close()
  })
})

describe('buscar_gastos', () => {
  test('defaults de paginación y meta.truncado', async () => {
    const client = await conectar()
    const r = await llamar(client, 'buscar_gastos', {})
    expect(r.meta).toEqual({ total: 60, devueltos: 20, offset: 0, limite: 20, truncado: true })
    expect(deps.buscarGastos.mock.calls[0][0]).toMatchObject({ orden: 'fecha_desc', limite: 20, offset: 0 })
    await client.close()
  })

  test('limite > 50, rangos invertidos y montos invertidos → validacion', async () => {
    const client = await conectar()
    expect(await llamar(client, 'buscar_gastos', { limite: 51 })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'buscar_gastos', { fecha_desde: '2026-10-05', fecha_hasta: '2026-10-01' })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'buscar_gastos', { monto_min: 10, monto_max: 5 })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'buscar_gastos', { ciclo: '2026-13' })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'buscar_gastos', { estado: 'descartado' })).toMatchObject({ code: 'validacion' })
    expect(deps.buscarGastos).not.toHaveBeenCalled()
    await client.close()
  })
})

describe('resumir_gastos', () => {
  test('USD puro fuera del total; porcentajes por grupo', async () => {
    const filas = [
      { incluido: true, monto: 10000, monto_ciclo: 10000, grupo: 'COMIDA', banco: 'Edwards' },
      { incluido: true, monto: 30000, monto_ciclo: 30000, grupo: 'TRANSPORTE', banco: 'BICE' },
      { incluido: false, monto: 0, usd: 80, monto_ciclo: 0, grupo: null, banco: 'Edwards' }, // USD puro
    ]
    deps.resumirGastos.mockImplementationOnce(async ({ agrupar_por }) => agregarFilas(filas, { agrupar_por }))
    const client = await conectar()
    const r = await llamar(client, 'resumir_gastos', { agrupar_por: 'grupo' })
    expect(r.data).toMatchObject({ total_ciclo: 40000, total_nominal: 40000, cantidad: 2, promedio: 20000, minimo: 10000, maximo: 30000 })
    expect(r.data.grupos).toEqual([
      { clave: 'TRANSPORTE', total_ciclo: 30000, cantidad: 1, porcentaje: 75 },
      { clave: 'COMIDA', total_ciclo: 10000, cantidad: 1, porcentaje: 25 },
    ])
    expect(r.meta).toMatchObject({ agrupar_por: 'grupo', truncado: false })
    await client.close()
  })

  test('agrupar_por motivo no existe', async () => {
    const client = await conectar()
    expect(await llamar(client, 'resumir_gastos', { agrupar_por: 'motivo' })).toMatchObject({ code: 'validacion' })
    await client.close()
  })
})

describe('comparar_periodos', () => {
  test('modo ciclos por defecto: anterior vs actual, total = gastado de resumenCiclo', async () => {
    deps.resumenCiclo.mockImplementation(async ({ ciclo }) => resumenFalso(ciclo, ciclo === '2026-10' ? 150000 : 100000))
    deps.resumirGastos.mockImplementation(async ({ ciclo }) => ({
      ...agregarFilas([], {}),
      cantidad: 3,
      grupos: [{ clave: 'COMIDA', total_ciclo: ciclo === '2026-10' ? 150000 : 100000, cantidad: 3 }],
    }))
    const client = await conectar()
    const r = await llamar(client, 'comparar_periodos', {})
    expect(r.data.a).toMatchObject({ etiqueta: '2026-09', total_ciclo: 100000, cantidad: 3 })
    expect(r.data.b).toMatchObject({ etiqueta: '2026-10', total_ciclo: 150000 })
    expect(r.data.diferencia_absoluta).toBe(50000)
    expect(r.data.diferencia_porcentual).toBe(50)
    expect(r.data.desglose).toEqual([{ clave: 'COMIDA', total_a: 100000, total_b: 150000, diferencia: 50000 }])
    deps.resumenCiclo.mockReset()
    deps.resumenCiclo.mockImplementation(async ({ ciclo }) => resumenFalso(ciclo, 1000))
    deps.resumirGastos.mockReset()
    deps.resumirGastos.mockImplementation(async ({ agrupar_por }) => agregarFilas([], { agrupar_por }))
    await client.close()
  })

  test('modo rangos: a en 0 → diferencia_porcentual null; requiere las 4 fechas', async () => {
    const client = await conectar()
    expect(await llamar(client, 'comparar_periodos', { modo: 'rangos', fecha_desde_a: '2026-09-01' })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'comparar_periodos', { ciclo_a: '2026-09', fecha_desde_a: '2026-09-01' })).toMatchObject({ code: 'validacion' })
    const r = await llamar(client, 'comparar_periodos', {
      modo: 'rangos',
      fecha_desde_a: '2026-09-01', fecha_hasta_a: '2026-09-30',
      fecha_desde_b: '2026-10-01', fecha_hasta_b: '2026-10-06',
      banco: 'BICE',
    })
    expect(r.ok).toBe(true)
    expect(r.data.diferencia_porcentual).toBeNull()
    expect(deps.resumirGastos.mock.calls[0][0]).toMatchObject({ fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30', banco: 'BICE' })
    expect(deps.resumenCiclo).not.toHaveBeenCalled()
    await client.close()
  })
})

describe('resumen_presupuesto', () => {
  test('ciclo default = ciclo actual local; conserva hay_presupuesto=false', async () => {
    const client = await conectar()
    const r = await llamar(client, 'resumen_presupuesto', {})
    expect(deps.resumenCiclo.mock.calls[0][0]).toEqual({ ciclo: '2026-10' })
    expect(r.data).toMatchObject({ ciclo: '2026-10', hay_presupuesto: false, gastado: 1000, previsto: 0 })
    expect(r.meta).toEqual({ ciclo_default: true })
    await client.close()
  })

  test('día 29 ya es el ciclo siguiente', async () => {
    const client = await conectar(appCon({ d: { ...deps, ahora: () => new Date(2026, 9, 29, 9) } }))
    await llamar(client, 'resumen_presupuesto', {})
    expect(deps.resumenCiclo.mock.calls[0][0]).toEqual({ ciclo: '2026-11' })
    await client.close()
  })
})

describe('listar_catalogos', () => {
  test('solo nombres, sin ids internos', async () => {
    const client = await conectar()
    const r = await llamar(client, 'listar_catalogos')
    expect(r.data).toEqual({
      bancos: ['Edwards', 'BICE', 'Efectivo'],
      tipos: ['Comida', 'Transporte'],
      contextos: ['Personal', 'Polola'],
      grupos: [{ nombre: 'COMIDA', subcategorias: ['Restaurantes'] }],
    })
    await client.close()
  })
})

// ─── Integración con la DB real: mismo camino de insert que el chat ─────────

describe('crear_gasto contra Postgres', () => {
  test('inserta por ejecutarCrearGasto con origen mcp y bloquea el duplicado', async () => {
    const { default: sql } = await import('../db/client.js')
    const [banco] = await sql`SELECT nombre FROM catalogo_banco ORDER BY orden LIMIT 1`
    if (!banco) return // catálogo vacío: nada que probar
    // Limpia residuos de corridas cortadas: buscarSimilares los vería como duplicados.
    await sql`DELETE FROM gastos WHERE motivo LIKE 'Test MCP crear %' AND fecha LIKE '2099-%'`
    const motivo = `Test MCP crear ${crypto.randomUUID().slice(0, 8)}`
    const monto = 10000 + Math.floor(Math.random() * 80000)
    const real = { ...depsPorDefecto, ahora: () => new Date(2099, 11, 31, 12) }
    const client = await conectar(appCon({ d: real }))
    try {
      const args = { fecha: '2099-07-10', motivo, monto, banco: banco.nombre.toUpperCase() }
      const r = await llamar(client, 'crear_gasto', args)
      expect(r.ok).toBe(true)
      expect(r.data.ciclo_financiero).toBe('2099-07')
      const [fila] = await sql`SELECT estado, origen, es_manual, banco FROM gastos WHERE id = ${r.data.id}`
      expect(fila).toEqual({ estado: 'pendiente', origen: 'mcp', es_manual: false, banco: banco.nombre })

      const dup = await llamar(client, 'crear_gasto', args)
      expect(dup.code).toBe('duplicado')
      expect(dup.data.candidatos.map(c => c.id)).toContain(r.data.id)
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM gastos WHERE motivo = ${motivo}`
      expect(n).toBe(1)
    } finally {
      await sql`DELETE FROM gastos WHERE motivo = ${motivo}`
      await client.close()
    }
  }, 30000)
})

// ─── Clases particulares ─────────────────────────────────────────────────────

describe('tools de clases', () => {
  test('listar_alumnos y buscar_clases: forma { ok, data, meta } y paginación default', async () => {
    const client = await conectar()
    const alumnos = await llamar(client, 'listar_alumnos')
    expect(alumnos).toMatchObject({ ok: true, data: [{ nombre: 'Cristóbal Mena' }], meta: { total: 1 } })
    expect(deps.listarAlumnos.mock.calls[0][0]).toEqual({ incluirInactivos: true })

    const clases = await llamar(client, 'buscar_clases', { alumno: 'mena', cobro: 'pendiente', actualizada_desde: '2026-10-01T00:00:00-03:00' })
    expect(clases).toMatchObject({ ok: true, data: [{ id: 10 }], meta: { limite: 50, offset: 0 } })
    expect(deps.buscarClases.mock.calls[0][0]).toMatchObject({ alumno: 'mena', cobro: 'pendiente', limite: 50 })
    expect(await llamar(client, 'buscar_clases', { limite: 101 })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'buscar_clases', { estado: 'borrada' })).toMatchObject({ code: 'validacion' })
    await client.close()
  })

  test('resumen_clases sin rango usa el mes calendario actual', async () => {
    const client = await conectar()
    const r = await llamar(client, 'resumen_clases')
    expect(r).toMatchObject({ ok: true, meta: { rango_default: true } })
    expect(deps.resumenClases.mock.calls[0][0]).toEqual({ desde: '2026-10-01', hasta: '2026-10-31' })
    await client.close()
  })

  test('crear_alumno: precio default 25000; existente se informa en meta', async () => {
    const client = await conectar()
    const r = await llamar(client, 'crear_alumno', { nombre: 'Baltazar Martinić' })
    expect(r).toMatchObject({ ok: true, data: { precio_hora_default: 25000 }, meta: { existente: false } })
    deps.crearAlumno.mockImplementationOnce(async () => ({
      alumno: { id: 1, nombre: 'Cristóbal Mena', precio_hora_default: 25000, activo: true }, existente: true, reactivado: false,
    }))
    expect(await llamar(client, 'crear_alumno', { nombre: 'cristóbal mena', precio_hora: 30000 }))
      .toMatchObject({ ok: true, data: { id: 1 }, meta: { existente: true } })
    await client.close()
  })

  test('agendar_clase convierte horas a minutos y valida hora/horas/campos extra', async () => {
    const client = await conectar()
    const base = { alumno: 'Cristóbal Mena', fecha: '2026-10-20', hora: '19:00' }
    expect(await llamar(client, 'agendar_clase', { ...base, horas: 1.5, modalidad: 'online' })).toMatchObject({ ok: true, data: { id: 10 } })
    expect(deps.agendarClase.mock.calls[0][0]).toMatchObject({
      alumno: 'Cristóbal Mena', hora_inicio: '19:00', duracion_minutos: 90, modalidad: 'online', precio_hora: undefined,
    })
    expect(await llamar(client, 'agendar_clase', { ...base, hora: '7pm' })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'agendar_clase', { ...base, horas: 0 })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'agendar_clase', { ...base, horas: 1.1 })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'agendar_clase', { ...base, estado: 'dictada' })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'agendar_clase', { fecha: '2026-10-20', hora: '19:00' })).toMatchObject({ code: 'validacion' })
    expect(deps.agendarClase).toHaveBeenCalledTimes(1)
    await client.close()
  })

  test('agendar_clase repetida → conflicto con clase_id', async () => {
    deps.agendarClase.mockImplementationOnce(async () => ({ error: 'Ya hay una clase', code: 'conflicto', status: 409, clase_id: 10 }))
    const client = await conectar()
    expect(await llamar(client, 'agendar_clase', { alumno: 'X', fecha: '2026-10-20', hora: '19:00' }))
      .toEqual({ ok: false, error: 'Ya hay una clase', code: 'conflicto', data: { clase_id: 10 } })
    await client.close()
  })

  test('mover_clase exige al menos un cambio; errores de dominio salen con su code', async () => {
    const client = await conectar()
    expect(await llamar(client, 'mover_clase', { clase_id: 10 })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'mover_clase', { clase_id: 10, horas: 2 })).toMatchObject({ ok: true })
    expect(deps.moverClase.mock.calls[0]).toEqual([10, {
      fecha: undefined, hora_inicio: undefined, duracion_minutos: 120, modalidad: undefined, precio_hora: undefined,
    }])
    deps.moverClase.mockImplementationOnce(async () => ({ error: 'No existe la clase 99', code: 'no_encontrado', status: 404 }))
    expect(await llamar(client, 'mover_clase', { clase_id: 99, hora: '10:00' })).toMatchObject({ ok: false, code: 'no_encontrado' })
    await client.close()
  })

  test('marcar_dictada y cancelar_clase delegan; cancelar una pagada → conflicto', async () => {
    const client = await conectar()
    expect(await llamar(client, 'marcar_dictada', { clase_id: 10 })).toMatchObject({ ok: true, data: { estado: 'dictada' } })
    expect(await llamar(client, 'cancelar_clase', { clase_id: 10 })).toMatchObject({ ok: false, code: 'conflicto' })
    await client.close()
  })

  test('marcar_cobro delega clase_ids y cobro; pagado no es un cobro válido acá', async () => {
    const client = await conectar()
    const r = await llamar(client, 'marcar_cobro', { clase_ids: [10, 11], cobro: 'cobrado' })
    expect(r).toMatchObject({ ok: true, data: { clases: [{ cobro: 'cobrado' }] } })
    expect(deps.marcarCobro.mock.calls.at(-1)[0]).toEqual({ claseIds: [10, 11], cobro: 'cobrado' })
    expect(await llamar(client, 'marcar_cobro', { clase_ids: [10], cobro: 'pagado' })).toMatchObject({ code: 'validacion' })
    await client.close()
  })

  test('registrar_pago con clases de meses distintos informa que quedan varios pagos por confirmar', async () => {
    const p1 = { id: 5, monto: 25000, ciclo_financiero: '2026-10' }
    const p2 = { id: 6, monto: 25000, ciclo_financiero: '2026-11' }
    deps.registrarPago.mockImplementationOnce(async () => ({ pago: p1, ingreso: { id: 9 }, pagos: [p1, p2], ingresos: [{ id: 9 }, { id: 10 }] }))
    const client = await conectar()
    const r = await llamar(client, 'registrar_pago', { clase_ids: [10, 11], fecha: '2026-10-06' })
    expect(r).toMatchObject({ ok: true, data: { pagos: [{ id: 5 }, { id: 6 }], mensaje: expect.stringContaining('2 pagos por confirmar') } })
    await client.close()
  })

  test('registrar_pago pasa ids, fecha y hoy local del servidor', async () => {
    const client = await conectar()
    const r = await llamar(client, 'registrar_pago', { clase_ids: [10, 11], fecha: '2026-10-06' })
    expect(r).toMatchObject({ ok: true, data: { pago: { id: 5, monto: 50000 }, ingreso: { origen: 'clases' } } })
    // El pago por MCP siempre queda por confirmar: lo aprueba un humano en /ingresos.
    expect(deps.registrarPago.mock.calls[0][0]).toEqual({ claseIds: [10, 11], fecha: '2026-10-06', monto: undefined, porConfirmar: true, hoy: '2026-10-06' })
    expect(r).toMatchObject({ meta: { por_confirmar: true }, data: { mensaje: expect.stringContaining('por confirmar'), pagos: [{ id: 5 }], ingresos: [{ id: 9 }] } })
    expect(await llamar(client, 'registrar_pago', { clase_ids: [], fecha: '2026-10-06' })).toMatchObject({ code: 'validacion' })
    await client.close()
  })
})

describe('tools de ingresos', () => {
  test('registrar_ingreso: queda pendiente (origen mcp), nunca confirmado', async () => {
    const client = await conectar()
    const r = await llamar(client, 'registrar_ingreso', { fuente: 'proyectos propios', monto: 300000, fecha: '2026-10-05', nota: 'Landing' })
    expect(r).toMatchObject({ ok: true, data: { estado: 'pendiente', origen: 'mcp', mensaje: expect.stringContaining('pendiente de aprobación') }, meta: { origen: 'mcp' } })
    expect(deps.crearIngreso.mock.calls[0][0]).toEqual({
      fecha: '2026-10-05', fuente: 'proyectos propios', monto: 300000, nota: 'Landing', fondo: undefined, origen: 'mcp',
    })
    await client.close()
  })

  test('registrar_ingreso valida monto entero, fecha futura/inexistente y campos extra', async () => {
    const client = await conectar()
    const base = { fuente: 'Mesada', monto: 115000, fecha: '2026-10-05' }
    expect(await llamar(client, 'registrar_ingreso', { ...base, monto: 1000.5 })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'registrar_ingreso', { ...base, monto: 0 })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'registrar_ingreso', { ...base, fecha: '2026-10-07' })).toMatchObject({ code: 'validacion', error: expect.stringContaining('futura') })
    expect(await llamar(client, 'registrar_ingreso', { ...base, fecha: '2026-02-30' })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'registrar_ingreso', { ...base, estado: 'confirmado' })).toMatchObject({ code: 'validacion' })
    expect(await llamar(client, 'registrar_ingreso', { ...base, origen: 'manual' })).toMatchObject({ code: 'validacion' })
    expect(deps.crearIngreso).not.toHaveBeenCalled()
    await client.close()
  })

  test('registrar_ingreso: posible duplicado → code duplicado con candidatos, sin insertar', async () => {
    deps.buscarIngresosSimilares.mockImplementationOnce(async () => [{ id: 7, fuente: 'Mesada', monto: 115000, fecha: '2026-10-03', estado: 'confirmado' }])
    const client = await conectar()
    const base = { fuente: 'Mesada', monto: 115000, fecha: '2026-10-05' }
    const r = await llamar(client, 'registrar_ingreso', base)
    expect(r).toMatchObject({ ok: false, code: 'duplicado', data: { candidatos: [{ id: 7 }] } })
    expect(deps.crearIngreso).not.toHaveBeenCalled()
    // Con la confirmación del usuario se reintenta y se salta la revisión.
    expect(await llamar(client, 'registrar_ingreso', { ...base, ignorar_duplicado: true })).toMatchObject({ ok: true })
    expect(deps.buscarIngresosSimilares).toHaveBeenCalledTimes(1)
    await client.close()
  })

  test('registrar_ingreso: errores del dominio salen con su code y la lista de fuentes válidas', async () => {
    deps.crearIngreso.mockImplementationOnce(async () => ({
      error: 'La fuente "Lotería" no existe en el catálogo.', code: 'validacion', status: 400, validas: ['Mesada', 'Otros'],
    }))
    const client = await conectar()
    const r = await llamar(client, 'registrar_ingreso', { fuente: 'Lotería', monto: 5000, fecha: '2026-10-05' })
    expect(r).toEqual({ ok: false, error: 'La fuente "Lotería" no existe en el catálogo.', code: 'validacion', data: { fuentes_validas: ['Mesada', 'Otros'] } })
    await client.close()
  })

  test('resumen_ingresos: ciclo default, pendientes incluidos; ciclo inválido → validacion', async () => {
    const client = await conectar()
    const r = await llamar(client, 'resumen_ingresos')
    expect(r).toMatchObject({ ok: true, data: { ciclo: '2026-10', pendientes: [{ id: 31 }] }, meta: { ciclo_default: true } })
    expect(deps.resumenIngresosCiclo.mock.calls[0]).toEqual([undefined, { hoy: '2026-10-06' }])
    expect(await llamar(client, 'resumen_ingresos', { ciclo: '2026-09' })).toMatchObject({ ok: true, meta: { ciclo_default: false } })
    expect(await llamar(client, 'resumen_ingresos', { ciclo: '2026-13' })).toMatchObject({ code: 'validacion' })
    deps.resumenIngresosCiclo.mockImplementationOnce(async () => ({ error: 'ciclo debe ser YYYY-MM', status: 400, code: 'validacion' }))
    expect(await llamar(client, 'resumen_ingresos', { ciclo: '2026-10' })).toMatchObject({ ok: false, code: 'validacion' })
    await client.close()
  })
})

// Necesita una base descartable: CLASES_TEST_DATABASE_URL=postgres://… (nunca DATABASE_URL).
const URL_TEST_CLASES = process.env.CLASES_TEST_DATABASE_URL
describe.skipIf(!URL_TEST_CLASES || URL_TEST_CLASES === process.env.DATABASE_URL)('clases por MCP contra Postgres', () => {
  test('crear_alumno → agendar → marcar_dictada → registrar_pago crea el ingreso; deuda en resumen', async () => {
    const postgres = (await import('postgres')).default
    const clases = await import('../clases/clases.js')
    const { migrateIngresos } = await import('../db/migrate-ingresos.js')
    const { migrateClases } = await import('../db/migrate-clases.js')
    const db = postgres(URL_TEST_CLASES, { max: 2, onnotice: () => {} })
    try {
      await migrateIngresos(db)
      await migrateClases(db)
      await db`TRUNCATE pago_clase, pago, clase, alumno, familia, ingreso RESTART IDENTITY CASCADE`
      const conDb = (fn) => (...args) => fn(...args, db)
      const ingresos = await import('../ingresos.js')
      const ciclo = await import('../ingresosCiclo.js')
      const depsDb = {
        ...depsPorDefecto,
        listarAlumnos: (o) => clases.listarAlumnos(o, db),
        buscarClases: conDb(clases.buscarClases),
        resumenClases: conDb(clases.resumenClases),
        crearAlumno: conDb(clases.crearAlumno),
        agendarClase: conDb(clases.agendarClase),
        moverClase: (id, c) => clases.moverClase(id, c, db),
        marcarDictada: (id) => clases.marcarDictada(id, db),
        cancelarClase: (id) => clases.cancelarClase(id, db),
        registrarPago: conDb(clases.registrarPago),
        buscarIngresosSimilares: conDb(ingresos.buscarIngresosSimilares),
        crearIngreso: conDb(ingresos.crearIngreso),
        resumenIngresosCiclo: (c, o) => ciclo.resumenIngresosCiclo(c, o, db),
        listarPendientes: () => ciclo.listarPendientes(db),
        ahora: () => AHORA,
      }
      const client = await conectar(appCon({ d: depsDb }))
      await llamar(client, 'crear_alumno', { nombre: 'Julieta Chinetti' })
      const ids = []
      for (const fecha of ['2026-10-01', '2026-10-03']) {
        const r = await llamar(client, 'agendar_clase', { alumno: 'Julieta Chinetti', fecha, hora: '18:00' })
        ids.push(r.data.id)
        expect((await llamar(client, 'marcar_dictada', { clase_id: r.data.id })).ok).toBe(true)
      }
      const resumen = await llamar(client, 'resumen_clases')
      expect(resumen.data.deuda_por_alumno).toEqual([{
        alumno_id: 1, alumno: 'Julieta Chinetti', familia_id: null, familia: null,
        deuda: 50000, sin_pedir: 50000, ya_cobrado: 0, por_confirmar: 0, desde: '2026-10-01', clases: 2,
      }])
      expect(resumen.data.deuda_por_familia[0]).toMatchObject({ nombre: 'Julieta Chinetti', deuda: 50000 })

      const pago = await llamar(client, 'registrar_pago', { clase_ids: ids, fecha: '2026-10-06', monto: 50000 })
      // Clases de octubre → ingreso del ciclo de NOVIEMBRE, aunque el pago sea del 6 de octubre.
      expect(pago).toMatchObject({ ok: true, data: { ingreso: { fuente: 'Clases particulares', ciclo_financiero: '2026-11', fecha: '2026-10-06' } } })
      // Por MCP el pago y su ingreso quedan PENDIENTES: las clases siguen sin cobrar y en la deuda.
      expect(pago.data.pago).toMatchObject({ estado: 'pendiente' })
      const [ing] = await db`SELECT origen, estado, monto::int FROM ingreso`
      expect(ing).toEqual({ origen: 'clases', estado: 'pendiente', monto: 50000 })
      expect((await db`SELECT DISTINCT cobro FROM clase`).map(x => x.cobro)).toEqual(['pendiente'])
      const despues = await llamar(client, 'resumen_clases')
      expect(despues.data).toMatchObject({ cobrado: 0, deuda_total: 50000, por_confirmar_total: 50000 })
      expect(await llamar(client, 'cancelar_clase', { clase_id: ids[0] })).toMatchObject({ code: 'conflicto' })
      expect(await llamar(client, 'registrar_pago', { clase_ids: ids, fecha: '2026-10-06' })).toMatchObject({ code: 'conflicto' })

      // El humano lo aprueba en /ingresos (acá, por el dominio): recién ahí queda cobrado.
      expect((await ciclo.aprobarIngreso((await db`SELECT id FROM ingreso`)[0].id, db)).ingreso.estado).toBe('confirmado')
      expect((await db`SELECT DISTINCT cobro FROM clase`).map(x => x.cobro)).toEqual(['pagado'])
      expect((await llamar(client, 'resumen_clases')).data).toMatchObject({ cobrado: 50000, deuda_total: 0 })
      await client.close()
    } finally {
      await db.end({ timeout: 5 })
    }
  })
})

describe('viajes', () => {
  const base = { fecha: '2026-10-06', motivo: 'Ceviche', monto: 18000, usd: 0, banco: 'edwards' }

  test('crear_gasto con viaje por nombre parcial → pasa viaje_id', async () => {
    const client = await conectar()
    const r = await llamar(client, 'crear_gasto', { ...base, viaje: 'perú' })
    expect(r.ok).toBe(true)
    const [, input] = deps.ejecutarCrearGasto.mock.calls[0]
    expect(input.viaje_id).toBe('v-peru')
    await client.close()
  })

  test('crear_gasto con viaje inexistente → validacion, sin insertar', async () => {
    const client = await conectar()
    const r = await llamar(client, 'crear_gasto', { ...base, viaje: 'Japón' })
    expect(r).toMatchObject({ ok: false, code: 'validacion' })
    expect(r.error).toContain('Perú 2026')
    expect(deps.ejecutarCrearGasto).not.toHaveBeenCalled()
    await client.close()
  })

  test('crear_gasto sin viaje → no fuerza viaje_id (autodetección en el server)', async () => {
    const client = await conectar()
    await llamar(client, 'crear_gasto', base)
    const [, input] = deps.ejecutarCrearGasto.mock.calls[0]
    expect('viaje_id' in input).toBe(false)
    await client.close()
  })

  test('listar_viajes devuelve nombre, estado, total, por día y % ALE', async () => {
    const client = await conectar()
    const r = await llamar(client, 'listar_viajes', {})
    expect(r.ok).toBe(true)
    expect(r.data[0]).toMatchObject({ nombre: 'Perú 2026', estado: 'en_curso', total_gastado: 50000, por_dia: 5000, pct_ale: 60 })
    await client.close()
  })

  test('resumen_viaje resuelve el nombre y devuelve el detalle', async () => {
    const client = await conectar()
    const r = await llamar(client, 'resumen_viaje', { viaje: 'perú' })
    expect(r.ok).toBe(true)
    expect(deps.resumenViaje).toHaveBeenCalledWith('v-peru')
    expect(r.data).toMatchObject({ total: 50000, pendientes_revision: 1 })
    expect(await llamar(client, 'resumen_viaje', { viaje: 'Japón' })).toMatchObject({ ok: false, code: 'validacion' })
    await client.close()
  })

  test('buscar_gastos y resumir_gastos filtran por viaje (nombre → viaje_id)', async () => {
    const client = await conectar()
    await llamar(client, 'buscar_gastos', { viaje: 'sur' })
    expect(deps.buscarGastos.mock.calls[0][0]).toMatchObject({ viaje_id: 'v-sur' })
    expect(deps.buscarGastos.mock.calls[0][0]).not.toHaveProperty('viaje')
    await llamar(client, 'resumir_gastos', { viaje: 'Perú 2026' })
    expect(deps.resumirGastos.mock.calls[0][0]).toMatchObject({ viaje_id: 'v-peru' })
    expect(await llamar(client, 'buscar_gastos', { viaje: 'nada' })).toMatchObject({ ok: false, code: 'validacion' })
    await client.close()
  })

  test('resumir_gastos agrupar_por viaje traduce el id al nombre', async () => {
    const filas = [
      { incluido: true, monto: 30000, monto_ciclo: 30000, viaje_id: 'v-peru' },
      { incluido: true, monto: 10000, monto_ciclo: 10000, viaje_id: null },
    ]
    deps.resumirGastos.mockImplementationOnce(async ({ agrupar_por }) => agregarFilas(filas, { agrupar_por }))
    const client = await conectar()
    const r = await llamar(client, 'resumir_gastos', { agrupar_por: 'viaje' })
    expect(r.data.grupos.map(g => g.clave)).toEqual(['Perú 2026', '(sin viaje)'])
    await client.close()
  })

  test('crear_viaje: crea, rechaza nombre repetido, fechas invertidas y estado cerrado', async () => {
    const client = await conectar()
    const ok = await llamar(client, 'crear_viaje', { nombre: 'Japón', fecha_desde: '2027-03-01', fecha_hasta: '2027-03-15' })
    expect(ok.ok).toBe(true)
    expect(deps.crearViaje.mock.calls[0][0]).toMatchObject({ nombre: 'Japón', estado: 'planificado' })
    expect(await llamar(client, 'crear_viaje', { nombre: 'perú 2026', fecha_desde: '2027-03-01', fecha_hasta: '2027-03-15' }))
      .toMatchObject({ ok: false, code: 'conflicto' })
    expect(await llamar(client, 'crear_viaje', { nombre: 'X', fecha_desde: '2027-03-15', fecha_hasta: '2027-03-01' }))
      .toMatchObject({ ok: false, code: 'validacion' })
    expect(await llamar(client, 'crear_viaje', { nombre: 'X', fecha_desde: '2027-03-01', fecha_hasta: '2027-03-02', estado: 'cerrado' }))
      .toMatchObject({ ok: false, code: 'validacion' })
    expect(deps.crearViaje).toHaveBeenCalledTimes(1)
    await client.close()
  })

  test('crear_viaje en curso que se cruza con otro en curso → aviso', async () => {
    const client = await conectar()
    const r = await llamar(client, 'crear_viaje', { nombre: 'Cusco', fecha_desde: '2026-10-05', fecha_hasta: '2026-10-08', estado: 'en_curso' })
    expect(r.ok).toBe(true)
    expect(r.meta.aviso).toContain('Perú 2026')
    await client.close()
  })

  test('cambiar_estado_viaje: cambia, es idempotente y no acepta otros campos', async () => {
    const client = await conectar()
    const r = await llamar(client, 'cambiar_estado_viaje', { viaje: 'Sur', estado: 'en_curso' })
    expect(r.ok).toBe(true)
    expect(deps.editarViaje).toHaveBeenCalledWith('v-sur', { estado: 'en_curso' })
    expect(r.data).toMatchObject({ estado: 'en_curso', estado_anterior: 'cerrado', cambio: true })

    const igual = await llamar(client, 'cambiar_estado_viaje', { viaje: 'Perú 2026', estado: 'en_curso' })
    expect(igual.data.cambio).toBe(false)
    expect(deps.editarViaje).toHaveBeenCalledTimes(1)

    expect(await llamar(client, 'cambiar_estado_viaje', { viaje: 'Sur', estado: 'cerrado', presupuesto: 0 }))
      .toMatchObject({ ok: false, code: 'validacion' })
    await client.close()
  })
})
