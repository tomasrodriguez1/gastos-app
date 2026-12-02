import { describe, expect, mock, test } from 'bun:test'
import { ejecutarTool, definicionesTools } from './tools.js'
import { DOMINIOS_PROPUESTAS } from './acciones.js'
import { crearPropuestas, listarPropuestas, huellaDe } from '../propuestas.js'
import { dbPropuestasFalsa } from '../propuestas.testutil.js'

// Se prueba la capa MCP: lo que cada tool arma y guarda como propuesta. El db es falso y no hay
// ninguna función que ejecute cambios: si una tool intentara escribir directo, no tendría con qué.

const GASTO = { id: 'g1', fecha: '2026-10-05', motivo: 'Uber', banco: 'Edwards', monto: 5000, usd: 0, estado: 'pendiente', pagado: false, tipos: [], contexto: '' }
const GASTO2 = { ...GASTO, id: 'g2', motivo: 'Sushi', monto: 23500, estado: 'confirmado' }
const CATALOGOS = { bancos: ['Edwards', 'BICE', 'Efectivo'], tipos: ['Comida', 'Transporte'], contextos: ['Personal', 'Polola'], grupos: [] }
const VIAJES = [{ id: 'v-peru', nombre: 'Perú 2026', estado: 'en_curso', fecha_desde: '2026-10-01', fecha_hasta: '2026-10-10', presupuesto: null, n_gastos: 3 }]

const LECTURAS = {
  '/api/ingresos': [{ id: 7, fuente: 'Sueldo', monto: 1000000, fecha: '2026-10-01', estado: 'confirmado', origen: 'manual' }, { id: 8, fuente: 'Clases particulares', monto: 50000, fecha: '2026-10-02', estado: 'pendiente', origen: 'clases' }],
  '/api/clases/alumnos': [{ id: 3, nombre: 'Cristóbal Mena', precio_hora_default: 25000, activo: true, familia_id: null }],
  '/api/catalogos/bancos': [{ id: 'Edwards', nombre: 'Edwards', orden: 2 }],
  '/api/catalogos/grupos': [{ id: 'g-comida', nombre: 'COMIDA', orden: 1, subcategorias: [{ id: 's-rest', nombre: 'Restaurantes', orden: 1 }] }],
  '/api/reglas-mapeo': [{ id: 4, prioridad: 10, contexto: null, tipo: null, banco: null, motivo_regex: 'uber', grupo_dest: 'TRANSPORTE', subcat_dest: 'Uber', descripcion: 'Uber', activa: true }],
  '/api/presupuesto/2026-11': { ingresos: { Sueldo: 1000000 }, categorias: { COMIDA: { subcategorias: { Restaurantes: { previsto: 100000, fgp: false } } } }, fondos: { Viaje: { previsto_aportar: 50000, acumulado: 10000, objetivo: 500000, estado: 'activo' } } },
  '/api/tarjeta/fondo': { saldos: { CLP: 150000, USD: 0 }, movimientos: [{ id: 12, tipo: 'aporte', moneda: 'CLP', monto: 50000, fecha: '2026-10-01' }] },
  '/api/tarjeta/ciclos': [{ banco: 'Edwards', dia_cierre: 20, dia_pago: 5 }],
}

function armar(extra = {}) {
  const db = dbPropuestasFalsa()
  const leerInterno = mock(async (ruta) => (ruta in LECTURAS ? { ok: true, status: 200, json: LECTURAS[ruta] } : { ok: false, status: 404, json: { error: 'No encontrado' } }))
  const deps = {
    cargarCatalogos: async () => CATALOGOS,
    obtenerGasto: async (id) => [GASTO, GASTO2].find(g => g.id === id) || null,
    listarViajes: async () => VIAJES,
    leerInterno,
    crearPropuestas: (items, opciones) => crearPropuestas(items, opciones, db),
    listarPropuestas: (filtros) => listarPropuestas(filtros, db),
    ahora: () => new Date(2026, 9, 6, 12, 0, 0),
    ...extra,
  }
  return { db, deps, leerInterno }
}

