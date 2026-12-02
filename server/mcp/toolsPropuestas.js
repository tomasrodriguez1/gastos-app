// Tools MCP de propuestas (DEC-030): 8 `proponer_cambio_*` (una por dominio), `listar_propuestas` y
// `consultar`.
//
// El MCP ya no se limita a crear: puede pedir editar, renombrar, eliminar o mover plata, pero
// ninguna de esas tools ejecuta nada. Cada una arma una petición a la API de la app y la deja en
// /aprobaciones como propuesta pendiente (con el antes y el después). Una persona la aprueba o la
// rechaza ahí y recién al aprobar se ejecuta, por el mismo endpoint que usa la UI. Este servidor no
// tiene ninguna tool para aprobar, así que el humano en el medio no se puede saltar.
//
// `consultar` completa la lectura: expone lo que la UI muestra y el resto de las tools no (tarjetas,
// fondos, FGP, reservas, catálogos con sus ids, reglas, duplicados, pagos de clases, presupuesto
// completo). Solo GET, sobre una lista fija de rutas.

import { z } from 'zod'
import { ErrorTool } from './errores.js'
import { DOMINIOS_PROPUESTAS } from './acciones.js'
import { crearPropuestas, listarPropuestas } from '../propuestas.js'
import { llamarInterno } from '../internas.js'
import { obtenerClase } from '../clases/clases.js'

const validacion = (m) => new ErrorTool('validacion', m)

function mensajeZod(error) {
  return error.issues
    .map(i => `${i.path.length ? i.path.join('.') : 'datos'}: ${i.message}`)
    .join('; ')
}

// ─── proponer_cambio_* ───────────────────────────────────────────────────────

