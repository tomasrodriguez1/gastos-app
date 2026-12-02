// Agente conversacional (F3) — captura de gastos que no llegan por mail
// (BICE, efectivo, transferencias) a partir de una frase libre. Endpoint
// separado de /api/ingesta a propósito: esto es una sesión de browser
// autenticada en tiempo real, no un webhook de n8n con token propio.
//
// Reutiliza el mismo camino de inserción que server/ingesta.js (cargarCatalogos,
// buscarComercio, crearGastoPendiente), con origen='chat'. Lo que crea la IA nace
// 'confirmado' (no pasa por /bandeja) y queda en /historial, donde la persona lo
// corrige o lo deshace si estaba mal (DEC-031).
//
// Proveedor: OpenAI vía Vercel AI SDK, deliberadamente separado de Groq
// (server/ingesta/groq.js) — acá se necesita tool calling + streaming de
// pasos, que el flujo de clasificación batch de mails no requiere.

import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { randomUUID } from 'node:crypto'
import { streamText, tool, stepCountIs, convertToModelMessages, generateId } from 'ai'
import { openai } from '@ai-sdk/openai'
import { z } from 'zod'
import { cargarCatalogos } from './catalogos.js'
import { aprenderComercio, buscarComercio } from './comercios.js'
import { crearGastoPendiente } from './gastos/crear.js'
import { conHistorial } from './historial.js'
import { actualizarGasto, obtenerGastoPorId } from './gastos/actualizar.js'
import { listarPendientes, resumirBandeja } from './gastos/pendientes.js'
import { buscarSimilares } from './duplicados.js'
import { resumenCiclo, buscarGastosCiclo } from './consultas/ciclo.js'
import {
  crearConversacion,
  guardarMensaje,
  asegurarTitulo,
  listarConversaciones,
  obtenerConversacion,
} from './agente/historial.js'
import { transcribir } from './agente/transcripcion.js'
import {
  listarViajes,
  buscarViajePorTexto,
  asignarGastosAViaje,
  desasignarGastos,
  obtenerResumenViaje,
  crearViaje,
  editarViaje,
  avisoSolapamiento,
} from './viajes.js'
import {
  cargarReservasActivas,
  registrarSaldo,
  listarReservas,
  crearReserva,
  editarReserva,
  listarSaldosReserva,
  obtenerReserva,
  validarVinculadoContraCatalogo,
} from './reservas.js'
import { buscarIngresosSimilares, crearIngreso, listarFuentes, listarIngresos } from './ingresos.js'
import { obtenerCicloActual } from '../src/utils/ciclos.js'

const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-5.6-luna'