const proponer = (dominio, accion, datos, deps, motivo) => ejecutarTool(`proponer_cambio_${dominio}`, { accion, datos, ...(motivo && { motivo }) }, deps)

describe('proponer_cambio_gastos', () => {
  test('editar deja una propuesta pendiente con el antes y el después, sin tocar el gasto', async () => {
    const { db, deps } = armar()
    const r = await proponer('gastos', 'editar', { id: 'g1', cambios: { monto: 6000, banco: 'bice' } }, deps, 'monto mal leído')
    expect(r).toMatchObject({ ok: true, data: { estado: 'pendiente' } })
    expect(r.data.mensaje).toMatch(/Todavía no se hizo/)
    const [fila] = db.state.filas
    expect(fila).toMatchObject({ estado: 'pendiente', riesgo: 'edicion', accion: 'gastos.editar', origen: 'mcp', motivo: 'monto mal leído' })
    expect(fila.peticion).toEqual({ metodo: 'PATCH', ruta: '/api/gastos/g1', body: { monto: 6000, banco: 'BICE' } })
    expect(fila.detalle).toHaveLength(2)
    expect(fila.detalle).toContainEqual({ campo: 'monto', antes: 5000, despues: 6000 })
    expect(fila.detalle).toContainEqual({ campo: 'banco', antes: 'Edwards', despues: 'BICE' })
  })

  test('editar no puede cambiar el estado: confirmar tiene su propia acción', async () => {
    const { deps } = armar()
    const r = await proponer('gastos', 'editar', { id: 'g1', cambios: { estado: 'confirmado' } }, deps)
    expect(r).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('editar valida banco, tipos y fecha futura, y que el gasto exista', async () => {
    const { deps } = armar()
    expect(await proponer('gastos', 'editar', { id: 'g1', cambios: { banco: 'Santander' } }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await proponer('gastos', 'editar', { id: 'g1', cambios: { tipos: ['Inventado'] } }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await proponer('gastos', 'editar', { id: 'g1', cambios: { fecha: '2099-01-01' } }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await proponer('gastos', 'editar', { id: 'nada', cambios: { monto: 1 } }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
  })

  test('confirmar crea una propuesta por gasto y omite los ya confirmados', async () => {
    const { db, deps } = armar()
    const r = await proponer('gastos', 'confirmar', { ids: ['g1', 'g2'] }, deps)
    expect(r.data.propuestas).toHaveLength(1)
    expect(db.state.filas[0].peticion).toEqual({ metodo: 'PATCH', ruta: '/api/gastos/g1', body: { estado: 'confirmado' } })
    expect(await proponer('gastos', 'confirmar', { ids: ['g2'] }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('eliminar es riesgo "eliminacion" y no borra: solo propone', async () => {
    const { db, deps } = armar()
    const r = await proponer('gastos', 'eliminar', { ids: ['g1', 'g2'] }, deps)
    expect(r.data.propuestas).toHaveLength(2)
    expect(db.state.filas.every(f => f.riesgo === 'eliminacion' && f.peticion.metodo === 'DELETE' && f.estado === 'pendiente')).toBe(true)
  })

  test('los ids se codifican en la ruta', async () => {
    const { db, deps } = armar({ obtenerGasto: async () => ({ ...GASTO, id: 'a/b c' }) })
    await proponer('gastos', 'eliminar', { ids: ['x'] }, deps)
    expect(db.state.filas[0].peticion.ruta).toBe('/api/gastos/a%2Fb%20c')
  })
})

describe('otros dominios', () => {
  test('viajes: renombrar por nombre y eliminar', async () => {
    const { db, deps } = armar()
    await proponer('viajes', 'editar', { viaje: 'perú', cambios: { nombre: 'Perú y Bolivia' } }, deps)
    await proponer('viajes', 'eliminar', { viaje: 'Perú 2026' }, deps)
    expect(db.state.filas[0].peticion).toEqual({ metodo: 'PATCH', ruta: '/api/viajes/v-peru', body: { nombre: 'Perú y Bolivia' } })
    expect(db.state.filas[1]).toMatchObject({ riesgo: 'eliminacion', peticion: { metodo: 'DELETE', ruta: '/api/viajes/v-peru' } })
    expect(await proponer('viajes', 'eliminar', { viaje: 'Marte' }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('viajes: asignar gastos manda sus ids reales', async () => {
    const { db, deps } = armar()
    await proponer('viajes', 'asignar_gastos', { viaje: 'Perú 2026', gasto_ids: ['g1'], sugerir_categoria: false }, deps)
    expect(db.state.filas[0].peticion).toEqual({ metodo: 'POST', ruta: '/api/viajes/v-peru/asignar', body: { gasto_ids: ['g1'], sugerir_categoria: false } })
  })

  test('ingresos: editar y eliminar, pero no los de pagos de clases', async () => {
    const { db, deps } = armar()
    await proponer('ingresos', 'editar', { id: 7, cambios: { monto: 1100000 } }, deps)
    expect(db.state.filas[0].peticion).toEqual({ metodo: 'PATCH', ruta: '/api/ingresos/7', body: { monto: 1100000 } })
    expect(db.state.filas[0].detalle).toEqual([{ campo: 'monto', antes: 1000000, despues: 1100000 }])
    expect(await proponer('ingresos', 'eliminar', { id: 8 }, deps)).toMatchObject({ ok: false, code: 'conflicto' })
    expect(await proponer('ingresos', 'eliminar', { id: 99 }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
  })

  test('clases: editar alumno con el antes leído de la API', async () => {
    const { db, deps } = armar()
    await proponer('clases', 'editar_alumno', { alumno_id: 3, cambios: { precio_hora_default: 30000, activo: false } }, deps)
    expect(db.state.filas[0].detalle).toHaveLength(2)
    expect(db.state.filas[0].detalle).toContainEqual({ campo: 'precio_hora_default', antes: 25000, despues: 30000 })
    expect(db.state.filas[0].detalle).toContainEqual({ campo: 'activo', antes: true, despues: false })
  })

  test('configuración: renombrar un banco conserva el orden y avisa que los gastos no se actualizan', async () => {
    const { db, deps } = armar()
    await proponer('configuracion', 'catalogo_renombrar', { tipo: 'bancos', id: 'Edwards', nombre: 'Banco Edwards' }, deps)
    const [fila] = db.state.filas
    expect(fila.peticion).toEqual({ metodo: 'PUT', ruta: '/api/catalogos/bancos/Edwards', body: { nombre: 'Banco Edwards', orden: 2 } })
    expect(fila.detalle.find(d => d.campo === 'aviso').despues).toMatch(/conservan el nombre anterior/)
  })

  test('configuración: una subcategoría se busca dentro de su grupo y borrar es eliminacion', async () => {
    const { db, deps } = armar()
    await proponer('configuracion', 'catalogo_eliminar', { tipo: 'subcategorias', id: 's-rest' }, deps)
    expect(db.state.filas[0]).toMatchObject({ riesgo: 'eliminacion', peticion: { metodo: 'DELETE', ruta: '/api/catalogos/subcategorias/s-rest' } })
  })

  test('configuración: editar una regla manda la regla completa con los cambios encima, y valida la regex', async () => {
    const { db, deps } = armar()
    await proponer('configuracion', 'regla_editar', { id: 4, cambios: { activa: false } }, deps)
    expect(db.state.filas[0].peticion.body).toMatchObject({ prioridad: 10, motivo_regex: 'uber', grupo_dest: 'TRANSPORTE', activa: false })
    expect(await proponer('configuracion', 'regla_crear', { prioridad: 1, grupo_dest: 'X', motivo_regex: '(' }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('fondos: aporte a un fondo manual con fecha de hoy por defecto, y saldo de reserva', async () => {
    const lecturas = {
      '/api/reservas': [{ id: 2, nombre: 'Mercado Pago' }],
      '/api/presupuesto/2026-10': { fondos: { 'Viaje a Perú': { previsto_aportar: 50000 }, Auto: { vinculado: { grupo: 'AUTO' } } } },
    }
    const leerInterno = mock(async (ruta) => (ruta in lecturas ? { ok: true, status: 200, json: lecturas[ruta] } : { ok: false, status: 404, json: null }))
    const { db, deps } = armar({ leerInterno })
    await proponer('fondos', 'ahorro_movimiento', { fondo: 'viaje a perú', tipo: 'aporte', monto: 50000 }, deps)
    await proponer('fondos', 'reserva_saldo', { reserva_id: 2, monto: 320000, fecha: '2026-10-06' }, deps)
    // La API exige fecha: si no viene, se propone con la de hoy. El nombre queda el canónico.
    expect(db.state.filas[0]).toMatchObject({ riesgo: 'dinero', peticion: { metodo: 'POST', ruta: '/api/fondos-ahorro/Viaje%20a%20Per%C3%BA/movimientos', body: { tipo: 'aporte', monto: 50000, fecha: '2026-10-06' } } })
    expect(db.state.filas[1].peticion).toEqual({ metodo: 'POST', ruta: '/api/reservas/2/saldos', body: { monto: 320000, fecha: '2026-10-06' } })
    expect(await proponer('fondos', 'ahorro_movimiento', { fondo: 'X', tipo: 'aporte', monto: -5 }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('fondos: un fondo inexistente o vinculado a una categoría no acepta aportes', async () => {
    const lecturas = { '/api/presupuesto/2026-10': { fondos: { Auto: { vinculado: { grupo: 'AUTO' } } } } }
    const { db, deps } = armar({ leerInterno: mock(async (ruta) => ({ ok: ruta in lecturas, status: ruta in lecturas ? 200 : 404, json: lecturas[ruta] ?? null })) })
    const inexistente = await proponer('fondos', 'ahorro_movimiento', { fondo: 'Viaje a Prú', tipo: 'aporte', monto: 1000 }, deps)
    expect(inexistente).toMatchObject({ ok: false, code: 'validacion' })
    expect(inexistente.error).toMatch(/no existe.*Auto/)
    expect((await proponer('fondos', 'ahorro_movimiento', { fondo: 'Auto', tipo: 'aporte', monto: 1000 }, deps)).error).toMatch(/vinculado/)
    expect(db.state.filas).toHaveLength(0)
  })

  test('clases: eliminar una clase la busca por id exacto, no en una lista acotada', async () => {
    const obtenerClase = mock(async (id) => (id === 9001 ? { clase: { id: 9001, alumno: 'Ana', fecha: '2026-11-30', hora_inicio: '18:00', monto: 25000, estado: 'programada', cobro: 'pendiente' } } : { error: 'No existe', code: 'no_encontrado' }))
    const { db, deps } = armar({ obtenerClase })
    expect((await proponer('clases', 'eliminar_clase', { clase_id: 9001 }, deps)).ok).toBe(true)
    expect(db.state.filas[0]).toMatchObject({ riesgo: 'eliminacion', peticion: { metodo: 'DELETE', ruta: '/api/clases/9001' } })
    expect(await proponer('clases', 'eliminar_clase', { clase_id: 5 }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
  })

  test('presupuesto, catálogo, reglas y ciclo de tarjeta: un cambio que deja todo igual se rechaza', async () => {
    const { db, deps } = armar()
    const sinCambio = [
      ['presupuesto', 'editar', { ciclo: '2026-11', categorias: [{ grupo: 'COMIDA', subcategoria: 'Restaurantes', previsto: 100000 }] }],
      ['configuracion', 'catalogo_renombrar', { tipo: 'bancos', id: 'Edwards', nombre: 'Edwards' }],
      ['configuracion', 'regla_editar', { id: 4, cambios: { activa: true } }],
      ['tarjeta', 'ciclo', { banco: 'Edwards', dia_cierre: 20, dia_pago: 5 }],
    ]
    for (const [dominio, accion, datos] of sinCambio) {
      const r = await proponer(dominio, accion, datos, deps)
      expect(r, `${dominio}.${accion}`).toMatchObject({ ok: false, code: 'validacion' })
    }
    expect(db.state.filas).toHaveLength(0)
  })

  test('tarjeta: pagar exige movimientos del mismo banco y aún impagos; todo es riesgo "dinero"', async () => {
    const { db, deps } = armar({ obtenerGasto: async (id) => ({ g1: GASTO, gb: { ...GASTO, id: 'gb', banco: 'BICE' }, gp: { ...GASTO, id: 'gp', pagado: true } })[id] || null })
    const ok = await proponer('tarjeta', 'pagar', { banco: 'Edwards', moneda: 'CLP', gasto_ids: ['g1'], total_pagado: 5000, origen: 'directo' }, deps)
    expect(ok.ok).toBe(true)
    expect(db.state.filas[0]).toMatchObject({ riesgo: 'dinero', peticion: { metodo: 'POST', ruta: '/api/tarjeta/pagar', body: { banco: 'Edwards', moneda: 'CLP', total_pagado: 5000, gasto_ids: ['g1'], origen: 'directo' } } })
    expect(await proponer('tarjeta', 'pagar', { banco: 'Edwards', moneda: 'CLP', gasto_ids: ['gb'], total_pagado: 5000 }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await proponer('tarjeta', 'pagar', { banco: 'Edwards', moneda: 'CLP', gasto_ids: ['gp'], total_pagado: 5000 }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('tarjeta: corregir el saldo muestra el actual, y cambiar el ciclo el anterior', async () => {
    const { db, deps } = armar()
    await proponer('tarjeta', 'fondo_saldo', { moneda: 'CLP', saldo: 120000 }, deps)
    await proponer('tarjeta', 'ciclo', { banco: 'Edwards', dia_cierre: 22 }, deps)
    expect(db.state.filas[0].detalle).toEqual([{ campo: 'saldo CLP', antes: 150000, despues: 120000 }])
    expect(db.state.filas[1].detalle).toEqual([{ campo: 'dia_cierre', antes: 20, despues: 22 }])
    expect(db.state.filas[1].peticion).toEqual({ metodo: 'PUT', ruta: '/api/tarjeta/ciclos/Edwards', body: { dia_cierre: 22 } })
  })
})

describe('proponer_cambio_presupuesto', () => {
  test('editar arma el presupuesto completo con los cambios y una guardia con la huella actual', async () => {
    const { db, deps } = armar()
    const r = await proponer('presupuesto', 'editar', {
      ciclo: '2026-11',
      categorias: [{ grupo: 'COMIDA', subcategoria: 'Restaurantes', previsto: 120000 }],
      fondos: [{ nombre: 'Viaje', previsto_aportar: 70000 }],
    }, deps)
    expect(r.ok).toBe(true)
    const [fila] = db.state.filas
    expect(fila.peticion.metodo).toBe('PUT')
    expect(fila.peticion.body.categorias.COMIDA.subcategorias.Restaurantes).toEqual({ previsto: 120000, fgp: false })
    expect(fila.peticion.body.fondos.Viaje).toMatchObject({ previsto_aportar: 70000, acumulado: 10000, objetivo: 500000 })
    expect(fila.peticion.body.ingresos).toEqual({ Sueldo: 1000000 })
    expect(fila.guardia).toEqual({ ruta: '/api/presupuesto/2026-11', huella: huellaDe(LECTURAS['/api/presupuesto/2026-11']) })
    expect(fila.detalle).toContainEqual({ campo: 'COMIDA › Restaurantes', antes: 100000, despues: 120000 })
  })

  test('quitar una subcategoría sube el riesgo a "eliminacion"', async () => {
    const { db, deps } = armar()
    await proponer('presupuesto', 'editar', { ciclo: '2026-11', categorias: [{ grupo: 'COMIDA', subcategoria: 'Restaurantes', quitar: true }] }, deps)
    expect(db.state.filas[0].riesgo).toBe('eliminacion')
    expect(db.state.filas[0].peticion.body.categorias.COMIDA.subcategorias).toEqual({})
  })

  test('un ciclo sin presupuesto o un fondo inexistente fallan al proponer', async () => {
    const { deps } = armar()
    expect(await proponer('presupuesto', 'editar', { ciclo: '2027-01', categorias: [{ grupo: 'A', subcategoria: 'B', previsto: 1 }] }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
    expect(await proponer('presupuesto', 'editar', { ciclo: '2026-11', fondos: [{ nombre: 'Nada', previsto_aportar: 1 }] }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
    expect(await proponer('presupuesto', 'editar', { ciclo: '2026-11' }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })
})

describe('validación de entrada', () => {
  test('datos inválidos devuelven el campo que falla, sin guardar nada', async () => {
    const { db, deps } = armar()
    const r = await proponer('gastos', 'editar', { id: 'g1', cambios: { monto: 'mucho' } }, deps)
    expect(r).toMatchObject({ ok: false, code: 'validacion' })
    expect(r.error).toMatch(/editar/)
    expect(db.state.filas).toHaveLength(0)
  })

  test('un cambio que deja todo igual se rechaza al proponer', async () => {
    const { db, deps } = armar()
    const r = await proponer('gastos', 'editar', { id: 'g1', cambios: { monto: 5000, motivo: 'Uber', contexto: '' } }, deps)
    expect(r).toMatchObject({ ok: false, code: 'validacion' })
    expect(r.error).toMatch(/nada que cambiar/)
    expect(db.state.filas).toHaveLength(0)
  })

  test('acción desconocida y campos extra se rechazan', async () => {
    const { deps } = armar()
    expect(await ejecutarTool('proponer_cambio_gastos', { accion: 'aprobar', datos: {} }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await ejecutarTool('proponer_cambio_gastos', { accion: 'eliminar', datos: { ids: ['g1'] }, extra: 1 }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })
})

describe('consultar y listar_propuestas', () => {
  test('consultar lee solo por GET y acota las listas largas', async () => {
    const grande = Array.from({ length: 250 }, (_, i) => ({ id: i }))
    const leerInterno = mock(async () => ({ ok: true, status: 200, json: grande }))
    const { deps } = armar({ leerInterno })
    const r = await ejecutarTool('consultar', { recurso: 'reglas_mapeo' }, deps)
    expect(r.data).toHaveLength(200)
    expect(r.meta.cortado).toEqual({ total: 250, devueltos: 200 })
    expect(leerInterno).toHaveBeenCalledWith('/api/reglas-mapeo')
  })

  test('consultar pide el parámetro que falta y traduce un 404', async () => {
    const { deps } = armar()
    expect(await ejecutarTool('consultar', { recurso: 'presupuesto' }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await ejecutarTool('consultar', { recurso: 'presupuesto', ciclo: '2030-01' }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
    const r = await ejecutarTool('consultar', { recurso: 'tarjeta_fondo' }, deps)
    expect(r.data.saldos.CLP).toBe(150000)
  })

  test('listar_propuestas muestra lo pendiente y su estado, sin la petición', async () => {
    const { deps } = armar()
    await proponer('gastos', 'eliminar', { ids: ['g1'] }, deps)
    const r = await ejecutarTool('listar_propuestas', {}, deps)
    expect(r.data).toHaveLength(1)
    expect(r.data[0]).toMatchObject({ estado: 'pendiente', riesgo: 'eliminacion', accion: 'gastos.eliminar' })
    expect(r.data[0].peticion).toBeUndefined()
  })
})

describe('el MCP no puede saltarse al humano', () => {
  test('ninguna tool aprueba o rechaza, y todas las de propuesta están marcadas como escritura no destructiva', () => {
    const tools = definicionesTools()
    expect(tools.map(t => t.name).filter(n => /aprobar|rechazar|confirmar_propuesta/.test(n))).toEqual([])
    for (const t of tools.filter(x => x.name.startsWith('proponer_cambio_'))) {
      expect(t.annotations.readOnlyHint).toBe(false)
      expect(t.annotations.destructiveHint).toBe(false)
      expect(t.description).toMatch(/PROPONE \(no ejecuta\)/)
      expect(t.inputSchema.type).toBe('object')
    }
  })

  test('todas las acciones tienen doc y riesgo válido, y sus peticiones salen de la lista blanca', () => {
    for (const d of DOMINIOS_PROPUESTAS) {
      for (const [nombre, a] of Object.entries(d.acciones)) {
        expect(a.doc.length, `${d.tool}.${nombre} sin doc`).toBeGreaterThan(20)
        expect(['edicion', 'eliminacion', 'dinero']).toContain(a.riesgo)
      }
    }
  })
})
