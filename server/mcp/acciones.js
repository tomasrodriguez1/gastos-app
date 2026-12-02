// Acciones de escritura del MCP (DEC-031, antes propuestas de DEC-030). Cada una describe un cambio
// que también hace una persona desde la UI —editar, renombrar, eliminar, mover plata— y lo traduce a
// peticiones a la API de la app. `preparar` no escribe: lee el estado actual, valida contra los
// catálogos y devuelve las peticiones; toolsCambios.js las ejecuta enseguida por el mismo endpoint
// que usa la UI (con sus validaciones) y cada una queda en /historial, donde se puede deshacer.
//
// Forma de una acción: { riesgo, doc, schema (Zod de `datos`), preparar(datos, ctx) → items }, con
// items = [{ riesgo?, titulo, detalle, peticion: { metodo, ruta, body? } }].
// `ctx` = { leer(ruta) → JSON de un GET interno, obtenerGasto, obtenerClase, cargarCatalogos, listarViajes,
// ahora() }.

import { z } from 'zod'
import { ErrorTool } from './errores.js'
import { buscarViajePorTexto } from '../viajes.js'
import { obtenerCicloActual, obtenerCicloFinanciero } from '../../src/utils/ciclos.js'

const enc = encodeURIComponent
const validacion = (m) => new ErrorTool('validacion', m)
const noEncontrado = (m) => new ErrorTool('no_encontrado', m)

const fechaSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'debe ser YYYY-MM-DD')
const cicloSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'debe ser YYYY-MM')
const idTexto = z.string().trim().min(1)
const idNum = z.number().int().positive()
const idsGasto = z.array(idTexto).min(1).max(50)
const montoPositivo = z.number().positive()
const banco = z.enum(['Edwards', 'BICE'])
const moneda = z.enum(['CLP', 'USD'])
const textoCorto = z.string().trim().max(200)

const clp = (n) => `$${Math.round(Number(n) || 0).toLocaleString('es-CL')}`
const monedaFmt = (m, n) => (m === 'USD' ? `US$${Number(n).toLocaleString('es-CL', { maximumFractionDigits: 2 })}` : clp(n))

// Filas antes → después. Se omiten las que no cambian nada (mismo valor, o vacío en ambos lados).
function diff(antes, despues) {
  const vacio = (v) => v === null || v === undefined || v === ''
  return Object.entries(despues)
    .map(([campo, valor]) => ({ campo, antes: antes?.[campo] ?? null, despues: valor }))
    .filter(f => !(vacio(f.antes) && vacio(f.despues)) && JSON.stringify(f.antes) !== JSON.stringify(f.despues))
}

// Una edición que deja todo igual no hace nada: se rechaza antes de escribir.
function exigirCambio(detalle) {
  if (detalle.length === 0) throw validacion('Esos valores ya son los actuales: no hay nada que cambiar')
  return detalle
}

// Lo que se va a perder al eliminar. Sin clave `despues`: la pantalla lo muestra como dato que se elimina,
// distinto de un campo que pasa a vacío (diff con despues: null).
function resumenDe(objeto, campos) {
  return campos.filter(c => objeto?.[c] != null && objeto[c] !== '').map(c => ({ campo: c, antes: objeto[c] }))
}

// Fecha local del proceso (hora de Chile), igual que fechaLocal en tools.js.
function hoyIso(ahora) {
  return `${ahora.getFullYear()}-${String(ahora.getMonth() + 1).padStart(2, '0')}-${String(ahora.getDate()).padStart(2, '0')}`
}

function peticion(metodo, ruta, body) {
  return body === undefined ? { metodo, ruta } : { metodo, ruta, body }
}

function requerir(valor, mensaje) {
  if (!valor) throw noEncontrado(mensaje)
  return valor
}

async function viajePorNombre(texto, ctx) {
  const viajes = await ctx.listarViajes()
  const viaje = buscarViajePorTexto(viajes, texto)
  if (!viaje) throw validacion(`viaje "${texto}" no existe o es ambiguo. Viajes: ${viajes.map(v => v.nombre).join(', ') || '(ninguno)'}`)
  return viaje
}

async function gastoPorId(id, ctx) {
  return requerir(await ctx.obtenerGasto(id), `No existe el gasto ${id}`)
}

const etiquetaGasto = (g) => `"${g.motivo}" ${g.fecha} ${g.usd > 0 && !g.monto ? monedaFmt('USD', g.usd) : clp(g.monto)}`

const alMenosUno = (schema) => schema.refine(o => Object.keys(o).length > 0, 'cambios no puede estar vacío')

// ─── Gastos ──────────────────────────────────────────────────────────────────

const camposGasto = z.strictObject({
  fecha: fechaSchema.optional(),
  motivo: textoCorto.min(1).optional(),
  banco: z.string().trim().min(1).optional().describe('Nombre exacto de listar_catalogos().bancos'),
  tipos: z.array(z.string()).max(10).optional().describe('Nombres de listar_catalogos().tipos'),
  contexto: z.string().optional().describe('Nombre de listar_catalogos().contextos, o "" para quitarlo'),
  monto: z.number().min(0).optional().describe('CLP entero'),
  usd: z.number().min(0).optional(),
  monto_clp_manual: z.number().min(0).optional().describe('Equivalente en CLP de un gasto en dólares'),
  split: z.number().min(0).optional().describe('Parte que paga un tercero, CLP'),
  pagado: z.boolean().optional(),
  plata_en_cuenta: z.boolean().optional(),
  en_presupuesto: z.boolean().optional(),
  financiado_por: z.string().nullable().optional().describe('Nombre de un fondo de ahorro, o null'),
  presupuesto_manual: z.strictObject({ grupo: z.string().min(1), subcategoria: z.string().nullable().optional() }).nullable().optional()
    .describe('Categoría presupuestaria a mano { grupo, subcategoria }, o null para volver a la regla'),
  contexto_override: z.string().nullable().optional(),
  monto_presupuesto_manual: z.number().min(0).nullable().optional(),
})