function promptSistema(catalogos, hoy, reservas, cicloActual) {
  const grupos = (catalogos.grupos || []).map(g => ({
    grupo: g.nombre,
    subcategorias: (g.subcategorias || []).map(s => s.nombre),
  }))
  return [
    'Sos un agente que ayuda a registrar gastos personales en español (Chile) a partir de una frase libre o de fotos de boletas/vouchers/comprobantes, a revisar la bandeja de pendientes, a responder cómo va el ciclo financiero y a gestionar reservas de ahorro (bolsillos de Mercado Pago): crearlas, editarlas, archivarlas y registrar saldos.',
    'Cuando respondas con texto, usá Markdown para que se lea ordenado: títulos si hace falta, **negrita** en lo importante, listas al enumerar y tablas al comparar varios ítems. No uses HTML. El signo $ es plata chilena, no una fórmula.',
    `Hoy es ${hoy}. El ciclo financiero actual es ${cicloActual} (corte día 29 del mes anterior al 28 del mes nominal). Si el usuario dice "este mes" o "cómo voy", usá ese ciclo, no el mes calendario, salvo que pida un YYYY-MM concreto.`,
    'Si el usuario dice "ayer", "el viernes pasado", etc., calculá la fecha real y respondé siempre en formato YYYY-MM-DD.',
    'Modismos chilenos de plata: "1 luca" = 1.000 pesos, "2 palos" = 2.000.000 de pesos.',
    '',
    'Sobre imágenes: si el usuario adjunta una o más fotos, cada una es habitualmente una boleta o',
    'comprobante de un gasto distinto — extraé fecha/monto/comercio de cada imagen igual que si te lo',
    'hubiera escrito, uno por cada gasto distinto que identifiques (sumalos todos al resumen del paso 5,',
    'no llames a crear_gasto todavía). Solo tratá varias fotos como un único gasto si el texto del',
    'usuario lo indica explícitamente (p.ej. "estas dos fotos son de la misma compra"). Si una imagen',
    'está borrosa o le falta un dato clave, preguntá puntualmente por ese dato en vez de adivinar el',
    'monto — ahí sí no asumas.',
    '',
    'Flujo a seguir para crear un gasto:',
    '1. Extraé de lo que el usuario ya escribió o de las imágenes adjuntas todo lo que puedas: fecha, monto (o USD), comercio/motivo, banco.',
    '2. Llamá a la tool buscar_comercio con el comercio para ver si ya lo conocés de confirmaciones anteriores del usuario.',
    '3. Si buscar_comercio no encontró nada, elegí vos mismo tipos y contexto — SOLO valores que existan en estas listas, nunca inventes uno nuevo:',
    `   Tipos válidos: ${JSON.stringify(catalogos.tipos)}`,
    `   Contextos válidos: ${JSON.stringify(catalogos.contextos)}`,
    `   Bancos habituales (orientativo, no es una lista cerrada): ${JSON.stringify(catalogos.bancos)}`,
    '4. Si falta un dato puntual que no podés inferir razonablemente, preguntalo — nunca pidas un formulario completo de una vez.',
    '5. Antes de crear nada, mostrale al usuario un resumen breve de cada gasto que vas a crear (fecha,',
    '   monto, comercio, banco, tipo/contexto) y preguntale si está bien así. NO llames a crear_gasto en',
    '   este mismo turno — esperá su respuesta en el siguiente mensaje. Si son varios gastos (p.ej. varias',
    '   fotos), resumilos todos juntos en una sola pregunta.',
    '6. Recién cuando el usuario confirme explícitamente ("sí", "dale", "correcto", "así está bien" o',
    '   similar), llamá a crear_gasto una vez por cada gasto confirmado. Si en cambio te corrige algo,',
    '   actualizá el resumen con la corrección y volvé a preguntar antes de crear — no asumas que ya',
    '   quedó confirmado solo porque te dio un dato más.',
    '7. Si crear_gasto responde bloqueado=true, hay un posible duplicado (p.ej. el mismo cargo ya llegó',
    '   por mail). Mostrá los candidatos (fecha, comercio, monto, banco, origen) y esperá. Solo si el',
    '   usuario insiste ("igual crealo", "no es el mismo") volvé a llamar con ignorar_duplicado=true.',
    '   Nunca pongas ignorar_duplicado=true en la primera llamada.',
    '',
    'El gasto queda CONFIRMADO al crearse (no pasa por la bandeja) y queda en el historial de la app',
    '(/historial), donde el usuario lo puede corregir o deshacer. Decile que quedó registrado.',
    'Si el medio de pago es efectivo, transferencia o débito, el gasto queda marcado como pagado',
    '(la plata ya salió). Las tarjetas siguen pendientes hasta que se pague el resumen.',
    '',
    'Si algo queda ambiguo y el usuario no te lo aclara cuando le preguntás, usá tu mejor criterio,',
    'avisá qué asumiste en el resumen, y esperá igual su confirmación antes de crear: el gasto queda',
    'registrado al tiro (si después hay que corregirlo, se edita o se deshace en /historial).',
    '',
    'Triage de la bandeja (lote, sin confirmar): si pregunta qué hay pendiente, de un banco, o quiere',
    'revisar varios ("¿qué hay pendiente de Edwards?", "los de error de parseo"):',
    '1. Llamá primero a resumir_bandeja (con banco si lo mencionó) y contá el lote (cantidad, bancos, montos).',
    '2. Después buscar_gastos_pendientes para listar breve: fecha, comercio, monto, banco, gastoId corto.',
    '3. Esperá instrucción por ítem ("el de Unimarc cámbiale el tipo a supermercado"). No edites el lote entero de una.',
    '4. Si hay más de un candidato, preguntá cuál es antes de tocar nada.',
    '5. Editar de a uno con editar_gasto. Si hay más que el límite, ofrecé continuar con offset.',
    '6. Desde acá no se confirman los pendientes de la bandeja (eso es en /bandeja): podés corregirlos.',
    '',
    'Corregir un gasto: si el usuario te pide arreglar algo de un gasto anterior (propio, cargado a',
    'mano o llegado por mail — "el almuerzo de ayer en realidad fue 8 lucas", "cambiale el banco al de',
    'Falabella"), primero encontrá el gastoId: buscar_gastos (texto y/o ciclo) para los ya registrados,',
    'o buscar_gastos_pendientes para los de la bandeja. Si hay más de un candidato razonable,',
    'preguntá cuál es antes de tocar nada. Después llamá a editar_gasto con ese gastoId, listá en',
    '"campos" EXACTAMENTE los que cambian (nada más) y completá solo esos — no llenes el resto del',
    'formulario con ceros o vacíos, cualquier valor fuera de "campos" se ignora igual, pero mandarlos',
    'confunde. editar_gasto no cambia el estado: un pendiente sigue pendiente y un confirmado sigue',
    'confirmado. El cambio queda en /historial.',
    '',
    'Viajes: un gasto puede pertenecer a un viaje (listar_viajes). Si el usuario dice que un gasto es',
    'de un viaje ("esto fue en Perú"), pasá viaje en crear_gasto o editar_gasto con "viaje" en campos.',
    'Si hay un viaje en curso, crear_gasto lo asigna solo. El viaje define la categoría sugerida: con la',
    'polola va a ALE, si no a VIAJES. "¿Cómo voy en Perú?" → resumen_viaje; comparar viajes →',
    'listar_viajes. Si dice que parte o va a viajar, ofrecé crear_viaje (en_curso si ya empezó,',
    'planificado si es a futuro): mostrá nombre y fechas y esperá su confirmación antes de crearlo,',
    'igual que con un gasto. Si el viaje ya existe, cambiar_estado_viaje (en_curso al partir, cerrado',
    'al volver). Si la tool trae un aviso de viajes cruzados, decíselo. No borres viajes ni cambies su',
    'presupuesto o fechas: eso se hace en /viajes.',
    '',
    'Preguntas de estado del ciclo (solo lectura, no escribas presupuesto): "¿cómo voy?", "¿cuánto me',
    'queda en comida?", "¿qué categoría está en rojo?", "¿cuánto gasté en Uber?". Usá resumen_ciclo',
    'para el panorama (semaforos, restante, en_rojo) y buscar_gastos para un comercio o para filtrar',
    'por grupo. Mapeá nombres coloquiales a estos grupos/subcategorías — nunca inventes un grupo:',
    `   ${JSON.stringify(grupos)}`,
    'Si pide un ciclo pasado, pasá ciclo=YYYY-MM. No inventes números: si la tool no trae dato, decilo.',
    '',
    'Reservas de ahorro (bolsillos externos, ej. Mercado Pago — mantención auto, patente, vacaciones,',
    'plata para terceros). NO son los fondos de ahorro del dashboard ni el fondo de tarjetas de /tarjeta:',
    'nunca crees un presupuesto_fondo desde acá. Si dudás de la lista (porque acabás de crear/editar',
    'en este chat), llamá a listar_reservas. Reservas activas al empezar este turno:',
    `   ${JSON.stringify(reservas.map(r => ({ id: r.id, nombre: r.nombre, emoji: r.emoji, vinculado: r.vinculado })))}`,
    '',
    'Consultar: "qué reservas tengo", "cuánto hay en vacaciones" → listar_reservas; si pide historial',
    'o el último saldo, listar_saldos_reserva con el id.',
    '',
    'Crear un bolsillo: si el usuario pide crear uno, O si en una foto aparece un bolsillo que no está',
    'en la lista, proponé crear_reserva. Mapeá el nombre a un grupo/subcategoría de este catálogo —',
    'nunca inventes un grupo:',
    `   ${JSON.stringify(grupos)}`,
    'tasa_anual default 0.03 (rendimiento MP); 0 si el usuario dice que no rinde. Mostrá un resumen',
    '(nombre, categoría, tasa) y ESPERÁ confirmación explícita en el turno siguiente — igual que con',
    'crear_gasto — antes de llamar a crear_reserva. Si crear_reserva responde sugerencia=reactivar,',
    'ofrecé reactivar con editar_reserva (activa=true). Si hay solape de categoría, avisá y solo',
    'reintentá con permitir_solape=true si el usuario insiste. No borres reservas: archivá con',
    'activa=false. No hay forma de cambiar la categoría vinculada después de crear.',
    '',
    'Editar: nombre, emoji, tasa o archivar/reactivar. Usá "campos" como en editar_gasto: listá',
    'EXACTAMENTE los que cambian. Mostrá el cambio y esperá confirmación antes de llamar a editar_reserva.',
    '',
    'Saldos (foto de bolsillos MP, no una boleta de compra, o un número que dicta el usuario): extraé',
    'cada nombre y monto, mapealo a una reserva existente. Si no existe, proponé crearla primero',
    '(con confirmación) y recién después registrar el saldo. Mostrale un resumen (reserva → monto) y',
    'esperá confirmación explícita en el turno siguiente antes de llamar a registrar_saldos_reserva.',
    'Si acabás de crear una reserva en este mismo turno, usá el id que devolvió crear_reserva — no te',
    'quedes solo con la lista del prompt. Si el usuario corrige un monto, actualizá el resumen y volvé',
    'a preguntar. registrar_saldos_reserva es idempotente por fecha: un segundo llamado el mismo día',
    'corrige el anterior, sin tool de corrección aparte.',
    '',
    'Ingresos reales (sueldo, transferencias recibidas, etc.) — distinto de "ingresos previstos" del',
    'presupuesto, que es solo un número planificado por ciclo y no se toca desde acá. Si el usuario',
    'dice que le llegó o depositó plata ("me pagaron el sueldo", "deposité 50 lucas"), es un ingreso',
    'real: extraé fuente, monto y fecha (hoy si no dice otra cosa). La fuente tiene que ser una del',
    'catálogo: Sueldo Zalantos, Proyectos propios, Mesada, Otros o Uso de fondos (cuando saca plata de',
    'un fondo; ahí pasá el nombre del fondo en "fondo"); listar_ingresos devuelve la lista vigente. El',
    'ingreso de las clases particulares NO se registra acá: es un pago de clases que se carga en /clases.',
    'Mostrá un resumen (fuente, monto, fecha) y ESPERÁ confirmación explícita en el turno siguiente —',
    'igual que con crear_gasto — antes de llamar a registrar_ingreso. Un ingreso registrado por vos',
    'queda CONFIRMADO y ya cuenta como ingreso real; si estaba mal, se deshace en /historial. Si ya',
    'hay uno parecido (misma fuente, monto y fecha cercanos)',
    'la tool no lo crea y devuelve los candidatos: mostráselos y reintentá con ignorar_duplicado=true',
    'solo si el usuario confirma que es otro ingreso.',
  ].join('\n')
}

