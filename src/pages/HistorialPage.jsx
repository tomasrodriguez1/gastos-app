import { useState } from 'react'
import { useHistorial } from '../hooks/useHistorial'
import { avisarCambioIngresos } from '../hooks/useIngresos'
import { BOTON_PRIMARIO, BOTON_SECUNDARIO, CARD } from '../components/Clases/estilos'

const FILTROS = [
  { valor: '', etiqueta: 'Todo' },
  { valor: 'ia', etiqueta: 'IA' },
  { valor: 'humano', etiqueta: 'Yo' },
]

const CANALES = { web: 'App', mcp: 'MCP', agente: 'Chat' }

const OPERACION = {
  INSERT: { etiqueta: 'creó', estilo: 'text-emerald-300' },
  UPDATE: { etiqueta: 'editó', estilo: 'text-sky-300' },
  DELETE: { etiqueta: 'eliminó', estilo: 'text-red-300' },
}

// Estas tablas viven también en memoria del front (presupuesto, catálogos, viajes): después de
// deshacer hay que recargar para verlo en las otras pantallas.
const PIDE_RECARGA = /^(presupuesto_|catalogo_|viaje|regla_mapeo|config)/

// Campos que no aportan al mirar una fila creada o eliminada.
const CAMPOS_RUIDO = new Set(['id', 'created_at', 'updated_at', 'sync_key', 'mes', 'ciclo_financiero'])

function formatearValor(v) {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'boolean') return v ? 'sí' : 'no'
  if (typeof v === 'number') return Math.abs(v) >= 1000 ? v.toLocaleString('es-CL') : String(v)
  if (Array.isArray(v)) return v.length ? v.map(formatearValor).join(', ') : '—'
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

function hora(iso) {
  return new Date(iso).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' })
}

function etiquetaDia(iso) {
  const d = new Date(iso)
  const hoy = new Date()
  const ayer = new Date()
  ayer.setDate(hoy.getDate() - 1)
  if (d.toDateString() === hoy.toDateString()) return 'Hoy'
  if (d.toDateString() === ayer.toDateString()) return 'Ayer'
  return d.toLocaleDateString('es-CL', { weekday: 'long', day: 'numeric', month: 'long' })
}

// Operaciones seguidas del mismo grupo (ej. una llamada del MCP que borró 5 gastos) van juntas.
function agrupar(cambios) {
  const bloques = []
  for (const c of cambios) {
    const ultimo = bloques[bloques.length - 1]
    if (ultimo && ultimo.grupo === c.grupo) ultimo.cambios.push(c)
    else bloques.push({ grupo: c.grupo, cambios: [c] })
  }
  return bloques
}

function Actor({ cambio }) {
  const ia = cambio.actor === 'ia'
  return (
    <span className={`text-[10px] rounded-full border px-1.5 py-0.5 shrink-0 ${ia ? 'border-violet-500/40 bg-violet-500/15 text-violet-300' : 'border-slate-600 bg-slate-700/40 text-slate-300'}`}>
      {ia ? `IA · ${CANALES[cambio.canal] || cambio.canal}` : 'Tú'}
    </span>
  )
}