const gastosAcciones = {
  editar: {
    riesgo: 'edicion',
    doc: '{ id, cambios: { fecha?, motivo?, banco?, tipos?, contexto?, monto?, usd?, monto_clp_manual?, split?, pagado?, plata_en_cuenta?, en_presupuesto?, financiado_por?, presupuesto_manual?: {grupo, subcategoria}|null, contexto_override?, monto_presupuesto_manual? } } — cambia campos de un gasto (también renombrar el motivo). No cambia el estado (para eso está "confirmar").',
    schema: z.strictObject({ id: idTexto, cambios: alMenosUno(camposGasto) }),
    async preparar({ id, cambios }, ctx) {
      const g = await gastoPorId(id, ctx)
      const catalogos = await ctx.cargarCatalogos()
      const porNombre = (lista, v) => lista.find(n => n.toLowerCase() === String(v).trim().toLowerCase())
      const nuevos = { ...cambios }
      if (cambios.banco !== undefined) {
        nuevos.banco = porNombre(catalogos.bancos, cambios.banco)
        if (!nuevos.banco) throw validacion(`banco "${cambios.banco}" no existe. Bancos válidos: ${catalogos.bancos.join(', ')}`)
      }
      if (cambios.tipos !== undefined) {
        const malos = cambios.tipos.filter(t => !porNombre(catalogos.tipos, t))
        if (malos.length) throw validacion(`tipos inexistentes: ${malos.join(', ')}. Válidos: ${catalogos.tipos.join(', ')}`)
        nuevos.tipos = cambios.tipos.map(t => porNombre(catalogos.tipos, t))
      }
      if (cambios.contexto) {
        nuevos.contexto = porNombre(catalogos.contextos, cambios.contexto)
        if (!nuevos.contexto) throw validacion(`contexto "${cambios.contexto}" no existe. Válidos: ${catalogos.contextos.join(', ')}`)
      }
      if (cambios.fecha && cambios.fecha > hoyIso(ctx.ahora())) throw validacion(`fecha ${cambios.fecha} es futura`)
      return [{
        titulo: `Editar gasto ${etiquetaGasto(g)}`,
        detalle: exigirCambio(diff(g, nuevos)),
        peticion: peticion('PATCH', `/api/gastos/${enc(g.id)}`, nuevos),
      }]
    },
  },
  confirmar: {
    riesgo: 'edicion',
    doc: '{ ids: string[] (1–50) } — pasa gastos pendientes de la bandeja a confirmados (una operación por gasto). Los que ya están confirmados se omiten.',
    schema: z.strictObject({ ids: idsGasto }),
    async preparar({ ids }, ctx) {
      const items = []
      for (const id of [...new Set(ids)]) {
        const g = await gastoPorId(id, ctx)
        if (g.estado === 'confirmado') continue
        if (g.estado === 'descartado') throw validacion(`El gasto ${etiquetaGasto(g)} está descartado`)
        items.push({
          titulo: `Confirmar gasto ${etiquetaGasto(g)}`,
          detalle: [{ campo: 'estado', antes: g.estado, despues: 'confirmado' }],
          peticion: peticion('PATCH', `/api/gastos/${enc(g.id)}`, { estado: 'confirmado' }),
        })
      }
      if (items.length === 0) throw validacion('Todos esos gastos ya están confirmados')
      return items
    },
  },
  eliminar: {
    riesgo: 'eliminacion',
    doc: '{ ids: string[] (1–50) } — borra gastos (una operación por gasto).',
    schema: z.strictObject({ ids: idsGasto }),
    async preparar({ ids }, ctx) {
      const items = []
      for (const id of [...new Set(ids)]) {
        const g = await gastoPorId(id, ctx)
        items.push({
          titulo: `Eliminar gasto ${etiquetaGasto(g)}`,
          detalle: resumenDe(g, ['fecha', 'motivo', 'banco', 'monto', 'usd', 'estado']),
          peticion: peticion('DELETE', `/api/gastos/${enc(g.id)}`),
        })
      }
      return items
    },
  },
  no_duplicado: {
    riesgo: 'edicion',
    doc: '{ id_a, id_b } — marca dos gastos como "no es duplicado" para que el detector deje de agruparlos.',
    schema: z.strictObject({ id_a: idTexto, id_b: idTexto }),
    async preparar({ id_a, id_b }, ctx) {
      if (id_a === id_b) throw validacion('id_a e id_b son el mismo gasto')
      const [a, b] = [await gastoPorId(id_a, ctx), await gastoPorId(id_b, ctx)]
      return [{
        titulo: `No es duplicado: ${etiquetaGasto(a)} y ${etiquetaGasto(b)}`,
        detalle: [],
        peticion: peticion('POST', '/api/gastos/duplicados/excluir', { id_a: a.id, id_b: b.id }),
      }]
    },
  },
}

// ─── Viajes ──────────────────────────────────────────────────────────────────

const viajesAcciones = {
  editar: {
    riesgo: 'edicion',
    doc: '{ viaje: nombre, cambios: { nombre?, emoji?, fecha_desde?, fecha_hasta?, presupuesto?, estado?, nota? } } — edita o renombra un viaje.',
    schema: z.strictObject({
      viaje: idTexto,
      cambios: alMenosUno(z.strictObject({
        nombre: z.string().trim().min(1).max(80).optional(),
        emoji: z.string().trim().max(8).nullable().optional(),
        fecha_desde: fechaSchema.optional(),
        fecha_hasta: fechaSchema.optional(),
        presupuesto: z.number().int().min(0).nullable().optional(),
        estado: z.enum(['planificado', 'en_curso', 'cerrado']).optional(),
        nota: z.string().trim().max(300).nullable().optional(),
      })),
    }),
    async preparar({ viaje, cambios }, ctx) {
      const v = await viajePorNombre(viaje, ctx)
      return [{
        titulo: `Editar viaje "${v.nombre}"`,
        detalle: exigirCambio(diff(v, cambios)),
        peticion: peticion('PATCH', `/api/viajes/${enc(v.id)}`, cambios),
      }]
    },
  },
  eliminar: {
    riesgo: 'eliminacion',
    doc: '{ viaje: nombre } — borra el viaje. Sus gastos no se borran: quedan sin viaje.',
    schema: z.strictObject({ viaje: idTexto }),
    async preparar({ viaje }, ctx) {
      const v = await viajePorNombre(viaje, ctx)
      return [{
        titulo: `Eliminar viaje "${v.nombre}" (${v.n_gastos ?? 0} gastos quedan sin viaje)`,
        detalle: resumenDe(v, ['nombre', 'fecha_desde', 'fecha_hasta', 'presupuesto', 'estado']),
        peticion: peticion('DELETE', `/api/viajes/${enc(v.id)}`),
      }]
    },
  },
  asignar_gastos: {
    riesgo: 'edicion',
    doc: '{ viaje: nombre, gasto_ids: string[] (1–50), sugerir_categoria?: boolean (default true) } — etiqueta gastos existentes con el viaje y, salvo sugerir_categoria=false, les sugiere ALE/VIAJES si no tenían categoría a mano.',
    schema: z.strictObject({ viaje: idTexto, gasto_ids: idsGasto, sugerir_categoria: z.boolean().default(true) }),
    async preparar({ viaje, gasto_ids, sugerir_categoria }, ctx) {
      const v = await viajePorNombre(viaje, ctx)
      const gastos = []
      for (const id of [...new Set(gasto_ids)]) gastos.push(await gastoPorId(id, ctx))
      return [{
        titulo: `Asignar ${gastos.length} gasto${gastos.length === 1 ? '' : 's'} al viaje "${v.nombre}"`,
        detalle: gastos.map(g => ({ campo: 'gasto', antes: null, despues: etiquetaGasto(g) })),
        peticion: peticion('POST', `/api/viajes/${enc(v.id)}/asignar`, { gasto_ids: gastos.map(g => g.id), sugerir_categoria }),
      }]
    },
  },
  quitar_gastos: {
    riesgo: 'edicion',
    doc: '{ gasto_ids: string[] (1–50) } — quita el viaje a esos gastos.',
    schema: z.strictObject({ gasto_ids: idsGasto }),
    async preparar({ gasto_ids }, ctx) {
      const gastos = []
      for (const id of [...new Set(gasto_ids)]) gastos.push(await gastoPorId(id, ctx))
      return [{
        titulo: `Quitar el viaje a ${gastos.length} gasto${gastos.length === 1 ? '' : 's'}`,
        detalle: gastos.map(g => ({ campo: 'gasto', antes: etiquetaGasto(g) })),
        peticion: peticion('POST', '/api/viajes/desasignar', { gasto_ids: gastos.map(g => g.id) }),
      }]
    },
  },
}