const buscarComercioTool = tool({
  description:
    'Busca si un comercio ya fue clasificado antes a partir de confirmaciones previas del usuario (memoria de comercios). ' +
    'Devuelve los tipos/contexto que se usaron la última vez, o encontrado:false si es la primera vez que aparece.',
  inputSchema: z.object({
    comercio: z.string().describe('El nombre del comercio o motivo del gasto, tal como lo dijo el usuario'),
  }),
  execute: async ({ comercio }) => {
    const memoria = await buscarComercio(comercio)
    if (!memoria) return { encontrado: false }
    return {
      encontrado: true,
      tipos: memoria.tipos,
      contexto: memoria.contexto,
      banco_habitual: memoria.banco_habitual,
      veces_confirmado: memoria.veces_confirmado,
    }
  },
})

// `origen` va en un tercer argumento y no en el input del modelo, para que el
// LLM del chat no pueda elegirlo. El servidor MCP (server/mcp/) pasa 'mcp'.
export async function ejecutarCrearGasto(catalogos, {
  fecha,
  motivo,
  monto = 0,
  usd = 0,
  banco = '',
  tipos = [],
  contexto = '',
  ignorar_duplicado = false,
  viaje_id = undefined,
}, { origen = 'chat' } = {}) {
  let tiposValidados = (tipos || []).filter(t => catalogos.tipos.includes(t))
  let contextoValidado = catalogos.contextos.includes(contexto) ? contexto : ''
  let presupuestoManual = null

  if (tiposValidados.length === 0 && !contextoValidado) {
    const memoria = await buscarComercio(motivo)
    if (memoria) {
      tiposValidados = memoria.tipos
      contextoValidado = memoria.contexto
      presupuestoManual = memoria.presupuesto_manual
    }
  }

  if (!ignorar_duplicado) {
    const candidatos = await buscarSimilares({
      fecha,
      motivo,
      monto: monto || 0,
      usd: usd || 0,
      banco: banco || '',
    })
    if (candidatos.length) {
      return {
        bloqueado: true,
        candidatos,
        resumen: `No creé el gasto: encontré ${candidatos.length} posible${candidatos.length === 1 ? '' : 's'} duplicado${candidatos.length === 1 ? '' : 's'}. Mostráselos al usuario y esperá. Si insiste, volvé a llamar con ignorar_duplicado=true.`,
      }
    }
  }

  // Nace confirmado (DEC-031): la revisión es después, en /historial.
  const { gastoId, viajeId, gasto } = await crearGastoPendiente({
    estado: 'confirmado',
    fecha,
    motivo,
    monto: monto || 0,
    usd: usd || 0,
    banco: banco || '',
    tipos: tiposValidados,
    contexto: contextoValidado,
    presupuesto_manual: presupuestoManual,
    origen,
    viaje_id,
  })

  // Igual que una confirmación en /bandeja: la memoria de comercios aprende (best-effort).
  try {
    await aprenderComercio(gasto)
  } catch (error) {
    console.error('[comercios] no se pudo aprender:', error.message)
  }

  const montoTexto = usd ? `US$${usd}` : `$${monto || 0}`
  return {
    gastoId,
    estado: 'confirmado',
    viajeId,
    resumen: `Gasto registrado: ${motivo} — ${montoTexto} (${fecha})${viajeId ? ', asignado al viaje' : ''}. Quedó confirmado; si hay que corregirlo o borrarlo, está en /historial.`,
  }
}