function Detalle({ detalle }) {
  if (!detalle?.length) return null
  return (
    <div className="mt-2 space-y-2">
      {detalle.slice(0, 30).map((d, i) => {
        const op = OPERACION[d.operacion]
        const campos = d.operacion === 'UPDATE'
          ? d.campos
          : Object.entries(d.fila || {})
            .filter(([k, v]) => !CAMPOS_RUIDO.has(k) && v !== null && v !== '' && v !== 0 && v !== false && !(Array.isArray(v) && !v.length))
            .slice(0, 8)
            .map(([campo, valor]) => ({ campo, valor }))
        return (
          <div key={i} className="rounded-lg border border-slate-700/40 overflow-hidden">
            <p className="px-2 py-1 text-xs bg-slate-900/40 text-slate-400">
              <span className={op.estilo}>{op.etiqueta}</span> {d.entidad}{d.nombre && <span className="text-slate-300"> «{d.nombre}»</span>}
            </p>
            {campos.length > 0 && (
              <table className="w-full text-xs">
                <tbody className="divide-y divide-slate-700/30">
                  {campos.map(f => (
                    <tr key={f.campo}>
                      <td className="px-2 py-1 text-slate-500 whitespace-nowrap align-top w-1">{f.campo}</td>
                      {d.operacion === 'UPDATE' ? (
                        <>
                          <td className="px-2 py-1 text-slate-400 break-all">{formatearValor(f.antes)}</td>
                          <td className="px-1 py-1 text-slate-600 w-4">→</td>
                          <td className="px-2 py-1 text-slate-200 break-all">{formatearValor(f.despues)}</td>
                        </>
                      ) : (
                        <td colSpan={3} className={`px-2 py-1 break-all ${d.operacion === 'DELETE' ? 'text-red-300/80' : 'text-slate-300'}`}>{formatearValor(f.valor)}</td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )
      })}
      {detalle.length > 30 && <p className="text-xs text-slate-500">… y {detalle.length - 30} filas más</p>}
    </div>
  )
}

function Operacion({ cambio, seleccionado, alternar, abierto, alternarAbierto, ocupado, onDeshacer }) {
  const deshecho = Boolean(cambio.revertido_por)
  return (
    <div className={`py-3 flex gap-3 ${deshecho ? 'opacity-55' : ''}`}>
      <input
        type="checkbox"
        className="mt-1 shrink-0"
        disabled={deshecho}
        checked={seleccionado}
        onChange={() => alternar(cambio.id)}
        aria-label={`Seleccionar ${cambio.titulo}`}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Actor cambio={cambio} />
          <button type="button" onClick={() => alternarAbierto(cambio.id)} className={`text-left text-sm break-words min-w-0 hover:text-white ${deshecho ? 'text-slate-400 line-through decoration-slate-600' : 'text-slate-200'}`}>
            {cambio.titulo}
          </button>
        </div>
        <p className="text-xs text-slate-500 mt-0.5">
          #{cambio.id} · {hora(cambio.created_at)}
          {cambio.motivo && ` · “${cambio.motivo}”`}
          {deshecho && ` · deshecho (#${cambio.revertido_por})`}
          {' · '}
          <button type="button" onClick={() => alternarAbierto(cambio.id)} className="text-slate-400 hover:text-slate-200 underline-offset-2 hover:underline">
            {abierto ? 'ocultar detalle' : 'ver detalle'}
          </button>
        </p>
        {abierto && <Detalle detalle={cambio.detalle} />}
      </div>
      {!deshecho && (
        <button type="button" disabled={ocupado} onClick={() => onDeshacer([cambio])} className={`${BOTON_SECUNDARIO} self-start shrink-0`}>
          {cambio.revierte_id ? 'Rehacer' : 'Deshacer'}
        </button>
      )}
    </div>
  )
}

// Historial (DEC-031): todo lo que cambia en la app, hecho por ti o por la IA (MCP o chat), con el
// antes y el después. Se deshace de a una operación, por grupo (una llamada de la IA) o por selección.
// Deshacer queda también en el historial, así que se puede rehacer.
export function HistorialPage({ onRefetchGastos }) {
  const [actor, setActor] = useState('')
  const [seleccion, setSeleccion] = useState(() => new Set())
  const [abiertos, setAbiertos] = useState(() => new Set())
  const [ocupado, setOcupado] = useState(false)
  const [aviso, setAviso] = useState(null)
  const [pideRecarga, setPideRecarga] = useState(false)
  const { cambios, siguiente, cargando, error: errorCarga, cargarMas, deshacer } = useHistorial(actor)

  const porId = new Map(cambios.map(c => [c.id, c]))
  const seleccionados = [...seleccion].map(id => porId.get(id)).filter(c => c && !c.revertido_por)

  const alternarEn = (setter) => (id) => setter(prev => {
    const sig = new Set(prev)
    if (sig.has(id)) sig.delete(id)
    else sig.add(id)
    return sig
  })

  async function ejecutar(peticion, afectados) {
    setOcupado(true)
    setAviso(null)
    const r = await deshacer(peticion)
    setOcupado(false)
    if (r.error) {
      const posterior = r.conflicto?.posterior_id
      setAviso({ tipo: 'error', texto: r.error, reintento: posterior ? { ids: [posterior, ...(peticion.ids || afectados.map(c => c.id))] } : null })
      return
    }
    setSeleccion(new Set())
    setAviso({ tipo: 'ok', texto: r.deshechas?.length > 1 ? `Listo: se deshicieron ${r.deshechas.length} operaciones.` : 'Listo: deshecho.' })
    avisarCambioIngresos()
    await onRefetchGastos?.()
    if (afectados.some(c => c.detalle.some(d => PIDE_RECARGA.test(d.tabla)))) setPideRecarga(true)
  }

  function deshacerLista(lista) {
    if (lista.length === 0) return
    const texto = lista.length === 1
      ? `¿${lista[0].revierte_id ? 'Rehacer' : 'Deshacer'} esto?\n\n${lista[0].titulo}`
      : `¿Deshacer ${lista.length} operaciones?`
    if (!window.confirm(texto)) return
    ejecutar({ ids: lista.map(c => c.id) }, lista)
  }

  function deshacerGrupo(bloque) {
    const vigentes = bloque.cambios.filter(c => !c.revertido_por)
    if (!window.confirm(`¿Deshacer las ${vigentes.length} operaciones de este grupo?`)) return
    ejecutar({ grupo: bloque.grupo }, vigentes)
  }

  // Cada bloque sabe si abre un día nuevo (cabecera "Hoy", "Ayer", …).
  const bloques = agrupar(cambios).map((bloque, i, todos) => {
    const dia = etiquetaDia(bloque.cambios[0].created_at)
    return { ...bloque, dia, cabeceraDia: i === 0 || dia !== etiquetaDia(todos[i - 1].cambios[0].created_at) }
  })

  return (
    <main className="max-w-4xl mx-auto px-3 py-4 sm:px-6 sm:py-6 space-y-5">
      <div>
        <h1 className="font-heading text-3xl text-white">Historial</h1>
        <p className="mt-1 text-sm text-slate-500">
          Todo lo que cambia en la app, hecho por ti o por la IA. Si algo quedó mal, deshacelo acá: de a uno, por grupo o seleccionando varios.
        </p>
      </div>

      {pideRecarga && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">
          <span>Para ver el cambio en el resto de las pantallas hay que recargar.</span>
          <button type="button" onClick={() => window.location.reload()} className={BOTON_PRIMARIO}>Recargar</button>
        </div>
      )}
      {aviso && (
        <div className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm break-words ${aviso.tipo === 'error' ? 'border-red-500/20 bg-red-500/10 text-red-300' : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'}`}>
          <span className="min-w-0">{aviso.texto}</span>
          {aviso.reintento && (
            <button type="button" disabled={ocupado} onClick={() => ejecutar(aviso.reintento, aviso.reintento.ids.map(id => porId.get(id)).filter(Boolean))} className={BOTON_SECUNDARIO}>
              Deshacer ambos
            </button>
          )}
        </div>
      )}
      {errorCarga && (
        <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2 break-words">{errorCarga}</p>
      )}

      <section className={CARD}>
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="flex flex-wrap gap-1.5">
            {FILTROS.map(f => (
              <button
                key={f.valor || 'todo'}
                type="button"
                onClick={() => { setActor(f.valor); setSeleccion(new Set()) }}
                className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${actor === f.valor ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' : 'border-slate-600/50 text-slate-400 hover:bg-slate-700'}`}
              >
                {f.etiqueta}
              </button>
            ))}
          </div>
          {seleccionados.length > 0 && (
            <div className="flex items-center gap-2">
              <button type="button" disabled={ocupado} onClick={() => deshacerLista(seleccionados)} className={BOTON_PRIMARIO}>
                Deshacer {seleccionados.length} seleccionado{seleccionados.length === 1 ? '' : 's'}
              </button>
              <button type="button" onClick={() => setSeleccion(new Set())} className="text-xs text-slate-500 hover:text-slate-300">Limpiar</button>
            </div>
          )}
        </div>

        {cargando ? (
          <p className="text-sm text-slate-500 text-center py-4">Cargando…</p>
        ) : bloques.length === 0 ? (
          <p className="text-sm text-slate-500 text-center py-4">Todavía no hay cambios registrados.</p>
        ) : (
          <div>
            {bloques.map(bloque => {
              const vigentes = bloque.cambios.filter(c => !c.revertido_por)
              const esGrupo = bloque.cambios.length > 1
              return (
                <div key={`${bloque.grupo}-${bloque.cambios[0].id}`}>
                  {bloque.cabeceraDia && <h2 className="mt-4 first:mt-0 mb-1 text-xs font-medium uppercase tracking-wider text-slate-500">{bloque.dia}</h2>}
                  <div className={esGrupo ? 'my-2 rounded-lg border border-slate-700/60 px-3' : 'border-b border-slate-700/40 last:border-b-0'}>
                    {esGrupo && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 pb-1 border-b border-slate-700/40">
                        <div className="flex items-center gap-2 text-xs text-slate-400">
                          <Actor cambio={bloque.cambios[0]} />
                          <span>Grupo de {bloque.cambios.length} operaciones</span>
                        </div>
                        {vigentes.length > 0 && (
                          <button type="button" disabled={ocupado} onClick={() => deshacerGrupo(bloque)} className={BOTON_SECUNDARIO}>
                            Deshacer grupo
                          </button>
                        )}
                      </div>
                    )}
                    <div className="divide-y divide-slate-700/40">
                      {bloque.cambios.map(c => (
                        <Operacion
                          key={c.id}
                          cambio={c}
                          seleccionado={seleccion.has(c.id)}
                          alternar={alternarEn(setSeleccion)}
                          abierto={abiertos.has(c.id)}
                          alternarAbierto={alternarEn(setAbiertos)}
                          ocupado={ocupado}
                          onDeshacer={deshacerLista}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              )
            })}
            {siguiente && (
              <div className="pt-3 text-center">
                <button type="button" onClick={cargarMas} className={BOTON_SECUNDARIO}>Cargar más</button>
              </div>
            )}
          </div>
        )}
      </section>
    </main>
  )
}