// ─── Ingresos ────────────────────────────────────────────────────────────────

async function ingresoPorId(id, ctx) {
  const lista = await ctx.leer('/api/ingresos')
  return requerir(Array.isArray(lista) ? lista.find(i => Number(i.id) === id) : null, `No existe el ingreso ${id}`)
}

const etiquetaIngreso = (i) => `${i.fuente} ${clp(i.monto)} (${i.fecha})`

const ingresosAcciones = {
  editar: {
    riesgo: 'dinero',
    doc: '{ id: number, cambios: { fecha?, fuente?, monto?, nota?, fondo? } } — edita un ingreso (pendiente o confirmado). Los de pagos de clases no se editan.',
    schema: z.strictObject({
      id: idNum,
      cambios: alMenosUno(z.strictObject({
        fecha: fechaSchema.optional(),
        fuente: z.string().trim().min(1).optional().describe('Fuente del catálogo (consultar fuentes_ingreso)'),
        monto: z.number().int().positive().optional(),
        nota: z.string().trim().max(200).nullable().optional(),
        fondo: z.string().trim().max(80).nullable().optional().describe('Solo para la fuente "Uso de fondos"'),
      })),
    }),
    async preparar({ id, cambios }, ctx) {
      const i = await ingresoPorId(id, ctx)
      if (i.origen === 'clases') throw new ErrorTool('conflicto', 'Un ingreso de pago de clases no se edita: hay que deshacer el pago (clases → deshacer_pago)')
      return [{
        titulo: `Editar ingreso ${etiquetaIngreso(i)}`,
        detalle: exigirCambio(diff(i, cambios)),
        peticion: peticion('PATCH', `/api/ingresos/${i.id}`, cambios),
      }]
    },
  },
  eliminar: {
    riesgo: 'eliminacion',
    doc: '{ id: number } — borra un ingreso. Los de pagos de clases no se borran así.',
    schema: z.strictObject({ id: idNum }),
    async preparar({ id }, ctx) {
      const i = await ingresoPorId(id, ctx)
      if (i.origen === 'clases') throw new ErrorTool('conflicto', 'Un ingreso de pago de clases no se borra: hay que deshacer el pago (clases → deshacer_pago)')
      return [{
        titulo: `Eliminar ingreso ${etiquetaIngreso(i)}`,
        detalle: resumenDe(i, ['fuente', 'monto', 'fecha', 'estado', 'nota']),
        peticion: peticion('DELETE', `/api/ingresos/${i.id}`),
      }]
    },
  },
  crear_fuente: {
    riesgo: 'edicion',
    doc: '{ nombre, tipo?: "fijo"|"variable"|"fondos", dia_esperado?: 1–31 (solo fijo), activa?: boolean } — agrega una fuente al catálogo de ingresos.',
    schema: z.strictObject({
      nombre: z.string().trim().min(1).max(80),
      tipo: z.enum(['fijo', 'variable', 'fondos']).default('variable'),
      dia_esperado: z.number().int().min(1).max(31).optional(),
      activa: z.boolean().default(true),
    }),
    async preparar(datos) {
      return [{
        titulo: `Crear fuente de ingreso "${datos.nombre}"`,
        detalle: diff(null, datos),
        peticion: peticion('POST', '/api/ingresos/fuentes', datos),
      }]
    },
  },
  editar_fuente: {
    riesgo: 'edicion',
    doc: '{ id: number, cambios: { nombre?, tipo?, dia_esperado?, activa? } } — edita, renombra o desactiva una fuente. Renombrar también renombra sus ingresos y su previsto.',
    schema: z.strictObject({
      id: idNum,
      cambios: alMenosUno(z.strictObject({
        nombre: z.string().trim().min(1).max(80).optional(),
        tipo: z.enum(['fijo', 'variable', 'fondos']).optional(),
        dia_esperado: z.number().int().min(1).max(31).nullable().optional(),
        activa: z.boolean().optional(),
      })),
    }),
    async preparar({ id, cambios }, ctx) {
      const fuentes = await ctx.leer('/api/ingresos/fuentes')
      const f = requerir(Array.isArray(fuentes) ? fuentes.find(x => Number(x.id) === id) : null, `No existe la fuente ${id}`)
      return [{
        titulo: `Editar fuente de ingreso "${f.nombre}"`,
        detalle: exigirCambio(diff(f, cambios)),
        peticion: peticion('PATCH', `/api/ingresos/fuentes/${f.id}`, cambios),
      }]
    },
  },
}

// ─── Clases ──────────────────────────────────────────────────────────────────