function crearGastoToolFactory(catalogos) {
  return tool({
    description:
      'Registra el gasto ya confirmado (no pasa por la bandeja); queda en /historial, donde se corrige o se deshace. ' +
      'Si encuentra un posible duplicado, NO inserta y devuelve bloqueado=true; solo reintentar con ignorar_duplicado=true si el usuario insiste.',
    inputSchema: z.object({
      fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fecha del gasto en formato YYYY-MM-DD'),
      motivo: z.string().describe('Comercio o descripción corta del gasto'),
      monto: z.number().default(0).describe('Monto en pesos chilenos, entero. 0 si el gasto fue en dólares'),
      usd: z.number().default(0).describe('Monto en dólares, con decimales. 0 si el gasto fue en pesos chilenos'),
      banco: z.string().default('').describe('Banco o medio de pago usado'),
      tipos: z.array(z.string()).default([]).describe('Tipos del gasto — solo valores que existan en el catálogo'),
      contexto: z.string().default('').describe('Contexto del gasto — solo un valor que exista en el catálogo'),
      ignorar_duplicado: z.boolean().default(false).describe('true solo si el usuario insistió en crear aunque haya un posible duplicado'),
      viaje: z.string().default('').describe('Opcional: nombre del viaje (de listar_viajes) si el usuario dice que el gasto es de un viaje. Vacío = se autodetecta el viaje en curso'),
    }),
    // Filtro duro server-side, igual criterio que clasificarGasto() en
    // server/ingesta/groq.js: el modelo no es el guardián del catálogo, el
    // prompt le pide que no invente valores pero acá se filtra igual.
    execute: async ({ viaje, ...input }) => {
      if (!viaje) return ejecutarCrearGasto(catalogos, input)
      const encontrado = buscarViajePorTexto(await listarViajes(), viaje)
      if (!encontrado) return { error: `No encontré un viaje "${viaje}". Llamá a listar_viajes y preguntá cuál es.` }
      return ejecutarCrearGasto(catalogos, { ...input, viaje_id: encontrado.id })
    },
  })
}

const buscarPendientesTool = tool({
  description:
    'Busca o lista gastos que ya están en la bandeja esperando revisión (estado pendiente o ' +
    'error_parseo), sin importar si llegaron por mail o por chat. Usarla para encontrar el ' +
    'gastoId correcto antes de llamar a editar_gasto, o para listar un lote después de resumir_bandeja.',
  inputSchema: z.object({
    busqueda: z.string().default('').describe('Texto para filtrar por comercio/motivo o banco. Vacío para ver los más recientes'),
    banco: z.string().default('').describe('Filtro por banco (coincide parcial, case-insensitive)'),
    estado: z.enum(['', 'pendiente', 'error_parseo']).default('').describe('Vacío = ambos estados de bandeja'),
    tipos: z.array(z.string()).default([]).describe('Si hay valores, el gasto debe incluir al menos uno'),
    limite: z.number().int().min(1).max(30).default(15),
    offset: z.number().int().min(0).default(0).describe('Para pedir los siguientes después del primer lote'),
  }),
  execute: async ({ busqueda, banco, estado, tipos, limite, offset }) => {
    const pendientes = await listarPendientes({ busqueda, banco, estado, tipos, limite, offset })
    return {
      total: pendientes.length,
      offset: offset || 0,
      gastos: pendientes.map(g => ({
        gastoId: g.id,
        fecha: g.fecha,
        motivo: g.motivo,
        monto: g.monto,
        usd: g.usd,
        banco: g.banco,
        tipos: g.tipos,
        contexto: g.contexto,
        estado: g.estado,
        origen: g.origen,
      })),
    }
  },
})

const resumirBandejaTool = tool({
  description:
    'Resumen agregado de la bandeja (conteos por banco/estado/origen y suma), sin listar cada gasto. ' +
    'Usarla primero cuando el usuario pregunta qué hay pendiente o pide un lote.',
  inputSchema: z.object({
    banco: z.string().default('').describe('Opcional: filtrar por banco (p.ej. Edwards)'),
  }),
  execute: async ({ banco }) => resumirBandeja({ banco }),
})

const resumenCicloTool = tool({
  description:
    'Resumen de solo lectura del ciclo financiero: gastado vs presupuesto, semáforos por grupo, ' +
    'categorías en rojo y pendientes sin clasificar. Default: ciclo actual (corte 29–28).',
  inputSchema: z.object({
    ciclo: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('YYYY-MM del ciclo. Omitir = ciclo actual'),
  }),
  execute: async ({ ciclo }) => resumenCiclo({ ciclo }),
})

const buscarGastosTool = tool({
  description:
    'Busca gastos de un ciclo (confirmados y pendientes) por comercio/motivo y/o grupo presupuestario. ' +
    'Para "cuánto gasté en Uber" o "cuánto va en comida". No escribe nada.',
  inputSchema: z.object({
    texto: z.string().default('').describe('Texto a buscar en el motivo/comercio'),
    ciclo: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('YYYY-MM del ciclo. Omitir = ciclo actual'),
    grupo: z.string().default('').describe('Nombre o fragmento del grupo presupuestario (p.ej. comida)'),
  }),
  execute: async ({ texto, ciclo, grupo }) => buscarGastosCiclo({ texto, ciclo, grupo }),
})

