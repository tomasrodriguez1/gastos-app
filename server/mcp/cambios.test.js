import { describe, expect, mock, test } from 'bun:test'
import { ejecutarTool, definicionesTools } from './tools.js'
import { DOMINIOS_CAMBIOS, ESCRITURAS_PERMITIDAS, escrituraPermitida } from './acciones.js'

// Se prueba la capa MCP: lo que cada tool cambiar_* manda a la API de la app (escribirInterno falso)
// y con qué autor, para que el historial lo registre como cambio de la IA.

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
  const escrituras = []
  const escribirInterno = mock(async ({ metodo, ruta, body, autor }) => {
    escrituras.push({ metodo, ruta, ...(body !== undefined && { body }), autor })
    return { ok: true, status: 200, json: { ok: true } }
  })
  const leerInterno = mock(async (ruta) => (ruta in LECTURAS ? { ok: true, status: 200, json: LECTURAS[ruta] } : { ok: false, status: 404, json: { error: 'No encontrado' } }))
  const deps = {
    cargarCatalogos: async () => CATALOGOS,
    obtenerGasto: async (id) => [GASTO, GASTO2].find(g => g.id === id) || null,
    listarViajes: async () => VIAJES,
    leerInterno,
    escribirInterno,
    ahora: () => new Date(2026, 9, 6, 12, 0, 0),
    ...extra,
  }
  return { escrituras, deps, leerInterno, escribirInterno }
}

// Lo que llegó a la API, sin el autor (se prueba aparte).
const peticiones = (escrituras) => escrituras.map((e) => {
  const p = { ...e }
  delete p.autor
  return p
})
const cambiar = (dominio, accion, datos, deps, motivo) => ejecutarTool(`cambiar_${dominio}`, { accion, datos, ...(motivo && { motivo }) }, deps)