const clasesAcciones = {
  editar_alumno: {
    riesgo: 'edicion',
    doc: '{ alumno_id: number, cambios: { nombre?, precio_hora_default?, activo?, familia_id?: number|null } } — edita, renombra, desactiva o cambia de familia a un alumno.',
    schema: z.strictObject({
      alumno_id: idNum,
      cambios: alMenosUno(z.strictObject({
        nombre: z.string().trim().min(1).max(80).optional(),
        precio_hora_default: z.number().int().positive().optional(),
        activo: z.boolean().optional(),
        familia_id: idNum.nullable().optional(),
      })),
    }),
    async preparar({ alumno_id, cambios }, ctx) {
      const alumnos = await ctx.leer('/api/clases/alumnos')
      const a = requerir(Array.isArray(alumnos) ? alumnos.find(x => Number(x.id) === alumno_id) : null, `No existe el alumno ${alumno_id}`)
      return [{
        titulo: `Editar alumno "${a.nombre}"`,
        detalle: exigirCambio(diff(a, cambios)),
        peticion: peticion('PATCH', `/api/clases/alumnos/${a.id}`, cambios),
      }]
    },
  },
  crear_familia: {
    riesgo: 'edicion',
    doc: '{ nombre, apoderado_nombre?, apoderado_telefono? } — crea una familia (cuenta de cobro de hermanos).',
    schema: z.strictObject({
      nombre: z.string().trim().min(1).max(80),
      apoderado_nombre: z.string().trim().max(80).optional(),
      apoderado_telefono: z.string().trim().max(30).optional(),
    }),
    async preparar(datos) {
      return [{
        titulo: `Crear familia "${datos.nombre}"`,
        detalle: diff(null, datos),
        peticion: peticion('POST', '/api/clases/familias', datos),
      }]
    },
  },
  editar_familia: {
    riesgo: 'edicion',
    doc: '{ familia_id: number, cambios: { nombre?, apoderado_nombre?, apoderado_telefono? } } — edita o renombra una familia.',
    schema: z.strictObject({
      familia_id: idNum,
      cambios: alMenosUno(z.strictObject({
        nombre: z.string().trim().min(1).max(80).optional(),
        apoderado_nombre: z.string().trim().max(80).optional(),
        apoderado_telefono: z.string().trim().max(30).optional(),
      })),
    }),
    async preparar({ familia_id, cambios }, ctx) {
      const familias = await ctx.leer('/api/clases/familias')
      const f = requerir(Array.isArray(familias) ? familias.find(x => Number(x.id) === familia_id) : null, `No existe la familia ${familia_id}`)
      return [{
        titulo: `Editar familia "${f.nombre}"`,
        detalle: exigirCambio(diff(f, cambios)),
        peticion: peticion('PATCH', `/api/clases/familias/${f.id}`, cambios),
      }]
    },
  },
  eliminar_familia: {
    riesgo: 'eliminacion',
    doc: '{ familia_id: number } — borra una familia vacía (sin alumnos ni pagos).',
    schema: z.strictObject({ familia_id: idNum }),
    async preparar({ familia_id }, ctx) {
      const familias = await ctx.leer('/api/clases/familias')
      const f = requerir(Array.isArray(familias) ? familias.find(x => Number(x.id) === familia_id) : null, `No existe la familia ${familia_id}`)
      return [{
        titulo: `Eliminar familia "${f.nombre}"`,
        detalle: resumenDe(f, ['nombre', 'apoderado_nombre', 'apoderado_telefono']),
        peticion: peticion('DELETE', `/api/clases/familias/${f.id}`),
      }]
    },
  },
  eliminar_clase: {
    riesgo: 'eliminacion',
    doc: '{ clase_id: number } — borra una clase sin cobrar. Una pagada o con pago por confirmar no se puede borrar.',
    schema: z.strictObject({ clase_id: idNum }),
    async preparar({ clase_id }, ctx) {
      const r = await ctx.obtenerClase(clase_id)
      const c = requerir(r?.clase, `No existe la clase ${clase_id}`)
      return [{
        titulo: `Eliminar clase de ${c.alumno} del ${c.fecha} ${c.hora_inicio || ''}`.trim(),
        detalle: resumenDe(c, ['alumno', 'fecha', 'hora_inicio', 'monto', 'estado', 'cobro']),
        peticion: peticion('DELETE', `/api/clases/${c.id}`),
      }]
    },
  },
  deshacer_pago: {
    riesgo: 'dinero',
    doc: '{ pago_id: number } — deshace un pago de clases: las clases vuelven a pendiente y se borra su ingreso.',
    schema: z.strictObject({ pago_id: idNum }),
    async preparar({ pago_id }, ctx) {
      const pagos = await ctx.leer('/api/clases/pagos?limite=500')
      const p = requerir(Array.isArray(pagos) ? pagos.find(x => Number(x.id) === pago_id) : null, `No existe el pago ${pago_id} entre los últimos 500 (consultar clases_pagos)`)
      return [{
        titulo: `Deshacer pago de clases #${p.id} ${p.monto != null ? clp(p.monto) : ''}`.trim(),
        detalle: resumenDe(p, ['fecha', 'monto', 'estado']),
        peticion: peticion('DELETE', `/api/clases/pagos/${p.id}`),
      }]
    },
  },
}

// ─── Presupuesto ─────────────────────────────────────────────────────────────

const presupuestoAcciones = {
  editar: {
    riesgo: 'edicion',
    doc: '{ ciclo: YYYY-MM, categorias?: [{ grupo, subcategoria, previsto?, fgp?, quitar? }], ingresos?: [{ fuente, monto }], fondos?: [{ nombre, previsto_aportar?, objetivo?, estado?: "activo"|"cerrado", fecha_meta?, emoji? }] } — cambia montos previstos del presupuesto de un ciclo que ya existe. `quitar: true` borra la subcategoría.',
    schema: z.strictObject({
      ciclo: cicloSchema,
      categorias: z.array(z.strictObject({
        grupo: z.string().trim().min(1),
        subcategoria: z.string().trim().min(1),
        previsto: z.number().min(0).optional(),
        fgp: z.boolean().optional(),
        quitar: z.boolean().optional(),
      })).max(60).optional(),
      ingresos: z.array(z.strictObject({ fuente: z.string().trim().min(1), monto: z.number().min(0) })).max(30).optional(),
      fondos: z.array(z.strictObject({
        nombre: z.string().trim().min(1),
        previsto_aportar: z.number().min(0).optional(),
        objetivo: z.number().min(0).optional(),
        estado: z.enum(['activo', 'cerrado']).optional(),
        fecha_meta: fechaSchema.nullable().optional(),
        emoji: z.string().trim().max(8).optional(),
      })).max(30).optional(),
    }).refine(d => d.categorias?.length || d.ingresos?.length || d.fondos?.length, 'No hay ningún cambio'),
    async preparar({ ciclo, categorias = [], ingresos = [], fondos = [] }, ctx) {
      const ruta = `/api/presupuesto/${ciclo}`
      const actual = await ctx.leer(ruta)
      if (!actual?.categorias) throw noEncontrado(`El ciclo ${ciclo} no tiene presupuesto: usá copiar_ciclo_anterior primero`)
      const nuevo = structuredClone({ ingresos: actual.ingresos || {}, categorias: actual.categorias, fondos: actual.fondos || {} })
      const detalle = []
      let riesgo = 'edicion'
      for (const c of categorias) {
        const previo = actual.categorias?.[c.grupo]?.subcategorias?.[c.subcategoria]
        if (c.quitar) {
          if (!previo) throw noEncontrado(`No existe ${c.grupo} › ${c.subcategoria} en ${ciclo}`)
          delete nuevo.categorias[c.grupo].subcategorias[c.subcategoria]
          riesgo = 'eliminacion'
          detalle.push({ campo: `${c.grupo} › ${c.subcategoria}`, antes: previo.previsto, despues: 'se quita' })
          continue
        }
        if (!nuevo.categorias[c.grupo]) nuevo.categorias[c.grupo] = { subcategorias: {} }
        const base = nuevo.categorias[c.grupo].subcategorias[c.subcategoria] || { previsto: 0, fgp: false }
        const final = { previsto: c.previsto ?? base.previsto, fgp: c.fgp ?? base.fgp }
        nuevo.categorias[c.grupo].subcategorias[c.subcategoria] = final
        if (c.previsto !== undefined && previo?.previsto !== final.previsto) detalle.push({ campo: `${c.grupo} › ${c.subcategoria}`, antes: previo?.previsto ?? null, despues: final.previsto })
        if (c.fgp !== undefined && previo?.fgp !== final.fgp) detalle.push({ campo: `${c.grupo} › ${c.subcategoria} (FGP)`, antes: previo?.fgp ?? null, despues: final.fgp })
      }
      for (const i of ingresos) {
        if (actual.ingresos?.[i.fuente] === i.monto) continue
        detalle.push({ campo: `Ingreso previsto: ${i.fuente}`, antes: actual.ingresos?.[i.fuente] ?? null, despues: i.monto })
        nuevo.ingresos[i.fuente] = i.monto
      }
      for (const { nombre, ...cambios } of fondos) {
        const previo = actual.fondos?.[nombre]
        if (!previo) throw noEncontrado(`No existe el fondo "${nombre}" en ${ciclo}`)
        nuevo.fondos[nombre] = { ...previo, ...cambios }
        for (const f of diff(previo, cambios)) detalle.push({ ...f, campo: `Fondo ${nombre}: ${f.campo}` })
      }
      exigirCambio(detalle)
      return [{
        riesgo,
        titulo: `Editar presupuesto ${ciclo} (${detalle.length} cambio${detalle.length === 1 ? '' : 's'})`,
        detalle,
        peticion: peticion('PUT', ruta, nuevo),
      }]
    },
  },
  copiar_ciclo_anterior: {
    riesgo: 'edicion',
    doc: '{ ciclo: YYYY-MM } — copia el presupuesto del ciclo anterior sobre este (reemplaza lo que haya, salvo fondos cerrados que no se copian).',
    schema: z.strictObject({ ciclo: cicloSchema }),
    async preparar({ ciclo }, ctx) {
      const actual = await ctx.leer(`/api/presupuesto/${ciclo}`)
      return [{
        titulo: `Copiar el presupuesto del ciclo anterior sobre ${ciclo}${actual?.categorias ? ' (reemplaza el que ya existe)' : ''}`,
        detalle: [],
        peticion: peticion('POST', `/api/presupuesto/${ciclo}/copiar-anterior`),
      }]
    },
  },
}

