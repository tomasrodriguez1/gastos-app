// Tools MCP de escritura por dominio (DEC-031): 8 `cambiar_*` (una por dominio), `ver_historial`
// y `consultar`.
//
// Antes (DEC-030) estas tools solo proponían y una persona aprobaba en /aprobaciones. Ahora hacen el
// cambio enseguida, por el mismo endpoint que usa la UI (llamada interna, con sus validaciones y
// efectos colaterales), y cada petición queda en /historial como hecha por la IA, con el antes y el
// después de cada fila. Si la IA se equivoca, la persona lo deshace ahí con un botón: una operación
// suelta o el grupo entero de la llamada.
//
// `consultar` completa la lectura: expone lo que la UI muestra y el resto de las tools no (tarjetas,
// fondos, FGP, reservas, catálogos con sus ids, reglas, duplicados, pagos de clases, presupuesto
// completo). Solo GET, sobre una lista fija de rutas.

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ErrorTool } from './errores.js'
import { DOMINIOS_CAMBIOS, escrituraPermitida } from './acciones.js'
import { listarHistorial } from '../historial.js'
import { llamarInterno } from '../internas.js'
import { obtenerClase } from '../clases/clases.js'

const validacion = (m) => new ErrorTool('validacion', m)

function mensajeZod(error) {
  return error.issues
    .map(i => `${i.path.length ? i.path.join('.') : 'datos'}: ${i.message}`)
    .join('; ')
}

function mensajeDeError(r) {
  return r.json?.error || r.json?.message || (r.texto ? r.texto.slice(0, 200) : `Error ${r.status}`)
}

// ─── cambiar_* ───────────────────────────────────────────────────────────────

function toolDeDominio(dominio) {
  const nombres = Object.keys(dominio.acciones)
  const prefijo = dominio.tool.replace('cambiar_', '')
  return {
    name: dominio.tool,
    description: [
      `Hace un cambio en: ${dominio.resumen}.`,
      'El cambio se aplica al tiro, por el mismo camino que la app, y queda en el historial (/historial) como hecho',
      'por la IA, con el antes y el después: la persona lo puede deshacer ahí. Cuando termines, decí qué cambiaste.',
      'Si una acción arma varias operaciones (ej. eliminar varios gastos) se hacen en orden y se corta en la primera',
      'que falle: la respuesta dice cuáles quedaron hechas. Para encontrar ids y nombres exactos usá `consultar` y',
      'las tools de lectura. `motivo` (opcional) es por qué lo hacés y se ve en el historial.',
      'Acciones y su `datos`:',
      ...nombres.map(n => `- ${n}: ${dominio.acciones[n].doc}`),
    ].join('\n'),
    annotations: { title: dominio.titulo, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    escribeSola: true,
    schema: z.strictObject({
      accion: z.enum(nombres).describe('Qué cambio hacer (ver la lista en la descripción)'),
      datos: z.record(z.string(), z.unknown()).describe('Parámetros de la acción, según la descripción'),
      motivo: z.string().trim().max(300).optional().describe('Por qué lo hacés (se ve en el historial)'),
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
      for (const { peticion } of items) {
        if (!escrituraPermitida(peticion?.metodo, peticion?.ruta)) throw validacion(`Petición no permitida: ${peticion?.metodo} ${peticion?.ruta}`)
      }

      // Una llamada = un grupo en el historial: se puede deshacer entera o de a una operación.
      const grupo = randomUUID()
      const hechas = []
      let fallo = null
      for (const item of items) {
        const r = await deps.escribirInterno({
          ...item.peticion,
          autor: { actor: 'ia', canal: 'mcp', grupo, titulo: item.titulo, motivo: input.motivo },
        })
        if (!r.ok) {
          fallo = { titulo: item.titulo, error: mensajeDeError(r) }
          break
        }
        hechas.push({ titulo: item.titulo, detalle: item.detalle ?? [] })
      }
      if (fallo && hechas.length === 0) {
        throw new ErrorTool(fallo.error && /no encontrad|no existe/i.test(fallo.error) ? 'no_encontrado' : 'validacion', `${fallo.titulo}: ${fallo.error}`)
      }
      const sinHacer = items.slice(hechas.length + (fallo ? 1 : 0)).map(i => i.titulo)
      return {
        data: {
          accion: `${prefijo}.${input.accion}`,
          grupo,
          hechas,
          ...(fallo && { fallo, sin_hacer: sinHacer }),
          mensaje: fallo
            ? `Se hicieron ${hechas.length} de ${items.length}; falló "${fallo.titulo}" y el resto no se intentó. Lo hecho está en /historial y se puede deshacer.`
            : 'Hecho. Quedó en /historial (como cambio de la IA) y se puede deshacer desde ahí.',
        },
        meta: { origen: 'mcp', cantidad: hechas.length },
      }
    },
  }
}

// ─── ver_historial ───────────────────────────────────────────────────────────

const verHistorialTool = {
  name: 'ver_historial',
  description: [
    'Lista los últimos cambios hechos en la app, por personas o por la IA (este MCP y el agente del chat), con',
    'qué cambió en cada fila. Con `actor` filtrás ia o humano. Usala para revisar lo que ya hiciste antes de',
    'repetir un cambio, o para ver si la persona deshizo algo (revertido_por). Solo lectura: deshacer lo hace la',
    'persona en /historial.',
  ].join(' '),
  annotations: { title: 'Ver historial de cambios', readOnlyHint: true, openWorldHint: false },
  schema: z.strictObject({
    actor: z.enum(['ia', 'humano']).optional(),
    limite: z.number().int().min(1).max(100).default(20),
  }),
  async handler(input, deps) {
    const r = await deps.listarHistorial({ actor: input.actor, limite: input.limite })
    if (r.error) throw validacion(r.error)
    const filas = r.cambios.map(c => ({
      id: c.id, grupo: c.grupo, actor: c.actor, canal: c.canal, titulo: c.titulo, motivo: c.motivo,
      fecha: c.created_at, revertido_por: c.revertido_por, revierte_id: c.revierte_id,
      detalle: c.detalle.slice(0, 10).map(d => ({ operacion: d.operacion, entidad: d.entidad, nombre: d.nombre, campos: d.campos })),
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
    'exactos que piden las tools cambiar_*. Solo lectura. Recursos (`recurso`):',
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

export const TOOLS_CAMBIOS = [
  ...DOMINIOS_CAMBIOS.map(toolDeDominio),
  verHistorialTool,
  consultarTool,
]

export const depsCambios = {
  escribirInterno: ({ metodo, ruta, body, autor }) => llamarInterno({ metodo, ruta, body, autor }),
  listarHistorial: (filtros) => listarHistorial(filtros),
  leerInterno: (ruta) => llamarInterno({ metodo: 'GET', ruta }),
  obtenerClase: (id) => obtenerClase(id),
}