describe('cambiar_gastos', () => {
  test('editar manda el PATCH al tiro, como IA, y devuelve el antes y el después', async () => {
    const { escrituras, deps } = armar()
    const r = await cambiar('gastos', 'editar', { id: 'g1', cambios: { monto: 6000, banco: 'bice' } }, deps, 'monto mal leído')
    expect(r.ok).toBe(true)
    expect(r.data.mensaje).toMatch(/historial/)
    expect(peticiones(escrituras)).toEqual([{ metodo: 'PATCH', ruta: '/api/gastos/g1', body: { monto: 6000, banco: 'BICE' } }])
    expect(escrituras[0].autor).toMatchObject({ actor: 'ia', canal: 'mcp', motivo: 'monto mal leído', grupo: r.data.grupo })
    expect(escrituras[0].autor.titulo).toMatch(/Editar gasto "Uber"/)
    const [hecha] = r.data.hechas
    expect(hecha.detalle).toHaveLength(2)
    expect(hecha.detalle).toContainEqual({ campo: 'monto', antes: 5000, despues: 6000 })
    expect(hecha.detalle).toContainEqual({ campo: 'banco', antes: 'Edwards', despues: 'BICE' })
  })

  test('editar no puede cambiar el estado: confirmar tiene su propia acción', async () => {
    const { escrituras, deps } = armar()
    const r = await cambiar('gastos', 'editar', { id: 'g1', cambios: { estado: 'confirmado' } }, deps)
    expect(r).toMatchObject({ ok: false, code: 'validacion' })
    expect(escrituras).toHaveLength(0)
  })

  test('editar valida banco, tipos y fecha futura, y que el gasto exista', async () => {
    const { escrituras, deps } = armar()
    expect(await cambiar('gastos', 'editar', { id: 'g1', cambios: { banco: 'Santander' } }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await cambiar('gastos', 'editar', { id: 'g1', cambios: { tipos: ['Inventado'] } }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await cambiar('gastos', 'editar', { id: 'g1', cambios: { fecha: '2099-01-01' } }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await cambiar('gastos', 'editar', { id: 'nada', cambios: { monto: 1 } }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
    expect(escrituras).toHaveLength(0)
  })

  test('confirmar hace una petición por gasto, todas en el mismo grupo, y omite los ya confirmados', async () => {
    const { escrituras, deps } = armar()
    const r = await cambiar('gastos', 'confirmar', { ids: ['g1', 'g2'] }, deps)
    expect(r.data.hechas).toHaveLength(1)
    expect(peticiones(escrituras)).toEqual([{ metodo: 'PATCH', ruta: '/api/gastos/g1', body: { estado: 'confirmado' } }])
    expect(await cambiar('gastos', 'confirmar', { ids: ['g2'] }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('eliminar varios: un grupo por llamada', async () => {
    const { escrituras, deps } = armar()
    const r = await cambiar('gastos', 'eliminar', { ids: ['g1', 'g2'] }, deps)
    expect(peticiones(escrituras).map(p => `${p.metodo} ${p.ruta}`)).toEqual(['DELETE /api/gastos/g1', 'DELETE /api/gastos/g2'])
    expect(new Set(escrituras.map(e => e.autor.grupo))).toEqual(new Set([r.data.grupo]))
    const otra = await cambiar('gastos', 'eliminar', { ids: ['g1'] }, deps)
    expect(otra.data.grupo).not.toBe(r.data.grupo)
  })

  test('si una petición falla se corta ahí y dice qué quedó hecho', async () => {
    let n = 0
    const escribirInterno = mock(async () => (++n === 2 ? { ok: false, status: 409, json: { error: 'Choca con algo' } } : { ok: true, status: 200, json: {} }))
    const { deps } = armar({ escribirInterno, obtenerGasto: async (id) => ({ ...GASTO, id }) })
    const r = await cambiar('gastos', 'eliminar', { ids: ['a', 'b', 'c'] }, deps)
    expect(r.ok).toBe(true)
    expect(r.data.hechas).toHaveLength(1)
    expect(r.data.fallo.error).toBe('Choca con algo')
    expect(r.data.sin_hacer).toHaveLength(1)
    expect(escribirInterno).toHaveBeenCalledTimes(2)
  })

  test('si falla la primera, es un error de la tool', async () => {
    const escribirInterno = mock(async () => ({ ok: false, status: 404, json: { error: 'Gasto no encontrado' } }))
    const { deps } = armar({ escribirInterno })
    expect(await cambiar('gastos', 'eliminar', { ids: ['g1'] }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
  })

  test('los ids se codifican en la ruta', async () => {
    const { escrituras, deps } = armar({ obtenerGasto: async () => ({ ...GASTO, id: 'a/b c' }) })
    await cambiar('gastos', 'eliminar', { ids: ['x'] }, deps)
    expect(escrituras[0].ruta).toBe('/api/gastos/a%2Fb%20c')
  })
})

describe('otros dominios', () => {
  test('viajes: renombrar por nombre y eliminar', async () => {
    const { escrituras, deps } = armar()
    await cambiar('viajes', 'editar', { viaje: 'perú', cambios: { nombre: 'Perú y Bolivia' } }, deps)
    await cambiar('viajes', 'eliminar', { viaje: 'Perú 2026' }, deps)
    expect(peticiones(escrituras)).toEqual([
      { metodo: 'PATCH', ruta: '/api/viajes/v-peru', body: { nombre: 'Perú y Bolivia' } },
      { metodo: 'DELETE', ruta: '/api/viajes/v-peru' },
    ])
    expect(await cambiar('viajes', 'eliminar', { viaje: 'Marte' }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('viajes: asignar gastos manda sus ids reales', async () => {
    const { escrituras, deps } = armar()
    await cambiar('viajes', 'asignar_gastos', { viaje: 'Perú 2026', gasto_ids: ['g1'], sugerir_categoria: false }, deps)
    expect(peticiones(escrituras)).toEqual([{ metodo: 'POST', ruta: '/api/viajes/v-peru/asignar', body: { gasto_ids: ['g1'], sugerir_categoria: false } }])
  })

  test('ingresos: editar y eliminar, pero no los de pagos de clases', async () => {
    const { escrituras, deps } = armar()
    const r = await cambiar('ingresos', 'editar', { id: 7, cambios: { monto: 1100000 } }, deps)
    expect(peticiones(escrituras)).toEqual([{ metodo: 'PATCH', ruta: '/api/ingresos/7', body: { monto: 1100000 } }])
    expect(r.data.hechas[0].detalle).toEqual([{ campo: 'monto', antes: 1000000, despues: 1100000 }])
    expect(await cambiar('ingresos', 'eliminar', { id: 8 }, deps)).toMatchObject({ ok: false, code: 'conflicto' })
    expect(await cambiar('ingresos', 'eliminar', { id: 99 }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
  })

  test('clases: editar alumno con el antes leído de la API', async () => {
    const { deps } = armar()
    const r = await cambiar('clases', 'editar_alumno', { alumno_id: 3, cambios: { precio_hora_default: 30000, activo: false } }, deps)
    const { detalle } = r.data.hechas[0]
    expect(detalle).toHaveLength(2)
    expect(detalle).toContainEqual({ campo: 'precio_hora_default', antes: 25000, despues: 30000 })
    expect(detalle).toContainEqual({ campo: 'activo', antes: true, despues: false })
  })

  test('configuración: renombrar un banco conserva el orden y avisa que los gastos no se actualizan', async () => {
    const { escrituras, deps } = armar()
    const r = await cambiar('configuracion', 'catalogo_renombrar', { tipo: 'bancos', id: 'Edwards', nombre: 'Banco Edwards' }, deps)
    expect(peticiones(escrituras)).toEqual([{ metodo: 'PUT', ruta: '/api/catalogos/bancos/Edwards', body: { nombre: 'Banco Edwards', orden: 2 } }])
    expect(r.data.hechas[0].detalle.find(d => d.campo === 'aviso').despues).toMatch(/conservan el nombre anterior/)
  })

  test('configuración: una subcategoría se busca dentro de su grupo', async () => {
    const { escrituras, deps } = armar()
    await cambiar('configuracion', 'catalogo_eliminar', { tipo: 'subcategorias', id: 's-rest' }, deps)
    expect(peticiones(escrituras)).toEqual([{ metodo: 'DELETE', ruta: '/api/catalogos/subcategorias/s-rest' }])
  })

  test('configuración: editar una regla manda la regla completa con los cambios encima, y valida la regex', async () => {
    const { escrituras, deps } = armar()
    await cambiar('configuracion', 'regla_editar', { id: 4, cambios: { activa: false } }, deps)
    expect(escrituras[0].body).toMatchObject({ prioridad: 10, motivo_regex: 'uber', grupo_dest: 'TRANSPORTE', activa: false })
    expect(await cambiar('configuracion', 'regla_crear', { prioridad: 1, grupo_dest: 'X', motivo_regex: '(' }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('fondos: aporte a un fondo manual con fecha de hoy por defecto, y saldo de reserva', async () => {
    const lecturas = {
      '/api/reservas': [{ id: 2, nombre: 'Mercado Pago' }],
      '/api/presupuesto/2026-10': { fondos: { 'Viaje a Perú': { previsto_aportar: 50000 }, Auto: { vinculado: { grupo: 'AUTO' } } } },
    }
    const leerInterno = mock(async (ruta) => (ruta in lecturas ? { ok: true, status: 200, json: lecturas[ruta] } : { ok: false, status: 404, json: null }))
    const { escrituras, deps } = armar({ leerInterno })
    await cambiar('fondos', 'ahorro_movimiento', { fondo: 'viaje a perú', tipo: 'aporte', monto: 50000 }, deps)
    await cambiar('fondos', 'reserva_saldo', { reserva_id: 2, monto: 320000, fecha: '2026-10-06' }, deps)
    // La API exige fecha: si no viene, va la de hoy. El nombre queda el canónico.
    expect(peticiones(escrituras)).toEqual([
      { metodo: 'POST', ruta: '/api/fondos-ahorro/Viaje%20a%20Per%C3%BA/movimientos', body: { tipo: 'aporte', monto: 50000, fecha: '2026-10-06' } },
      { metodo: 'POST', ruta: '/api/reservas/2/saldos', body: { monto: 320000, fecha: '2026-10-06' } },
    ])
    expect(await cambiar('fondos', 'ahorro_movimiento', { fondo: 'X', tipo: 'aporte', monto: -5 }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('fondos: un fondo inexistente o vinculado a una categoría no acepta aportes', async () => {
    const lecturas = { '/api/presupuesto/2026-10': { fondos: { Auto: { vinculado: { grupo: 'AUTO' } } } } }
    const { escrituras, deps } = armar({ leerInterno: mock(async (ruta) => ({ ok: ruta in lecturas, status: ruta in lecturas ? 200 : 404, json: lecturas[ruta] ?? null })) })
    const inexistente = await cambiar('fondos', 'ahorro_movimiento', { fondo: 'Viaje a Prú', tipo: 'aporte', monto: 1000 }, deps)
    expect(inexistente).toMatchObject({ ok: false, code: 'validacion' })
    expect(inexistente.error).toMatch(/no existe.*Auto/)
    expect((await cambiar('fondos', 'ahorro_movimiento', { fondo: 'Auto', tipo: 'aporte', monto: 1000 }, deps)).error).toMatch(/vinculado/)
    expect(escrituras).toHaveLength(0)
  })

  test('clases: eliminar una clase la busca por id exacto, no en una lista acotada', async () => {
    const obtenerClase = mock(async (id) => (id === 9001 ? { clase: { id: 9001, alumno: 'Ana', fecha: '2026-11-30', hora_inicio: '18:00', monto: 25000, estado: 'programada', cobro: 'pendiente' } } : { error: 'No existe', code: 'no_encontrado' }))
    const { escrituras, deps } = armar({ obtenerClase })
    expect((await cambiar('clases', 'eliminar_clase', { clase_id: 9001 }, deps)).ok).toBe(true)
    expect(peticiones(escrituras)).toEqual([{ metodo: 'DELETE', ruta: '/api/clases/9001' }])
    expect(await cambiar('clases', 'eliminar_clase', { clase_id: 5 }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
  })

  test('presupuesto, catálogo, reglas y ciclo de tarjeta: un cambio que deja todo igual se rechaza sin escribir', async () => {
    const { escrituras, deps } = armar()
    const sinCambio = [
      ['presupuesto', 'editar', { ciclo: '2026-11', categorias: [{ grupo: 'COMIDA', subcategoria: 'Restaurantes', previsto: 100000 }] }],
      ['configuracion', 'catalogo_renombrar', { tipo: 'bancos', id: 'Edwards', nombre: 'Edwards' }],
      ['configuracion', 'regla_editar', { id: 4, cambios: { activa: true } }],
      ['tarjeta', 'ciclo', { banco: 'Edwards', dia_cierre: 20, dia_pago: 5 }],
    ]
    for (const [dominio, accion, datos] of sinCambio) {
      const r = await cambiar(dominio, accion, datos, deps)
      expect(r, `${dominio}.${accion}`).toMatchObject({ ok: false, code: 'validacion' })
    }
    expect(escrituras).toHaveLength(0)
  })

  test('tarjeta: pagar exige movimientos del mismo banco y aún impagos', async () => {
    const { escrituras, deps } = armar({ obtenerGasto: async (id) => ({ g1: GASTO, gb: { ...GASTO, id: 'gb', banco: 'BICE' }, gp: { ...GASTO, id: 'gp', pagado: true } })[id] || null })
    const ok = await cambiar('tarjeta', 'pagar', { banco: 'Edwards', moneda: 'CLP', gasto_ids: ['g1'], total_pagado: 5000, origen: 'directo' }, deps)
    expect(ok.ok).toBe(true)
    expect(peticiones(escrituras)).toEqual([{ metodo: 'POST', ruta: '/api/tarjeta/pagar', body: { banco: 'Edwards', moneda: 'CLP', total_pagado: 5000, gasto_ids: ['g1'], origen: 'directo' } }])
    expect(await cambiar('tarjeta', 'pagar', { banco: 'Edwards', moneda: 'CLP', gasto_ids: ['gb'], total_pagado: 5000 }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await cambiar('tarjeta', 'pagar', { banco: 'Edwards', moneda: 'CLP', gasto_ids: ['gp'], total_pagado: 5000 }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })

  test('tarjeta: corregir el saldo muestra el actual, y cambiar el ciclo el anterior', async () => {
    const { escrituras, deps } = armar()
    const saldo = await cambiar('tarjeta', 'fondo_saldo', { moneda: 'CLP', saldo: 120000 }, deps)
    const ciclo = await cambiar('tarjeta', 'ciclo', { banco: 'Edwards', dia_cierre: 22 }, deps)
    expect(saldo.data.hechas[0].detalle).toEqual([{ campo: 'saldo CLP', antes: 150000, despues: 120000 }])
    expect(ciclo.data.hechas[0].detalle).toEqual([{ campo: 'dia_cierre', antes: 20, despues: 22 }])
    expect(peticiones(escrituras)[1]).toEqual({ metodo: 'PUT', ruta: '/api/tarjeta/ciclos/Edwards', body: { dia_cierre: 22 } })
  })
})

describe('cambiar_presupuesto', () => {
  test('editar manda el presupuesto completo con los cambios encima', async () => {
    const { escrituras, deps } = armar()
    const r = await cambiar('presupuesto', 'editar', {
      ciclo: '2026-11',
      categorias: [{ grupo: 'COMIDA', subcategoria: 'Restaurantes', previsto: 120000 }],
      fondos: [{ nombre: 'Viaje', previsto_aportar: 70000 }],
    }, deps)
    expect(r.ok).toBe(true)
    const [p] = escrituras
    expect(p.metodo).toBe('PUT')
    expect(p.body.categorias.COMIDA.subcategorias.Restaurantes).toEqual({ previsto: 120000, fgp: false })
    expect(p.body.fondos.Viaje).toMatchObject({ previsto_aportar: 70000, acumulado: 10000, objetivo: 500000 })
    expect(p.body.ingresos).toEqual({ Sueldo: 1000000 })
    expect(r.data.hechas[0].detalle).toContainEqual({ campo: 'COMIDA › Restaurantes', antes: 100000, despues: 120000 })
  })

  test('quitar una subcategoría la saca del presupuesto enviado', async () => {
    const { escrituras, deps } = armar()
    await cambiar('presupuesto', 'editar', { ciclo: '2026-11', categorias: [{ grupo: 'COMIDA', subcategoria: 'Restaurantes', quitar: true }] }, deps)
    expect(escrituras[0].body.categorias.COMIDA.subcategorias).toEqual({})
  })

  test('un ciclo sin presupuesto o un fondo inexistente fallan antes de escribir', async () => {
    const { escrituras, deps } = armar()
    expect(await cambiar('presupuesto', 'editar', { ciclo: '2027-01', categorias: [{ grupo: 'A', subcategoria: 'B', previsto: 1 }] }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
    expect(await cambiar('presupuesto', 'editar', { ciclo: '2026-11', fondos: [{ nombre: 'Nada', previsto_aportar: 1 }] }, deps)).toMatchObject({ ok: false, code: 'no_encontrado' })
    expect(await cambiar('presupuesto', 'editar', { ciclo: '2026-11' }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(escrituras).toHaveLength(0)
  })
})

describe('validación de entrada', () => {
  test('datos inválidos devuelven el campo que falla, sin escribir nada', async () => {
    const { escrituras, deps } = armar()
    const r = await cambiar('gastos', 'editar', { id: 'g1', cambios: { monto: 'mucho' } }, deps)
    expect(r).toMatchObject({ ok: false, code: 'validacion' })
    expect(r.error).toMatch(/editar/)
    expect(escrituras).toHaveLength(0)
  })

  test('un cambio que deja todo igual se rechaza', async () => {
    const { escrituras, deps } = armar()
    const r = await cambiar('gastos', 'editar', { id: 'g1', cambios: { monto: 5000, motivo: 'Uber', contexto: '' } }, deps)
    expect(r).toMatchObject({ ok: false, code: 'validacion' })
    expect(r.error).toMatch(/nada que cambiar/)
    expect(escrituras).toHaveLength(0)
  })

  test('acción desconocida y campos extra se rechazan', async () => {
    const { deps } = armar()
    expect(await ejecutarTool('cambiar_gastos', { accion: 'aprobar', datos: {} }, deps)).toMatchObject({ ok: false, code: 'validacion' })
    expect(await ejecutarTool('cambiar_gastos', { accion: 'eliminar', datos: { ids: ['g1'] }, extra: 1 }, deps)).toMatchObject({ ok: false, code: 'validacion' })
  })
})

describe('consultar y ver_historial', () => {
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

  test('ver_historial resume los cambios y pasa el filtro de actor', async () => {
    const listarHistorial = mock(async () => ({
      cambios: [{
        id: 5, grupo: 'x', actor: 'ia', canal: 'mcp', titulo: 'Editar gasto', motivo: null, created_at: '2026-10-06',
        revertido_por: null, revierte_id: null, metodo: 'PATCH', ruta: '/api/gastos/g1',
        detalle: [{ tabla: 'gastos', entidad: 'gasto', operacion: 'UPDATE', nombre: 'Uber', campos: [{ campo: 'monto', antes: 1, despues: 2 }], fila: null }],
      }],
    }))
    const { deps } = armar({ listarHistorial })
    const r = await ejecutarTool('ver_historial', { actor: 'ia' }, deps)
    expect(listarHistorial).toHaveBeenCalledWith({ actor: 'ia', limite: 20 })
    expect(r.data[0]).toMatchObject({ id: 5, actor: 'ia', titulo: 'Editar gasto' })
    expect(r.data[0].detalle[0]).toEqual({ operacion: 'UPDATE', entidad: 'gasto', nombre: 'Uber', campos: [{ campo: 'monto', antes: 1, despues: 2 }] })
  })
})

describe('historial de lo que escribe el MCP', () => {
  test('las tools de escritura que no son cambiar_* corren dentro de registrarCambios como IA', async () => {
    const registrarCambios = mock(async (_autor, fn) => fn())
    const { deps } = armar({ registrarCambios, crearViaje: async () => ({ viaje: { id: 'v2', nombre: 'Chiloé' } }) })
    await ejecutarTool('listar_viajes', {}, deps)
    expect(registrarCambios).not.toHaveBeenCalled()
    await cambiar('gastos', 'eliminar', { ids: ['g1'] }, deps)
    expect(registrarCambios).not.toHaveBeenCalled()
    await ejecutarTool('crear_viaje', { nombre: 'Chiloé', fecha_desde: '2026-12-01', fecha_hasta: '2026-12-05' }, deps)
    expect(registrarCambios).toHaveBeenCalledTimes(1)
    expect(registrarCambios.mock.calls[0][0]).toEqual({ actor: 'ia', canal: 'mcp' })
    expect(registrarCambios.mock.calls[0][2]).toEqual({ metodo: 'TOOL', ruta: 'crear_viaje' })
  })

  test('ninguna tool deshace ni aprueba; las cambiar_* están marcadas como escritura destructiva', () => {
    const tools = definicionesTools()
    expect(tools.map(t => t.name).filter(n => /aprobar|rechazar|deshacer|revertir/.test(n))).toEqual([])
    const dominios = DOMINIOS_CAMBIOS.map(d => d.tool)
    for (const t of tools.filter(x => dominios.includes(x.name))) {
      expect(t.annotations.readOnlyHint).toBe(false)
      expect(t.annotations.destructiveHint).toBe(true)
      expect(t.description).toMatch(/historial/)
      expect(t.inputSchema.type).toBe('object')
    }
  })

  test('todas las acciones tienen doc y riesgo válido', () => {
    for (const d of DOMINIOS_CAMBIOS) {
      for (const [nombre, a] of Object.entries(d.acciones)) {
        expect(a.doc.length, `${d.tool}.${nombre} sin doc`).toBeGreaterThan(20)
        expect(['edicion', 'eliminacion', 'dinero']).toContain(a.riesgo)
      }
    }
  })

  test('la lista blanca deja pasar lo que usan las acciones y nada fuera de ella', () => {
    expect(ESCRITURAS_PERMITIDAS.length).toBeGreaterThan(30)
    expect(escrituraPermitida('PATCH', '/api/gastos/g1')).toBe(true)
    expect(escrituraPermitida('POST', '/api/historial/revertir')).toBe(false)
    expect(escrituraPermitida('DELETE', '/api/gastos/../auth/x')).toBe(false)
    expect(escrituraPermitida('POST', '/api/ingesta/gasto')).toBe(false)
  })
})