// ─── Configuración: catálogos, reglas de mapeo, memoria de comercios ─────────

const TIPOS_CATALOGO = ['grupos', 'subcategorias', 'tipos', 'bancos', 'contextos']
const AVISO_CATALOGO = 'Los gastos ya guardados conservan el nombre anterior: renombrar o borrar un elemento del catálogo no los actualiza.'

async function elementoCatalogo(tipo, id, ctx) {
  const lista = await ctx.leer(`/api/catalogos/${tipo === 'subcategorias' ? 'grupos' : tipo}`)
  if (!Array.isArray(lista)) throw noEncontrado(`No se pudo leer el catálogo ${tipo}`)
  const plano = tipo === 'subcategorias' ? lista.flatMap(g => (g.subcategorias || []).map(s => ({ ...s, grupo_id: g.id }))) : lista
  return requerir(plano.find(x => String(x.id) === String(id)), `No existe "${id}" en el catálogo ${tipo}`)
}

const reglaSchema = z.strictObject({
  prioridad: z.number().int().min(0),
  contexto: z.string().nullable().optional(),
  tipo: z.string().nullable().optional(),
  banco: z.string().nullable().optional(),
  motivo_regex: z.string().max(200).nullable().optional(),
  grupo_dest: z.string().trim().min(1).describe('Grupo destino, o "_NONE_" para "sin mapeo"'),
  subcat_dest: z.string().nullable().optional(),
  descripcion: z.string().max(200).nullable().optional(),
})

function validarRegex(texto) {
  if (!texto) return
  try { new RegExp(texto, 'i') } catch { throw validacion(`motivo_regex no es una expresión regular válida: ${texto}`) }
}

const configuracionAcciones = {
  catalogo_crear: {
    riesgo: 'edicion',
    doc: `{ tipo: ${TIPOS_CATALOGO.join('|')}, id: string, nombre, orden?: number, grupo_id?: string (obligatorio en subcategorias) } — agrega un elemento a un catálogo.`,
    schema: z.strictObject({
      tipo: z.enum(TIPOS_CATALOGO),
      id: z.string().trim().min(1).max(80),
      nombre: z.string().trim().min(1).max(80),
      orden: z.number().int().min(0).optional(),
      grupo_id: z.string().trim().min(1).optional(),
    }),
    async preparar(d, ctx) {
      if (d.tipo === 'subcategorias' && !d.grupo_id) throw validacion('grupo_id es obligatorio en subcategorias')
      const grupos = await ctx.leer('/api/catalogos/grupos')
      if (d.tipo === 'subcategorias' && !grupos?.some(g => String(g.id) === d.grupo_id)) throw validacion(`grupo_id "${d.grupo_id}" no existe`)
      return [{
        titulo: `Agregar "${d.nombre}" al catálogo ${d.tipo}`,
        detalle: diff(null, d),
        peticion: peticion('POST', `/api/catalogos/${d.tipo}`, { id: d.id, nombre: d.nombre, orden: d.orden ?? 0, ...(d.grupo_id && { grupo_id: d.grupo_id }) }),
      }]
    },
  },
  catalogo_renombrar: {
    riesgo: 'edicion',
    doc: `{ tipo: ${TIPOS_CATALOGO.join('|')}, id: string, nombre, orden?: number } — renombra o reordena un elemento de un catálogo (ids de consultar catalogo_*). ${AVISO_CATALOGO}`,
    schema: z.strictObject({
      tipo: z.enum(TIPOS_CATALOGO),
      id: z.string().trim().min(1),
      nombre: z.string().trim().min(1).max(80),
      orden: z.number().int().min(0).optional(),
    }),
    async preparar(d, ctx) {
      const e = await elementoCatalogo(d.tipo, d.id, ctx)
      const body = { nombre: d.nombre, orden: d.orden ?? e.orden ?? 0 }
      return [{
        titulo: `Renombrar "${e.nombre}" → "${d.nombre}" en ${d.tipo}`,
        detalle: [...exigirCambio(diff(e, body)), { campo: 'aviso', antes: null, despues: AVISO_CATALOGO }],
        peticion: peticion('PUT', `/api/catalogos/${d.tipo}/${enc(d.id)}`, body),
      }]
    },
  },
  catalogo_eliminar: {
    riesgo: 'eliminacion',
    doc: `{ tipo: ${TIPOS_CATALOGO.join('|')}, id: string } — borra un elemento del catálogo (borrar un grupo borra sus subcategorías; un tipo en uso no se puede borrar). ${AVISO_CATALOGO}`,
    schema: z.strictObject({ tipo: z.enum(TIPOS_CATALOGO), id: z.string().trim().min(1) }),
    async preparar(d, ctx) {
      const e = await elementoCatalogo(d.tipo, d.id, ctx)
      return [{
        titulo: `Eliminar "${e.nombre}" del catálogo ${d.tipo}`,
        detalle: [...resumenDe(e, ['id', 'nombre', 'orden']), { campo: 'aviso', antes: null, despues: AVISO_CATALOGO }],
        peticion: peticion('DELETE', `/api/catalogos/${d.tipo}/${enc(d.id)}`),
      }]
    },
  },
  regla_crear: {
    riesgo: 'edicion',
    doc: '{ prioridad, contexto?, tipo?, banco?, motivo_regex?, grupo_dest, subcat_dest?, descripcion? } — agrega una regla de mapeo (gasto → categoría presupuestaria). Menor prioridad se evalúa primero; grupo_dest "_NONE_" = sin mapeo.',
    schema: reglaSchema,
    async preparar(d) {
      validarRegex(d.motivo_regex)
      return [{
        titulo: `Crear regla de mapeo → ${d.grupo_dest}${d.subcat_dest ? ` › ${d.subcat_dest}` : ''}`,
        detalle: diff(null, d),
        peticion: peticion('POST', '/api/reglas-mapeo', d),
      }]
    },
  },
  regla_editar: {
    riesgo: 'edicion',
    doc: '{ id: number, cambios: { prioridad?, contexto?, tipo?, banco?, motivo_regex?, grupo_dest?, subcat_dest?, descripcion?, activa? } } — edita o desactiva una regla de mapeo (ids de consultar reglas_mapeo).',
    schema: z.strictObject({
      id: idNum,
      cambios: alMenosUno(reglaSchema.partial().extend({ activa: z.boolean().optional() })),
    }),
    async preparar({ id, cambios }, ctx) {
      validarRegex(cambios.motivo_regex)
      const reglas = await ctx.leer('/api/reglas-mapeo')
      const r = requerir(Array.isArray(reglas) ? reglas.find(x => Number(x.id) === id) : null, `No existe la regla ${id}`)
      // El PUT reemplaza la regla entera: se manda la actual con los cambios encima.
      const completa = {
        prioridad: r.prioridad, contexto: r.contexto, tipo: r.tipo, banco: r.banco, motivo_regex: r.motivo_regex,
        grupo_dest: r.grupo_dest, subcat_dest: r.subcat_dest, descripcion: r.descripcion, activa: r.activa, ...cambios,
      }
      return [{
        titulo: `Editar regla de mapeo #${r.id}${r.descripcion ? ` (${r.descripcion})` : ''}`,
        detalle: exigirCambio(diff(r, cambios)),
        peticion: peticion('PUT', `/api/reglas-mapeo/${r.id}`, completa),
      }]
    },
  },
  regla_eliminar: {
    riesgo: 'eliminacion',
    doc: '{ id: number } — borra una regla de mapeo.',
    schema: z.strictObject({ id: idNum }),
    async preparar({ id }, ctx) {
      const reglas = await ctx.leer('/api/reglas-mapeo')
      const r = requerir(Array.isArray(reglas) ? reglas.find(x => Number(x.id) === id) : null, `No existe la regla ${id}`)
      return [{
        titulo: `Eliminar regla de mapeo #${r.id}${r.descripcion ? ` (${r.descripcion})` : ''}`,
        detalle: resumenDe(r, ['prioridad', 'contexto', 'tipo', 'banco', 'motivo_regex', 'grupo_dest', 'subcat_dest']),
        peticion: peticion('DELETE', `/api/reglas-mapeo/${r.id}`),
      }]
    },
  },
  olvidar_comercio: {
    riesgo: 'eliminacion',
    doc: '{ comercio: string } — borra de la memoria de comercios un mapeo mal aprendido (el valor `comercio_normalizado` de consultar comercios).',
    schema: z.strictObject({ comercio: z.string().trim().min(1) }),
    async preparar({ comercio }, ctx) {
      const lista = await ctx.leer('/api/comercios')
      const c = requerir(Array.isArray(lista) ? lista.find(x => x.comercio_normalizado === comercio) : null, `No hay un comercio "${comercio}" en la memoria`)
      return [{
        titulo: `Olvidar el comercio "${c.comercio_normalizado}"`,
        detalle: resumenDe(c, ['comercio_normalizado', 'tipos', 'contexto', 'presupuesto_manual']),
        peticion: peticion('DELETE', `/api/comercios/${enc(c.comercio_normalizado)}`),
      }]
    },
  },
}

