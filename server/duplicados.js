// Detección de gastos duplicados en PostgreSQL
// Tres niveles de confianza: alta, media, baja

import { toMonto } from './db/numeric.js'
import sql from './db/client.js'
import { deserializarGasto } from './gastos/serializacion.js'

function normalizarMotivo(motivo) {
  if (!motivo) return ''
  return motivo
    .trim()
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // quita tildes
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Similitud de Jaccard sobre tokens (bigramas de palabras + palabras)
function similitudMotivo(a, b) {
  const tokensA = tokenizar(a)
  const tokensB = tokenizar(b)
  if (!tokensA.size || !tokensB.size) return 0
  const interseccion = [...tokensA].filter(t => tokensB.has(t)).length
  const union = new Set([...tokensA, ...tokensB]).size
  return interseccion / union
}

function tokenizar(texto) {
  const palabras = normalizarMotivo(texto).split(' ').filter(Boolean)
  const tokens = new Set(palabras)
  // agregar bigramas para motivos cortos
  for (let i = 0; i < palabras.length - 1; i++) {
    tokens.add(`${palabras[i]}_${palabras[i + 1]}`)
  }
  return tokens
}

function montoEfectivo(g) {
  // Primer monto positivo: un gasto USD tiene monto/monto_real en 0 y el CLP en monto_clp_manual.
  const monto = [g.monto_real, g.monto, g.monto_clp_manual].find(v => toMonto(v) > 0)
  return Math.round(toMonto(monto ?? 0))
}

// Tolerancia de ±1% con un piso absoluto chico (conversión/redondeo entre bancos).
// El piso es en la unidad del monto: $10 en CLP, 5 centavos en USD.
function montosSimilares(a, b, piso = 10) {
  if (a <= 0 || b <= 0) return false
  const diff = Math.abs(a - b)
  return diff <= Math.max(piso, Math.max(a, b) * 0.01)
}

// Compara el monto de dos gastos: en CLP si ambos lo tienen; si ninguno tiene CLP,
// en USD. Gastos sin monto (o uno solo en USD) no se consideran similares.
function montosGastosSimilares(a, b) {
  const clpA = montoEfectivo(a)
  const clpB = montoEfectivo(b)
  if (clpA > 0 && clpB > 0) return montosSimilares(clpA, clpB)
  if (clpA === 0 && clpB === 0) return montosSimilares(toMonto(a.usd) || 0, toMonto(b.usd) || 0, 0.05)
  return false
}

function montosGastosIguales(a, b) {
  const clpA = montoEfectivo(a)
  const clpB = montoEfectivo(b)
  const usdA = toMonto(a.usd) || 0
  const usdB = toMonto(b.usd) || 0
  if (clpA === 0 && usdA === 0) return false
  return clpA === clpB && usdA === usdB
}

function mismoBanco(a, b) {
  return Boolean(a.banco) && Boolean(b.banco) && a.banco === b.banco
}

function comparteTokenMotivo(motivoA, motivoB) {
  const palabrasB = new Set(normalizarMotivo(motivoB).split(' ').filter(Boolean))
  return normalizarMotivo(motivoA).split(' ').filter(Boolean).some(p => palabrasB.has(p))
}

function diffDias(fechaA, fechaB) {
  return Math.abs(new Date(fechaA) - new Date(fechaB)) / 86400000
}

function clavePar(idA, idB) {
  // par ordenado lexicográficamente para lookup simétrico
  return [idA, idB].sort().join('|')
}

function fechaISO(fecha) {
  if (!fecha) return ''
  if (typeof fecha === 'string') return fecha.slice(0, 10)
  if (fecha instanceof Date && !Number.isNaN(fecha.getTime())) {
    return fecha.toISOString().slice(0, 10)
  }
  return String(fecha).slice(0, 10)
}

function desplazarFecha(fecha, dias) {
  const d = new Date(`${fechaISO(fecha)}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + dias)
  return d.toISOString().slice(0, 10)
}

function esAlta(a, b) {
  return fechaISO(a.fecha) === fechaISO(b.fecha) &&
    Boolean(normalizarMotivo(a.motivo)) &&
    normalizarMotivo(a.motivo) === normalizarMotivo(b.motivo) &&
    montosGastosIguales(a, b)
}

// Media: mismo monto en ±2 días con motivos distintos. Si además comparten banco,
// exige una palabra en común: mismo banco + sin palabras compartidas = otra compra.
function esMedia(a, b) {
  if (!montosGastosSimilares(a, b)) return false
  if (diffDias(fechaISO(a.fecha), fechaISO(b.fecha)) > 2) return false
  if (normalizarMotivo(a.motivo) === normalizarMotivo(b.motivo)) return false
  return !mismoBanco(a, b) || comparteTokenMotivo(a.motivo, b.motivo)
}

// Baja: motivo casi igual en ±3 días Y monto similar (sin monto, "Uber" y "Uber" de
// importes distintos son viajes distintos).
function esBaja(a, b) {
  return diffDias(fechaISO(a.fecha), fechaISO(b.fecha)) <= 3 &&
    montosGastosSimilares(a, b) &&
    similitudMotivo(a.motivo, b.motivo) >= 0.80
}

function clasificarSimilitud(candidato, existente) {
  // Alta relajada vs el detector de ciclo: misma fecha + motivo + monto,
  // aunque el banco difiera (chat BICE vs mail Edwards de la misma compra).
  if (fechaISO(candidato.fecha) === fechaISO(existente.fecha) &&
    montosGastosSimilares(candidato, existente) &&
    normalizarMotivo(candidato.motivo) &&
    normalizarMotivo(candidato.motivo) === normalizarMotivo(existente.motivo)) {
    return { confianza: 'alta', razon: 'fecha_motivo_monto' }
  }
  if (esMedia(candidato, existente)) return { confianza: 'media', razon: 'monto_similar_fecha_cercana' }
  if (esBaja(candidato, existente)) return { confianza: 'baja', razon: 'motivo_similar' }
  return null
}

// Candidatos a duplicado de un gasto que todavía no está en DB (agente /
// crear_gasto). Ventana ±3 días, ignora descartados. No usa exclusiones:
// el par aún no existe.
export async function buscarSimilares(candidato) {
  const fecha = fechaISO(candidato?.fecha)
  if (!fecha) return []

  const desde = desplazarFecha(fecha, -3)
  const hasta = desplazarFecha(fecha, 3)
  const rows = await sql`
    SELECT * FROM gastos
    WHERE fecha >= ${desde}
      AND fecha <= ${hasta}
      AND (estado IS NULL OR estado <> 'descartado')
    ORDER BY fecha
  `

  const candidatoNormalizado = {
    ...candidato,
    fecha,
    monto: candidato.monto ?? 0,
    monto_real: candidato.monto_real ?? candidato.monto ?? 0,
    usd: candidato.usd ?? 0,
    motivo: candidato.motivo || '',
  }

  const vistos = new Set()
  const matches = []
  for (const g of rows.map(deserializarGasto)) {
    if (candidato.id && g.id === candidato.id) continue
    const clase = clasificarSimilitud(candidatoNormalizado, g)
    if (!clase || vistos.has(g.id)) continue
    vistos.add(g.id)
    matches.push({
      gastoId: g.id,
      fecha: fechaISO(g.fecha),
      motivo: g.motivo,
      monto: g.monto,
      usd: g.usd,
      banco: g.banco,
      estado: g.estado,
      origen: g.origen,
      confianza: clase.confianza,
      razon: clase.razon,
    })
  }

  const orden = { alta: 0, media: 1, baja: 2 }
  matches.sort((a, b) => orden[a.confianza] - orden[b.confianza])
  return matches
}

export async function detectarDuplicadosCiclo(sql, ciclo, deserializarGasto) {
  const exclusionesRows = await sql`SELECT gasto_id_a, gasto_id_b FROM duplicado_exclusion`
  const paresExcluidos = new Set(exclusionesRows.map(r => clavePar(r.gasto_id_a, r.gasto_id_b)))

  const rawGastos = await sql`SELECT * FROM gastos WHERE ciclo_financiero = ${ciclo} ORDER BY fecha`
  const gastos = rawGastos.map(deserializarGasto)

  const usados = new Set()
  const grupos = []

  // ─── ALTA: mismo sync_key entre filas distintas (manual ↔ Notion)
  const porSyncKey = {}
  for (const g of gastos) {
    if (!g.sync_key) continue
    if (!porSyncKey[g.sync_key]) porSyncKey[g.sync_key] = []
    porSyncKey[g.sync_key].push(g)
  }
  for (const fila of Object.values(porSyncKey)) {
    if (fila.length < 2) continue
    const ids = fila.map(g => g.id)
    if (ids.some(id => usados.has(id))) continue
    ids.forEach(id => usados.add(id))
    grupos.push({
      id: `grp_alta_sk_${grupos.length}`,
      confianza: 'alta',
      razon: 'sync_key_duplicado',
      gastos: fila,
    })
  }

  // Agrupa los gastos disponibles: cada gasto nuevo debe ser compatible con TODOS
  // los miembros del grupo (no solo con el primero) y no estar excluido por el usuario.
  const agrupar = (esPar) => {
    const disponibles = gastos.filter(g => !usados.has(g.id))
    const encontrados = []
    for (let i = 0; i < disponibles.length; i++) {
      const a = disponibles[i]
      if (usados.has(a.id)) continue
      const grupo = [a]
      for (let j = i + 1; j < disponibles.length; j++) {
        const b = disponibles[j]
        if (usados.has(b.id)) continue
        const compatible = grupo.every(m => !paresExcluidos.has(clavePar(m.id, b.id)) && esPar(m, b))
        if (compatible) grupo.push(b)
      }
      if (grupo.length >= 2) {
        grupo.forEach(g => usados.add(g.id))
        encontrados.push(grupo)
      }
    }
    return encontrados
  }

  const niveles = [
    ['alta', 'fecha_motivo_monto_banco', 'grp_alta_ex', (a, b) => esAlta(a, b) && (a.banco ?? '') === (b.banco ?? '')],
    ['media', 'monto_similar_fecha_cercana', 'grp_media', esMedia],
    ['baja', 'motivo_similar', 'grp_baja', esBaja],
  ]
  for (const [confianza, razon, prefijo, esPar] of niveles) {
    for (const grupo of agrupar(esPar)) {
      grupos.push({ id: `${prefijo}_${grupos.length}`, confianza, razon, gastos: grupo })
    }
  }

  const gastosAfectados = grupos.reduce((n, grp) => n + grp.gastos.length, 0)

  return {
    grupos,
    resumen: {
      alta: grupos.filter(g => g.confianza === 'alta').length,
      media: grupos.filter(g => g.confianza === 'media').length,
      baja: grupos.filter(g => g.confianza === 'baja').length,
      gastos_afectados: gastosAfectados,
    },
  }
}

export { clavePar }