function toolDeDominio(dominio) {
  const nombres = Object.keys(dominio.acciones)
  const prefijo = dominio.tool.replace('proponer_cambio_', '')
  return {
    name: dominio.tool,
    description: [
      `PROPONE (no ejecuta) un cambio en: ${dominio.resumen}.`,
      'La propuesta queda en la cola "Por aprobar" de la app (/aprobaciones), con el antes y el después, y no pasa',
      'nada hasta que una persona la apruebe; también puede rechazarla. No digas que el cambio ya se hizo: decí que',
      'quedó propuesto y esperando aprobación. Para encontrar ids y nombres exactos usá `consultar` y las tools de',
      'lectura. `motivo` (opcional) es por qué lo proponés y lo ve quien aprueba.',
      'Si el dato cambia entre que lo proponés y se aprueba (ej. el presupuesto), la propuesta falla al aprobar.',
      'Acciones y su `datos`:',
      ...nombres.map(n => `- ${n}: ${dominio.acciones[n].doc}`),
    ].join('\n'),
    annotations: { title: dominio.titulo, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    schema: z.strictObject({
      accion: z.enum(nombres).describe('Qué cambio proponer (ver la lista en la descripción)'),
      datos: z.record(z.string(), z.unknown()).describe('Parámetros de la acción, según la descripción'),
      motivo: z.string().trim().max(300).optional().describe('Por qué lo proponés (lo ve quien aprueba)'),
    }),
    async handler(input, deps) {
      const accion = dominio.acciones[input.accion]
      const parsed = accion.schema.safeParse(input.datos)
      if (!parsed.success) throw validacion(`datos de "${input.accion}": ${mensajeZod(parsed.error)}`)

      const ctx = {
        leer: async (ruta) => {
          const r = await deps.leerInterno(ruta)
          return r.ok ? r.json : null
        },
        obtenerGasto: deps.obtenerGasto,
        obtenerClase: deps.obtenerClase,
        cargarCatalogos: deps.cargarCatalogos,
        listarViajes: deps.listarViajes,
        ahora: deps.ahora,
      }
      const items = await accion.preparar(parsed.data, ctx)

      const creadas = await deps.crearPropuestas(
        items.map(i => ({
          accion: `${prefijo}.${input.accion}`,
          riesgo: i.riesgo ?? accion.riesgo,
          titulo: i.titulo,
          detalle: i.detalle,
          peticion: i.peticion,
          guardia: i.guardia,
        })),
        { origen: 'mcp', motivo: input.motivo },
      )
      if (creadas.error) throw validacion(creadas.error)
      return {
        data: {
          lote: creadas.lote,
          estado: 'pendiente',
          propuestas: creadas.propuestas.map(p => ({ id: p.id, riesgo: p.riesgo, titulo: p.titulo })),
          mensaje: 'Quedó propuesto en /aprobaciones, esperando aprobación humana. Todavía no se hizo ningún cambio.',
        },
        meta: { origen: 'mcp', cantidad: creadas.propuestas.length },
      }
    },
  }
}

// ─── listar_propuestas ───────────────────────────────────────────────────────

const listarPropuestasTool = {
  name: 'listar_propuestas',
  description: [
    'Lista las propuestas de cambio hechas con proponer_cambio_*: por defecto las que esperan aprobación y las que',
    'fallaron al aprobarse (con el motivo del error). Con `estado` filtrás por pendiente, aprobada, rechazada o error.',
    'Usala para saber qué quedó pendiente antes de proponer algo repetido, o si una propuesta se aprobó o rechazó.',
    'Solo lectura: no hay tool para aprobar ni rechazar, eso lo hace una persona en la app.',
  ].join(' '),
  annotations: { title: 'Listar propuestas', readOnlyHint: true, openWorldHint: false },
  schema: z.strictObject({
    estado: z.enum(['pendiente', 'aprobada', 'rechazada', 'error']).optional(),
    limite: z.number().int().min(1).max(100).default(30),
  }),
  async handler(input, deps) {
    const r = await deps.listarPropuestas({ estado: input.estado, limite: input.limite })
    if (r.error) throw validacion(r.error)
    const filas = r.propuestas.map(p => ({
      id: p.id, lote: p.lote, accion: p.accion, riesgo: p.riesgo, titulo: p.titulo, estado: p.estado,
      motivo: p.motivo, error: p.error, creada: p.created_at, resuelta: p.resuelta_at,
    }))
    return { data: filas, meta: { total: filas.length } }
  },
}

// ─── consultar ───────────────────────────────────────────────────────────────

const LIMITE_FILAS = 200

const requiere = (campo) => (p) => {
  if (p[campo] === undefined) throw validacion(`este recurso necesita "${campo}"`)
  return p[campo]
}
const cicloRequerido = requiere('ciclo')
const idRequerido = requiere('id')

function conQuery(ruta, params) {
  const q = Object.entries(params).filter(([, v]) => v !== undefined && v !== '')
  return q.length ? `${ruta}?${q.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}` : ruta
}

const RECURSOS = {
  presupuesto: { doc: 'presupuesto completo de un ciclo: ingresos previstos, categorías (con previsto y FGP) y fondos. Necesita `ciclo`.', ruta: p => `/api/presupuesto/${cicloRequerido(p)}` },
  presupuesto_ciclos: { doc: 'lista de ciclos que tienen presupuesto.', ruta: () => '/api/presupuesto/ciclos' },
  catalogo_grupos: { doc: 'grupos presupuestarios con sus subcategorías y los ids que piden catalogo_renombrar/eliminar.', ruta: () => '/api/catalogos/grupos' },
  catalogo_tipos: { doc: 'tipos de gasto con id y orden.', ruta: () => '/api/catalogos/tipos' },
  catalogo_bancos: { doc: 'bancos y medios de pago con id y orden.', ruta: () => '/api/catalogos/bancos' },
  catalogo_contextos: { doc: 'contextos con id y orden.', ruta: () => '/api/catalogos/contextos' },
  reglas_mapeo: { doc: 'reglas de mapeo (gasto → categoría) con id, prioridad y si están activas.', ruta: () => '/api/reglas-mapeo' },
  comercios: { doc: 'memoria de comercios (lo que la app aprendió de cada confirmación), con `comercio_normalizado`.', ruta: () => '/api/comercios' },
  duplicados: { doc: 'grupos de posibles gastos duplicados de un ciclo. Necesita `ciclo`.', ruta: p => conQuery('/api/gastos/duplicados', { ciclo: cicloRequerido(p) }) },
  ingresos: { doc: 'ingresos individuales con id, estado y origen; filtra con `ciclo` y/o `estado` (pendiente | confirmado).', ruta: p => conQuery('/api/ingresos', { ciclo: p.ciclo, estado: p.estado }) },
  ingresos_pendientes: { doc: 'ingresos por aprobar, con el detalle del pago si vienen de clases.', ruta: () => '/api/ingresos/pendientes' },
  fuentes_ingreso: { doc: 'catálogo de fuentes de ingreso con id, tipo, día esperado y si están activas.', ruta: () => '/api/ingresos/fuentes' },
  clases_pagos: { doc: 'pagos de clases con id, monto, fecha y estado.', ruta: () => '/api/clases/pagos?limite=200' },
  familias: { doc: 'familias de clases (cuentas de cobro) con apoderado y alumnos.', ruta: () => '/api/clases/familias' },
  reservas: { doc: 'reservas de ahorro externas con id, vínculo y último saldo.', ruta: () => '/api/reservas' },
  saldos_reserva: { doc: 'historial de saldos de una reserva. Necesita `id`.', ruta: p => `/api/reservas/${idRequerido(p)}/saldos` },
  ahorro_movimientos: { doc: 'aportes y ajustes de los fondos de ahorro; con `nombre` solo los de ese fondo.', ruta: p => (p.nombre ? `/api/fondos-ahorro/${encodeURIComponent(p.nombre)}/movimientos` : '/api/fondos-ahorro/movimientos') },
  tarjeta_resumen: { doc: 'deuda pendiente de Edwards y BICE por moneda, con sus movimientos.', ruta: () => '/api/tarjeta/resumen' },
  tarjeta_fondo: { doc: 'fondo común de tarjetas: saldos por moneda y últimos movimientos (con id).', ruta: () => '/api/tarjeta/fondo' },
  tarjeta_abonos: { doc: 'abonos a las tarjetas: saldos y últimos movimientos (con id).', ruta: () => '/api/tarjeta/abonos' },
  tarjeta_ciclos: { doc: 'día de cierre y de pago de cada tarjeta.', ruta: () => '/api/tarjeta/ciclos' },
  fgp_movimientos: { doc: 'movimientos del Fondo Gastos Previstos (coberturas, déficits, ajustes, traspasos) con id.', ruta: () => '/api/fgp/movimientos' },
  fgp_standby: { doc: 'ids de gastos del FGP en standby.', ruta: () => '/api/fgp/standby' },
}

// Se corta lo largo para no inundar la conversación; meta avisa qué se cortó.
function acotar(json) {
  if (Array.isArray(json)) {
    return json.length > LIMITE_FILAS
      ? { data: json.slice(0, LIMITE_FILAS), cortado: { total: json.length, devueltos: LIMITE_FILAS } }
      : { data: json, cortado: null }
  }
  if (json && typeof json === 'object') {
    const data = {}
    const cortado = {}
    for (const [clave, valor] of Object.entries(json)) {
      if (Array.isArray(valor) && valor.length > LIMITE_FILAS) {
        data[clave] = valor.slice(0, LIMITE_FILAS)
        cortado[clave] = { total: valor.length, devueltos: LIMITE_FILAS }
      } else data[clave] = valor
    }
    return { data, cortado: Object.keys(cortado).length ? cortado : null }
  }
  return { data: json, cortado: null }
}

const consultarTool = {
  name: 'consultar',
  description: [
    'Lee datos de la app que las otras tools de lectura no cubren, sobre todo para encontrar los ids y nombres',
    'exactos que piden las tools proponer_cambio_*. Solo lectura. Recursos (`recurso`):',
    ...Object.entries(RECURSOS).map(([n, r]) => `- ${n}: ${r.doc}`),
    `Las listas largas se cortan a ${LIMITE_FILAS} filas (meta.cortado lo indica).`,
  ].join('\n'),
  annotations: { title: 'Consultar la app', readOnlyHint: true, openWorldHint: false },
  schema: z.strictObject({
    recurso: z.enum(Object.keys(RECURSOS)),
    ciclo: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'debe ser YYYY-MM').optional().describe('Ciclo financiero YYYY-MM'),
    estado: z.enum(['pendiente', 'confirmado']).optional().describe('Solo para ingresos'),
    id: z.number().int().positive().optional().describe('Id numérico (saldos_reserva)'),
    nombre: z.string().trim().min(1).optional().describe('Nombre de un fondo de ahorro (ahorro_movimientos)'),
  }),
  async handler(input, deps) {
    const { recurso, ...params } = input
    const ruta = RECURSOS[recurso].ruta(params)
    const r = await deps.leerInterno(ruta)
    if (!r.ok) {
      throw new ErrorTool(r.status === 404 ? 'no_encontrado' : 'validacion', r.json?.error || `No se pudo leer ${recurso} (${r.status})`)
    }
    const { data, cortado } = acotar(r.json)
    return { data, meta: { recurso, cortado } }
  },
}

export const TOOLS_PROPUESTAS = [
  ...DOMINIOS_PROPUESTAS.map(toolDeDominio),
  listarPropuestasTool,
  consultarTool,
]

export const depsPropuestas = {
  crearPropuestas: (items, opciones) => crearPropuestas(items, opciones),
  listarPropuestas: (filtros) => listarPropuestas(filtros),
  leerInterno: (ruta) => llamarInterno({ metodo: 'GET', ruta }),
  obtenerClase: (id) => obtenerClase(id),
}