// ─── Fondos: ahorro, reservas externas, FGP ──────────────────────────────────

async function reservaPorId(id, ctx) {
  const lista = await ctx.leer('/api/reservas')
  return requerir(Array.isArray(lista) ? lista.find(r => Number(r.id) === id) : null, `No existe la reserva ${id}`)
}

const fondosAcciones = {
  reserva_crear: {
    riesgo: 'edicion',
    doc: '{ nombre, emoji?, vinculado: { grupo, subcategoria? }, tasa_anual?: number } — crea una reserva de ahorro externa (ej. Mercado Pago). El grupo/subcategoría tiene que existir en el catálogo.',
    schema: z.strictObject({
      nombre: z.string().trim().min(1).max(80),
      emoji: z.string().trim().max(8).optional(),
      vinculado: z.strictObject({ grupo: z.string().trim().min(1), subcategoria: z.string().trim().min(1).optional() }),
      tasa_anual: z.number().min(0).max(1).optional().describe('Fracción anual, ej. 0.05 = 5%'),
    }),
    async preparar(d) {
      return [{
        titulo: `Crear reserva "${d.nombre}"`,
        detalle: diff(null, d),
        peticion: peticion('POST', '/api/reservas', d),
      }]
    },
  },
  reserva_editar: {
    riesgo: 'edicion',
    doc: '{ reserva_id: number, cambios: { nombre?, emoji?, tasa_anual?, activa? } } — edita, renombra o archiva (activa=false) una reserva.',
    schema: z.strictObject({
      reserva_id: idNum,
      cambios: alMenosUno(z.strictObject({
        nombre: z.string().trim().min(1).max(80).optional(),
        emoji: z.string().trim().max(8).nullable().optional(),
        tasa_anual: z.number().min(0).max(1).nullable().optional(),
        activa: z.boolean().optional(),
      })),
    }),
    async preparar({ reserva_id, cambios }, ctx) {
      const r = await reservaPorId(reserva_id, ctx)
      return [{
        titulo: `Editar reserva "${r.nombre}"`,
        detalle: exigirCambio(diff(r, cambios)),
        peticion: peticion('PATCH', `/api/reservas/${r.id}`, cambios),
      }]
    },
  },
  reserva_saldo: {
    riesgo: 'dinero',
    doc: '{ reserva_id: number, monto: number, fecha: YYYY-MM-DD } — registra el saldo leído de una reserva (corrige el del mismo día).',
    schema: z.strictObject({ reserva_id: idNum, monto: z.number().min(0), fecha: fechaSchema }),
    async preparar({ reserva_id, monto, fecha }, ctx) {
      const r = await reservaPorId(reserva_id, ctx)
      return [{
        titulo: `Registrar saldo de "${r.nombre}": ${clp(monto)} al ${fecha}`,
        detalle: [{ campo: 'saldo', antes: null, despues: monto }],
        peticion: peticion('POST', `/api/reservas/${r.id}/saldos`, { monto, fecha }),
      }]
    },
  },
  ahorro_movimiento: {
    riesgo: 'dinero',
    doc: '{ fondo: nombre del fondo de ahorro, tipo: "aporte"|"ajuste", monto: number (ajuste puede ser negativo), fecha? (default hoy), nota? } — aporta o ajusta un fondo de ahorro manual del presupuesto (consultar presupuesto para ver los fondos). Los fondos vinculados a una categoría se alimentan solos con sus gastos y no aceptan aportes.',
    schema: z.strictObject({
      fondo: z.string().trim().min(1),
      tipo: z.enum(['aporte', 'ajuste']),
      monto: z.number().refine(n => n !== 0, 'no puede ser 0'),
      fecha: fechaSchema.optional(),
      nota: z.string().trim().max(200).optional(),
    }).refine(d => d.tipo === 'ajuste' || d.monto > 0, { message: 'un aporte tiene que ser positivo', path: ['monto'] }),
    async preparar({ fondo, ...datos }, ctx) {
      const mov = { ...datos, fecha: datos.fecha ?? hoyIso(ctx.ahora()) }
      // La API acepta cualquier nombre: un nombre mal escrito dejaría movimientos huérfanos.
      const ciclos = [...new Set([obtenerCicloFinanciero(mov.fecha), obtenerCicloActual()])]
      let fondos = null
      for (const ciclo of ciclos) {
        fondos = (await ctx.leer(`/api/presupuesto/${ciclo}`))?.fondos
        if (fondos) break
      }
      const nombre = Object.keys(fondos || {}).find(n => n.toLowerCase() === fondo.toLowerCase())
      if (!nombre) throw validacion(`El fondo "${fondo}" no existe. Fondos: ${Object.keys(fondos || {}).join(', ') || '(ninguno)'}`)
      if (fondos[nombre].vinculado) throw validacion(`"${nombre}" está vinculado a una categoría: se alimenta con sus gastos, no con aportes`)
      return [{
        titulo: `${mov.tipo === 'aporte' ? 'Aportar' : 'Ajustar'} ${clp(mov.monto)} al fondo "${nombre}"`,
        detalle: diff(null, mov),
        peticion: peticion('POST', `/api/fondos-ahorro/${enc(nombre)}/movimientos`, mov),
      }]
    },
  },
  fgp_movimiento: {
    riesgo: 'dinero',
    doc: '{ tipo: "cobertura"|"deficit"|"ajuste", ciclo: YYYY-MM, monto: number, fecha?, origen?: string, fondo_nombre?: string (solo cobertura), nota? } — registra un movimiento del Fondo Gastos Previstos.',
    schema: z.strictObject({
      tipo: z.enum(['cobertura', 'deficit', 'ajuste']),
      ciclo: cicloSchema,
      monto: z.number().refine(n => n !== 0, 'no puede ser 0'),
      fecha: fechaSchema.optional(),
      origen: z.string().trim().max(80).optional(),
      fondo_nombre: z.string().trim().max(80).optional(),
      nota: z.string().trim().max(200).optional(),
    }),
    async preparar(d) {
      return [{
        titulo: `FGP ${d.tipo} ${clp(d.monto)} (ciclo ${d.ciclo})`,
        detalle: diff(null, d),
        peticion: peticion('POST', '/api/fgp/movimientos', d),
      }]
    },
  },
  fgp_borrar_movimiento: {
    riesgo: 'eliminacion',
    doc: '{ id: number } — deshace un movimiento del FGP (uno de traspaso devuelve todo su lote a pendiente).',
    schema: z.strictObject({ id: idNum }),
    async preparar({ id }, ctx) {
      const lista = await ctx.leer('/api/fgp/movimientos')
      const m = requerir(Array.isArray(lista) ? lista.find(x => Number(x.id) === id) : null, `No existe el movimiento FGP ${id}`)
      return [{
        titulo: `Deshacer movimiento FGP #${m.id} (${m.tipo} ${clp(m.monto)})`,
        detalle: resumenDe(m, ['tipo', 'ciclo', 'monto', 'fecha', 'nota']),
        peticion: peticion('DELETE', `/api/fgp/movimientos/${m.id}`),
      }]
    },
  },
  fgp_traspaso: {
    riesgo: 'dinero',
    doc: '{ gasto_ids: string[] (1–50), modo: "mover"|"marcar" } — "mover" aporta al fondo TC lo gastado en FGP con tarjeta; "marcar" solo lo da por movido sin aportar.',
    schema: z.strictObject({ gasto_ids: idsGasto, modo: z.enum(['mover', 'marcar']) }),
    async preparar({ gasto_ids, modo }, ctx) {
      const gastos = []
      for (const id of [...new Set(gasto_ids)]) gastos.push(await gastoPorId(id, ctx))
      return [{
        titulo: `${modo === 'mover' ? 'Mover al fondo TC' : 'Marcar como ya movidos'} ${gastos.length} gasto${gastos.length === 1 ? '' : 's'} del FGP`,
        detalle: gastos.map(g => ({ campo: 'gasto', antes: null, despues: etiquetaGasto(g) })),
        peticion: peticion('POST', '/api/fgp/traspasos', { gasto_ids: gastos.map(g => g.id), modo }),
      }]
    },
  },
  fgp_standby: {
    riesgo: 'edicion',
    doc: '{ gasto_ids: string[] (1–50), activo: boolean } — deja en standby (o reactiva) gastos del FGP pendientes de mover.',
    schema: z.strictObject({ gasto_ids: idsGasto, activo: z.boolean() }),
    async preparar({ gasto_ids, activo }, ctx) {
      const gastos = []
      for (const id of [...new Set(gasto_ids)]) gastos.push(await gastoPorId(id, ctx))
      return [{
        titulo: `${activo ? 'Dejar en standby' : 'Reactivar'} ${gastos.length} gasto${gastos.length === 1 ? '' : 's'} del FGP`,
        detalle: gastos.map(g => ({ campo: 'gasto', antes: null, despues: etiquetaGasto(g) })),
        peticion: peticion('PUT', '/api/fgp/standby', { gasto_ids: gastos.map(g => g.id), activo }),
      }]
    },
  },
}