function editarGastoToolFactory(catalogos) {
  return tool({
    description:
      'Corrige campos de un gasto (encontrado con buscar_gastos o buscar_gastos_pendientes). No ' +
      'cambia su estado: un pendiente sigue pendiente y un confirmado sigue confirmado. Queda en /historial.',
    inputSchema: z.object({
      gastoId: z.string().describe('El id del gasto a editar, obtenido de buscar_gastos o buscar_gastos_pendientes'),
      campos: z.array(z.enum(['fecha', 'motivo', 'monto', 'usd', 'banco', 'tipos', 'contexto', 'viaje']))
        .describe('Lista de los campos que EFECTIVAMENTE cambian — solo estos se aplican. Cualquier otro valor presente en esta llamada que no esté listado acá se ignora, así que no completes campos que no cambian.'),
      fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Nueva fecha en formato YYYY-MM-DD — solo se usa si "fecha" está en campos'),
      motivo: z.string().optional().describe('Nuevo comercio o descripción — solo se usa si "motivo" está en campos'),
      monto: z.number().optional().describe('Nuevo monto en pesos chilenos — solo se usa si "monto" está en campos'),
      usd: z.number().optional().describe('Nuevo monto en dólares — solo se usa si "usd" está en campos'),
      banco: z.string().optional().describe('Nuevo banco o medio de pago — solo se usa si "banco" está en campos'),
      tipos: z.array(z.string()).optional().describe('Nuevos tipos — solo valores que existan en el catálogo, solo se usa si "tipos" está en campos'),
      contexto: z.string().optional().describe('Nuevo contexto — solo un valor que exista en el catálogo, solo se usa si "contexto" está en campos'),
      viaje: z.string().optional().describe('Nombre del viaje (de listar_viajes) al que pertenece el gasto, o "" para quitarlo de su viaje — solo se usa si "viaje" está en campos'),
    }),
    // No confiar en "vino un valor no-undefined" como señal de intención de
    // cambio: modelos vía tool calling suelen completar TODOS los campos
    // opcionales del schema (con '' / 0 / [] de relleno) en vez de omitir
    // los que no cambian, y aplicar eso a ciegas pisa datos reales con
    // vacíos (visto en vivo: dos llamadas paralelas dejaron motivo="" en
    // una y monto=0 en la otra). Por eso "campos" es la única fuente de
    // verdad de qué tocar — el resto del payload se ignora.
    execute: async ({ gastoId, campos, ...cambios }) => {
      const actual = await obtenerGastoPorId(gastoId)
      if (!actual) return { error: 'No encontré ningún gasto con ese id.' }
      if (actual.estado === 'descartado') {
        return { error: 'Ese gasto está descartado — no lo edito desde acá.' }
      }

      // El viaje no es un campo plano: asignar sugiere presupuesto_manual (ALE/VIAJES) y quitar
      // limpia esa sugerencia — mismo camino que /api/viajes (server/viajes.js).
      let viajeDestino
      if ((campos || []).includes('viaje') && cambios.viaje !== undefined) {
        if (cambios.viaje === '') viajeDestino = null
        else {
          viajeDestino = buscarViajePorTexto(await listarViajes(), cambios.viaje)
          if (!viajeDestino) return { error: `No encontré un viaje "${cambios.viaje}". Llamá a listar_viajes y preguntá cuál es.` }
        }
      }

      const changes = {}
      for (const campo of campos || []) {
        const valor = cambios[campo]
        if (valor === undefined || campo === 'viaje') continue
        if (campo === 'tipos') {
          const filtrados = valor.filter(t => catalogos.tipos.includes(t))
          if (filtrados.length) changes.tipos = filtrados
          continue
        }
        if (campo === 'contexto') {
          if (catalogos.contextos.includes(valor)) changes.contexto = valor
          continue
        }
        changes[campo] = valor
      }

      if (Object.keys(changes).length === 0 && viajeDestino === undefined) return { error: 'No me diste ningún cambio válido para aplicar.' }

      let motivo = actual.motivo
      if (Object.keys(changes).length) {
        const resultado = await actualizarGasto(gastoId, changes)
        if (resultado.error) return { error: 'No pude editar el gasto.' }
        motivo = resultado.gasto.motivo
      }
      if (viajeDestino) await asignarGastosAViaje(viajeDestino.id, [gastoId])
      else if (viajeDestino === null) await desasignarGastos([gastoId])

      return {
        ok: true,
        gastoId,
        resumen: `Gasto actualizado: ${motivo}${viajeDestino ? ` (viaje ${viajeDestino.nombre})` : ''}. El cambio quedó en /historial.`,
      }
    },
  })
}

const listarViajesTool = tool({
  description:
    'Lista los viajes (etiqueta que agrupa gastos de un viaje) con fechas, estado, presupuesto, total ' +
    'gastado, gasto antes y durante, gasto por día y % que salió de ALE (viajes con la Ale). Usala ' +
    'para comparar viajes y para saber qué nombre pasar en `viaje`.',
  inputSchema: z.object({}),
  execute: async () => ({
    viajes: (await listarViajes()).map(v => ({
      nombre: v.nombre,
      fecha_desde: v.fecha_desde,
      fecha_hasta: v.fecha_hasta,
      estado: v.estado,
      presupuesto: v.presupuesto,
      total_gastado: v.total_gastos,
      n_gastos: v.n_gastos,
      gasto_antes: v.gasto_antes,
      gasto_durante: v.gasto_durante,
      dias: v.dias,
      por_dia: v.por_dia,
      pct_ale: v.pct_ale,
      usd_sin_convertir: v.usd_sin_convertir,
    })),
  }),
})

async function viajePorNombre(texto) {
  const viajes = await listarViajes()
  return { viaje: buscarViajePorTexto(viajes, texto), viajes }
}

const resumenViajeTool = tool({
  description:
    'Detalle de UN viaje: total, cuánto queda del presupuesto, gasto antes de salir y durante, gasto ' +
    'por día, desglose por grupo (ALE = con la Ale, VIAJES = sin ella, u otros) con subcategorías, ' +
    'gastos pendientes de revisión y los 5 más grandes. Para "¿cómo voy en el viaje?".',
  inputSchema: z.object({
    viaje: z.string().describe('Nombre del viaje (de listar_viajes)'),
  }),
  execute: async ({ viaje }) => {
    const { viaje: encontrado } = await viajePorNombre(viaje)
    if (!encontrado) return { error: `No encontré un viaje "${viaje}". Llamá a listar_viajes y preguntá cuál es.` }
    return obtenerResumenViaje(encontrado.id)
  },
})