// ─── Tarjetas (Edwards y BICE) ───────────────────────────────────────────────

const tarjetaAcciones = {
  pagar: {
    riesgo: 'dinero',
    doc: '{ banco: "Edwards"|"BICE", moneda: "CLP"|"USD", gasto_ids: string[] (1–50), total_pagado: number, origen?: "fondo"|"directo"|"abonos" (default fondo), tipo_cambio?: number } — registra el pago de movimientos de tarjeta pendientes. "fondo" descuenta del fondo TC, "directo" solo marca pagado (se pagó en el banco), "abonos" consume abonos registrados. Todos los movimientos tienen que ser del mismo banco y moneda y su suma tiene que cuadrar con total_pagado.',
    schema: z.strictObject({
      banco, moneda, gasto_ids: idsGasto, total_pagado: montoPositivo,
      origen: z.enum(['fondo', 'directo', 'abonos']).default('fondo'),
      tipo_cambio: z.number().positive().optional(),
    }),
    async preparar(d, ctx) {
      const gastos = []
      for (const id of [...new Set(d.gasto_ids)]) {
        const g = await gastoPorId(id, ctx)
        if (g.banco !== d.banco) throw validacion(`El gasto ${etiquetaGasto(g)} es de ${g.banco}, no de ${d.banco}`)
        if (g.pagado) throw validacion(`El gasto ${etiquetaGasto(g)} ya está pagado`)
        gastos.push(g)
      }
      const cuerpo = { banco: d.banco, moneda: d.moneda, total_pagado: d.total_pagado, gasto_ids: gastos.map(g => g.id), origen: d.origen, ...(d.tipo_cambio && { tipo_cambio: d.tipo_cambio }) }
      return [{
        titulo: `Pagar ${gastos.length} movimiento${gastos.length === 1 ? '' : 's'} de ${d.banco}: ${monedaFmt(d.moneda, d.total_pagado)} (${d.origen})`,
        detalle: [{ campo: 'origen del pago', antes: null, despues: d.origen }, ...gastos.map(g => ({ campo: 'movimiento', antes: null, despues: etiquetaGasto(g) }))],
        peticion: peticion('POST', '/api/tarjeta/pagar', cuerpo),
      }]
    },
  },
  abono: {
    riesgo: 'dinero',
    doc: '{ banco, moneda, monto, fecha?, nota? } — registra un abono depositado directo en el banco (baja la deuda mostrada).',
    schema: z.strictObject({ banco, moneda, monto: montoPositivo, fecha: fechaSchema.optional(), nota: z.string().trim().max(200).optional() }),
    async preparar(d) {
      return [{
        titulo: `Abono a ${d.banco}: ${monedaFmt(d.moneda, d.monto)}`,
        detalle: diff(null, d),
        peticion: peticion('POST', '/api/tarjeta/abonos', d),
      }]
    },
  },
  borrar_abono: {
    riesgo: 'eliminacion',
    doc: '{ id: number } — borra un abono todavía no aplicado a movimientos (ids de consultar tarjeta_abonos).',
    schema: z.strictObject({ id: idNum }),
    async preparar({ id }, ctx) {
      const r = await ctx.leer('/api/tarjeta/abonos')
      const a = requerir(r?.movimientos?.find(x => Number(x.id) === id), `No existe el abono ${id}`)
      return [{
        titulo: `Borrar abono #${a.id} de ${a.banco}: ${monedaFmt(a.moneda, a.monto)}`,
        detalle: resumenDe(a, ['banco', 'moneda', 'monto', 'fecha', 'nota']),
        peticion: peticion('DELETE', `/api/tarjeta/abonos/${a.id}`),
      }]
    },
  },
  fondo_aporte: {
    riesgo: 'dinero',
    doc: '{ moneda, monto, fecha?, nota? } — aporta al fondo común de tarjetas.',
    schema: z.strictObject({ moneda, monto: montoPositivo, fecha: fechaSchema.optional(), nota: z.string().trim().max(200).optional() }),
    async preparar(d) {
      return [{
        titulo: `Aportar ${monedaFmt(d.moneda, d.monto)} al fondo TC`,
        detalle: diff(null, d),
        peticion: peticion('POST', '/api/tarjeta/fondo/aportes', d),
      }]
    },
  },
  fondo_retiro: {
    riesgo: 'dinero',
    doc: '{ moneda, monto, fecha?, nota? } — retira plata del fondo común de tarjetas sin pagar la tarjeta (no puede dejarlo en negativo).',
    schema: z.strictObject({ moneda, monto: montoPositivo, fecha: fechaSchema.optional(), nota: z.string().trim().max(200).optional() }),
    async preparar(d) {
      return [{
        titulo: `Retirar ${monedaFmt(d.moneda, d.monto)} del fondo TC`,
        detalle: diff(null, d),
        peticion: peticion('POST', '/api/tarjeta/fondo/retiros', d),
      }]
    },
  },
  fondo_saldo: {
    riesgo: 'dinero',
    doc: '{ moneda, saldo: number } — corrige el saldo del fondo TC a un valor absoluto (registra la diferencia como ajuste).',
    schema: z.strictObject({ moneda, saldo: z.number() }),
    async preparar(d, ctx) {
      const f = await ctx.leer('/api/tarjeta/fondo')
      return [{
        titulo: `Corregir el saldo del fondo TC (${d.moneda}) a ${monedaFmt(d.moneda, d.saldo)}`,
        detalle: [{ campo: `saldo ${d.moneda}`, antes: f?.saldos?.[d.moneda] ?? null, despues: d.saldo }],
        peticion: peticion('PUT', '/api/tarjeta/fondo/saldo', d),
      }]
    },
  },
  fondo_borrar_movimiento: {
    riesgo: 'eliminacion',
    doc: '{ id: number } — borra un aporte, retiro o ajuste del fondo TC (no un pago).',
    schema: z.strictObject({ id: idNum }),
    async preparar({ id }, ctx) {
      const f = await ctx.leer('/api/tarjeta/fondo')
      const m = requerir(f?.movimientos?.find(x => Number(x.id) === id), `No existe el movimiento ${id} entre los últimos del fondo TC`)
      return [{
        titulo: `Borrar movimiento #${m.id} del fondo TC (${m.tipo} ${monedaFmt(m.moneda, m.monto)})`,
        detalle: resumenDe(m, ['tipo', 'moneda', 'monto', 'fecha', 'nota']),
        peticion: peticion('DELETE', `/api/tarjeta/fondo/movimientos/${m.id}`),
      }]
    },
  },
  ciclo: {
    riesgo: 'edicion',
    doc: '{ banco, dia_cierre: 1–28, dia_pago?: 1–28|null } — cambia el día de cierre y de pago de una tarjeta.',
    schema: z.strictObject({ banco, dia_cierre: z.number().int().min(1).max(28), dia_pago: z.number().int().min(1).max(28).nullable().optional() }),
    async preparar(d, ctx) {
      const ciclos = await ctx.leer('/api/tarjeta/ciclos')
      const actual = Array.isArray(ciclos) ? ciclos.find(c => c.banco === d.banco) : null
      const { banco: b, ...cuerpo } = d
      return [{
        titulo: `Cambiar el ciclo de ${b}`,
        detalle: exigirCambio(diff(actual, cuerpo)),
        peticion: peticion('PUT', `/api/tarjeta/ciclos/${enc(b)}`, cuerpo),
      }]
    },
  },
}

// Una herramienta MCP por dominio; `acciones` es lo que el modelo puede hacer en cada una.
export const DOMINIOS_CAMBIOS = [
  {
    tool: 'cambiar_gastos',
    titulo: 'Cambiar gastos',
    resumen: 'editar un gasto, confirmarlo, eliminarlo o marcar dos como "no es duplicado"',
    acciones: gastosAcciones,
  },
  {
    tool: 'cambiar_viajes',
    titulo: 'Cambiar viajes',
    resumen: 'editar o renombrar un viaje, eliminarlo, o asignar y quitar gastos de un viaje',
    acciones: viajesAcciones,
  },
  {
    tool: 'cambiar_ingresos',
    titulo: 'Cambiar ingresos',
    resumen: 'editar o eliminar un ingreso, y crear o editar fuentes de ingreso',
    acciones: ingresosAcciones,
  },
  {
    tool: 'cambiar_clases',
    titulo: 'Cambiar clases particulares',
    resumen: 'editar alumnos, gestionar familias, eliminar una clase o deshacer un pago de clases',
    acciones: clasesAcciones,
  },
  {
    tool: 'cambiar_presupuesto',
    titulo: 'Cambiar el presupuesto',
    resumen: 'editar los montos previstos de un ciclo o copiar el del ciclo anterior',
    acciones: presupuestoAcciones,
  },
  {
    tool: 'cambiar_configuracion',
    titulo: 'Cambiar la configuración',
    resumen: 'catálogos (grupos, subcategorías, tipos, bancos, contextos), reglas de mapeo y memoria de comercios',
    acciones: configuracionAcciones,
  },
  {
    tool: 'cambiar_fondos',
    titulo: 'Cambiar fondos y reservas',
    resumen: 'reservas de ahorro externas, aportes a fondos de ahorro y movimientos del Fondo Gastos Previstos (FGP)',
    acciones: fondosAcciones,
  },
  {
    tool: 'cambiar_tarjeta',
    titulo: 'Cambiar tarjetas',
    resumen: 'pagar movimientos de Edwards/BICE, abonos, fondo TC y días de cierre y pago',
    acciones: tarjetaAcciones,
  },
]

// ─── Rutas permitidas ────────────────────────────────────────────────────────

const SEG = '[^/?#]+'
const re = (patron) => new RegExp(`^${patron}$`)

// Lista blanca de lo que una acción de escritura del MCP puede ejecutar (defensa extra: las
// peticiones las arma `preparar`, no el modelo). Deja afuera a propósito: auth, ingesta, el
// historial, aprobar/descartar ingresos, confirmar pagos de clases (siguen siendo actos humanos) y
// las altas ya confirmadas de ingresos o gastos (para eso están registrar_ingreso y crear_gasto, que
// nacen pendientes).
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