// Viajes (DEC-025): escriben directo como las reservas. La confirmación previa vive en el prompt.
const crearViajeTool = tool({
  description:
    'Crea un viaje. Con estado en_curso, los gastos nuevos dentro de sus fechas se etiquetan solos ' +
    '(los que llegan por mail siguen pasando por la bandeja). Solo después de que el usuario confirmó nombre y fechas. No ' +
    'lo crees si ya existe uno con ese nombre: usá cambiar_estado_viaje.',
  inputSchema: z.object({
    nombre: z.string().min(1).describe('Ej. "Perú 2026"'),
    fecha_desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Día de salida YYYY-MM-DD'),
    fecha_hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Día de vuelta YYYY-MM-DD'),
    estado: z.enum(['planificado', 'en_curso']).default('planificado'),
    presupuesto: z.number().int().min(0).optional().describe('Opcional, CLP entero'),
    emoji: z.string().optional().describe('Opcional, un emoji'),
  }),
  execute: async (input) => {
    const { viajes } = await viajePorNombre('')
    const repetido = viajes.find(v => v.nombre.toLowerCase() === input.nombre.trim().toLowerCase())
    if (repetido) return { error: `Ya existe el viaje "${repetido.nombre}" (${repetido.estado}). Usá cambiar_estado_viaje si hay que activarlo.` }
    const resultado = await crearViaje(input)
    if (resultado.error) return { error: resultado.error }
    return {
      ok: true,
      viaje: resultado.viaje,
      aviso: avisoSolapamiento(resultado.viaje, viajes),
      resumen: `Viaje creado: ${resultado.viaje.nombre} (${resultado.viaje.fecha_desde} → ${resultado.viaje.fecha_hasta}, ${resultado.viaje.estado}).`,
    }
  },
})

const cambiarEstadoViajeTool = tool({
  description:
    'Cambia solo el estado de un viaje: planificado → en_curso (los gastos nuevos dentro de sus ' +
    'fechas se etiquetan solos) → cerrado. No toca gastos, fechas ni presupuesto.',
  inputSchema: z.object({
    viaje: z.string().describe('Nombre del viaje (de listar_viajes)'),
    estado: z.enum(['planificado', 'en_curso', 'cerrado']),
  }),
  execute: async ({ viaje, estado }) => {
    const { viaje: encontrado, viajes } = await viajePorNombre(viaje)
    if (!encontrado) return { error: `No encontré un viaje "${viaje}". Llamá a listar_viajes y preguntá cuál es.` }
    if (encontrado.estado === estado) return { ok: true, cambio: false, resumen: `${encontrado.nombre} ya estaba ${estado}.` }
    const resultado = await editarViaje(encontrado.id, { estado })
    if (resultado.error) return { error: resultado.error }
    return {
      ok: true,
      cambio: true,
      aviso: avisoSolapamiento(resultado.viaje, viajes),
      resumen: `${encontrado.nombre}: ${encontrado.estado} → ${estado}.`,
    }
  },
})

// Reservas F6. crear/editar/registrar escriben directo (sin estado 'pendiente'
// en DB) — nunca escriben a `gastos` ni a `presupuesto_*`. La garantía de "el
// usuario vio el dato antes de que cuente" vive en el prompt: mostrar resumen y
// esperar confirmación explícita, igual que crear_gasto.
const listarReservasTool = tool({
  description:
    'Lista las reservas de ahorro (bolsillos externos, ej. Mercado Pago). Incluye archivadas ' +
    'salvo que se pida solo_activas. Para el historial de saldos de una reserva concreta usá ' +
    'listar_saldos_reserva.',
  inputSchema: z.object({
    solo_activas: z.boolean().default(false).describe('true para ocultar las archivadas'),
  }),
  execute: async ({ solo_activas }) => {
    const reservas = await listarReservas({ soloActivas: solo_activas })
    return { total: reservas.length, reservas }
  },
})

function crearReservaToolFactory(catalogos) {
  return tool({
    description:
      'Crea una reserva de ahorro (bolsillo de Mercado Pago). No es un fondo del dashboard. ' +
      'Grupo/subcategoría deben existir en el catálogo. Si hay solape de categoría, no crea ' +
      'salvo permitir_solape=true (solo si el usuario insistió).',
    inputSchema: z.object({
      nombre: z.string().describe('Nombre del bolsillo, tal como lo ve el usuario (ej. Vacaciones)'),
      emoji: z.string().default('💰').describe('Emoji corto para mostrar'),
      grupo: z.string().describe('Grupo presupuestario del catálogo al que se vincula'),
      subcategoria: z.string().default('').describe('Subcategoría del catálogo; vacío = todo el grupo cuenta'),
      tasa_anual: z.number().default(0.03).describe('Rendimiento estimado anual (0.03 = 3% típico de MP; 0 si no rinde)'),
      permitir_solape: z.boolean().default(false).describe('true solo si el usuario insistió aunque otra reserva ya use esa categoría'),
    }),
    execute: async ({ nombre, emoji, grupo, subcategoria, tasa_anual, permitir_solape }) => {
      const validado = validarVinculadoContraCatalogo(
        { grupo, subcategoria: subcategoria || undefined },
        catalogos,
      )
      if (validado.error) {
        const grupos = (catalogos.grupos || []).map(g => ({
          grupo: g.nombre,
          subcategorias: (g.subcategorias || []).map(s => s.nombre),
        }))
        return { error: validado.error, grupos_validos: grupos }
      }
      const resultado = await crearReserva({
        nombre,
        emoji,
        vinculado: validado.vinculado,
        tasa_anual,
        permitir_solape,
      })
      if (resultado.error) {
        return {
          error: resultado.error,
          reservaId: resultado.reservaId,
          sugerencia: resultado.sugerencia,
        }
      }
      return {
        ok: true,
        reserva: resultado.reserva,
        resumen: `Reserva creada: ${resultado.reserva.emoji} ${resultado.reserva.nombre} → ${resultado.reserva.vinculado.grupo}` +
          (resultado.reserva.vinculado.subcategoria ? ` / ${resultado.reserva.vinculado.subcategoria}` : ''),
      }
    },
  })
}

const editarReservaTool = tool({
  description:
    'Edita nombre, emoji, tasa_anual o archiva/reactiva una reserva existente (encontrada con ' +
    'listar_reservas). No cambia la categoría vinculada. No borra: para archivar usá activa=false.',
  inputSchema: z.object({
    reservaId: z.number().int().describe('Id de la reserva, obtenido de listar_reservas o crear_reserva'),
    campos: z.array(z.enum(['nombre', 'emoji', 'tasa_anual', 'activa']))
      .describe('Lista de los campos que EFECTIVAMENTE cambian — solo estos se aplican.'),
    nombre: z.string().optional().describe('Nuevo nombre — solo si "nombre" está en campos'),
    emoji: z.string().optional().describe('Nuevo emoji — solo si "emoji" está en campos'),
    tasa_anual: z.number().optional().describe('Nueva tasa anual — solo si "tasa_anual" está en campos'),
    activa: z.boolean().optional().describe('false archiva, true reactiva — solo si "activa" está en campos'),
  }),
  execute: async ({ reservaId, campos, ...cambios }) => {
    const actual = await obtenerReserva(reservaId)
    if (!actual) return { error: 'No encontré ninguna reserva con ese id.' }

    const payload = {}
    for (const campo of campos || []) {
      if (cambios[campo] !== undefined) payload[campo] = cambios[campo]
    }
    if (Object.keys(payload).length === 0) return { error: 'No me diste ningún cambio válido para aplicar.' }

    const resultado = await editarReserva(reservaId, payload)
    if (resultado.error) return { error: resultado.error }
    return {
      ok: true,
      reserva: resultado.reserva,
      resumen: `Reserva actualizada: ${resultado.reserva.emoji} ${resultado.reserva.nombre}` +
        (resultado.reserva.activa ? '' : ' (archivada)'),
    }
  },
})

const listarSaldosReservaTool = tool({
  description:
    'Historial de saldos leídos de una reserva (más reciente primero), con esperado vs diferencia. ' +
    'Para "cuánto hay en vacaciones" o si un saldo no calzó.',
  inputSchema: z.object({
    reservaId: z.number().int().describe('Id de la reserva, obtenido de listar_reservas'),
    limite: z.number().int().min(1).max(50).default(20),
  }),
  execute: async ({ reservaId, limite }) => {
    const resultado = await listarSaldosReserva(reservaId, { limite })
    if (resultado.error) return { error: resultado.error }
    return resultado
  },
})

function registrarSaldosReservaTool() {
  return tool({
    description:
      'Registra el/los saldo(s) leído(s) de una o más reservas (bolsillos de ahorro) para hoy o ' +
      'la fecha indicada, y calcula si calzan contra lo esperado según los gastos de su categoría ' +
      'vinculada. Idempotente por (reserva, fecha): un segundo llamado el mismo día corrige el anterior. ' +
      'Si la reserva se acaba de crear en este turno, usá el id que devolvió crear_reserva.',
    inputSchema: z.object({
      lecturas: z.array(z.object({
        reservaId: z.number().int().describe('Id de la reserva, tomado de listar_reservas o crear_reserva'),
        monto: z.number().describe('Saldo leído en la foto o dictado, en pesos chilenos'),
        fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fecha del saldo mostrado (normalmente hoy)'),
      })).min(1).describe('Una entrada por cada bolsillo/reserva reconocido'),
    }),
    execute: async ({ lecturas }) => {
      const resultados = []
      for (const { reservaId, monto, fecha } of lecturas) {
        const reserva = await obtenerReserva(reservaId)
        if (!reserva) {
          resultados.push({ reservaId, error: 'No reconocí esa reserva.' })
          continue
        }
        const r = await registrarSaldo({ reservaId, monto, fecha })
        if (r.error) {
          resultados.push({ reservaId, error: r.error })
          continue
        }
        resultados.push({
          reservaId,
          nombre: reserva.nombre,
          monto_leido: monto,
          monto_esperado: r.montoEsperado,
          diferencia: r.diferencia,
          no_calza: r.noCalza,
          resumen: r.montoEsperado == null
            ? `${reserva.emoji} ${reserva.nombre}: primera lectura, sin línea base.`
            : `${reserva.emoji} ${reserva.nombre}: leído $${monto} vs esperado $${Math.round(r.montoEsperado)}` +
              (r.noCalza ? ` — ⚠ no calza (dif. $${Math.round(r.diferencia)})` : ' — cuadra'),
        })
      }
      return { resultados }
    },
  })
}

// Ingresos reales (DEC-020, DEC-031): el chat pide confirmación en el prompt y lo que registra el
// agente nace 'confirmado'; si estaba mal se deshace en /historial.
const listarIngresosTool = tool({
  description:
    'Lista los ingresos reales de un ciclo financiero (default: el actual), con su estado ' +
    '(confirmado, o pendiente si quedó de antes esperando aprobación), y las fuentes válidas del catálogo. ' +
    'Útil para chequear si el usuario ya registró un ingreso antes de crear otro.',
  inputSchema: z.object({
    ciclo: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('YYYY-MM; por defecto el ciclo actual'),
  }),
  execute: async ({ ciclo }) => {
    const [ingresos, fuentes] = await Promise.all([
      listarIngresos({ ciclo: ciclo || obtenerCicloActual() }),
      listarFuentes({ incluirInactivas: false }),
    ])
    return { total: ingresos.length, ingresos, fuentes: fuentes.filter(f => !f.automatica).map(f => f.nombre) }
  },
})

const registrarIngresoTool = tool({
  description:
    'Registra un ingreso real (sueldo, mesada, proyecto, uso de fondos) con fecha, fuente y monto. ' +
    'Queda CONFIRMADO y cuenta como ingreso real; si estaba mal se deshace en /historial. ' +
    'La fuente tiene que ser del catálogo (listar_ingresos las devuelve); las clases particulares no ' +
    'se registran acá. Nunca toca "ingresos previstos" del presupuesto. Requiere confirmación ' +
    'explícita del usuario en el turno anterior. Si hay uno parecido devuelve los candidatos sin ' +
    'crear nada: reintentá con ignorar_duplicado=true solo si el usuario confirma que es otro.',
  inputSchema: z.object({
    fuente: z.string().describe('Fuente del catálogo, ej. "Sueldo Zalantos", "Proyectos propios", "Mesada", "Otros", "Uso de fondos"'),
    monto: z.number().int().positive().describe('Monto del ingreso en pesos chilenos (entero)'),
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fecha del ingreso (hoy si no se especifica otra)'),
    nota: z.string().optional().describe('Aclaración opcional'),
    fondo: z.string().optional().describe('Solo con la fuente "Uso de fondos": nombre del fondo o reserva de donde se sacó'),
    ignorar_duplicado: z.boolean().default(false).describe('true solo si el usuario confirmó que no es un duplicado'),
  }),
  execute: async ({ fuente, monto, fecha, nota, fondo, ignorar_duplicado }) => {
    if (!ignorar_duplicado) {
      const candidatos = await buscarIngresosSimilares({ fuente, monto, fecha })
      if (candidatos.length) {
        return { bloqueado: true, mensaje: 'Hay ingresos parecidos: no se creó nada.', candidatos }
      }
    }
    const resultado = await crearIngreso({ fecha, fuente, monto, nota, fondo, origen: 'chat' })
    if (resultado.error) return { error: resultado.error, ...(resultado.validas && { fuentes_validas: resultado.validas }) }
    return {
      ok: true,
      ingreso: resultado.ingreso,
      resumen: `Ingreso registrado: ${resultado.ingreso.fuente} — $${monto} (${fecha}). Quedó confirmado; si hay que corregirlo o borrarlo, está en /historial.`,
    }
  },
})

// Configuración del agente del chat web (/chat, streaming de sesión): modelo,
// prompt, tools y tope de pasos.
export function construirAgente({ catalogos, reservas }) {
  const hoy = new Date().toISOString().slice(0, 10)
  const cicloActual = obtenerCicloActual()
  const system = promptSistema(catalogos, hoy, reservas, cicloActual)
  return {
    model: openai(OPENAI_MODEL),
    system,
    tools: {
      buscar_comercio: buscarComercioTool,
      crear_gasto: crearGastoToolFactory(catalogos),
      buscar_gastos_pendientes: buscarPendientesTool,
      resumir_bandeja: resumirBandejaTool,
      editar_gasto: editarGastoToolFactory(catalogos),
      registrar_saldos_reserva: registrarSaldosReservaTool(),
      listar_reservas: listarReservasTool,
      crear_reserva: crearReservaToolFactory(catalogos),
      editar_reserva: editarReservaTool,
      listar_saldos_reserva: listarSaldosReservaTool,
      listar_ingresos: listarIngresosTool,
      registrar_ingreso: registrarIngresoTool,
      resumen_ciclo: resumenCicloTool,
      buscar_gastos: buscarGastosTool,
      listar_viajes: listarViajesTool,
      resumen_viaje: resumenViajeTool,
      crear_viaje: crearViajeTool,
      cambiar_estado_viaje: cambiarEstadoViajeTool,
    },
    stopWhen: stepCountIs(16),
  }
}

// Tools del agente que escriben en la DB (ver conHistorial en server/historial.js).
export const TOOLS_QUE_ESCRIBEN = [
  'crear_gasto', 'editar_gasto', 'registrar_saldos_reserva', 'crear_reserva', 'editar_reserva',
  'registrar_ingreso', 'crear_viaje', 'cambiar_estado_viaje',
]

export const agenteRouter = new Hono()

agenteRouter.post(
  '/chat',
  bodyLimit({ maxSize: 20 * 1024 * 1024, onError: (c) => c.json({ error: 'Mensaje demasiado grande (¿muchas fotos?)' }, 413) }),
  async (c) => {
  if (!process.env.OPENAI_API_KEY) {
    return c.json({ error: 'Agente no configurado: falta OPENAI_API_KEY' }, 503)
  }

  let body
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Body inválido' }, 400)
  }
  const { messages, conversacionId } = body || {}
  if (!Array.isArray(messages)) return c.json({ error: 'Falta "messages"' }, 400)
  if (!conversacionId) return c.json({ error: 'Falta "conversacionId"' }, 400)

  await crearConversacion(conversacionId)

  const ultimoMensaje = messages[messages.length - 1]
  if (ultimoMensaje?.role === 'user') {
    await guardarMensaje(conversacionId, ultimoMensaje)
    const texto = (ultimoMensaje.parts || [])
      .filter(p => p.type === 'text' && p.text)
      .map(p => p.text)
      .join(' ')
      .trim()
    await asegurarTitulo(conversacionId, texto)
  }

  const [catalogos, reservas] = await Promise.all([cargarCatalogos(), cargarReservasActivas()])

  // Cada tool que escribe queda en /historial como cambio de la IA; las de un mismo turno van juntas.
  const agente = construirAgente({ catalogos, reservas })
  const result = streamText({
    ...agente,
    tools: conHistorial(agente.tools, TOOLS_QUE_ESCRIBEN, { canal: 'agente', grupo: randomUUID() }),
    messages: await convertToModelMessages(messages),
  })

  return result.toUIMessageStreamResponse({
    originalMessages: messages,
    generateMessageId: generateId,
    onFinish: async ({ responseMessage }) => {
      await guardarMensaje(conversacionId, responseMessage)
    },
  })
  },
)

// Transcripción de notas de voz (F3) — el texto resultante se trata en el
// cliente exactamente como si el usuario lo hubiera escrito: llena el input
// del chat, no se envía solo. Límite de body explícito porque no hay ninguno
// configurado a nivel global y un audio en base64/multipart puede ser grande.
agenteRouter.post(
  '/transcribir',
  bodyLimit({ maxSize: 20 * 1024 * 1024, onError: (c) => c.json({ error: 'Audio demasiado grande' }, 413) }),
  async (c) => {
    if (!process.env.GROQ_API_KEY) {
      return c.json({ error: 'Transcripción no configurada: falta GROQ_API_KEY' }, 503)
    }

    let formData
    try {
      formData = await c.req.formData()
    } catch {
      return c.json({ error: 'Body inválido' }, 400)
    }
    const audio = formData.get('audio')
    if (!(audio instanceof Blob) || audio.size === 0) {
      return c.json({ error: 'Falta el audio' }, 400)
    }

    try {
      const { texto } = await transcribir(audio)
      return c.json({ texto })
    } catch {
      return c.json({ error: 'No se pudo transcribir el audio' }, 502)
    }
  },
)

agenteRouter.get('/conversaciones', async (c) => {
  const conversaciones = await listarConversaciones()
  return c.json(conversaciones)
})

agenteRouter.get('/conversaciones/:id', async (c) => {
  const conversacion = await obtenerConversacion(c.req.param('id'))
  if (!conversacion) return c.json({ error: 'Conversación no encontrada' }, 404)
  return c.json(conversacion)
})
