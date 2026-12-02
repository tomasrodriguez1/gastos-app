import { useState } from 'react'
import { usePropuestas } from '../hooks/usePropuestas'
import { avisarCambioIngresos } from '../hooks/useIngresos'
import { BOTON_PRIMARIO, BOTON_SECUNDARIO, CARD, TITULO_CARD } from '../components/Clases/estilos'

const RIESGO = {
  edicion: { etiqueta: 'Edición', estilo: 'border-sky-500/30 bg-sky-500/10 text-sky-300' },
  eliminacion: { etiqueta: 'Eliminación', estilo: 'border-red-500/30 bg-red-500/10 text-red-300' },
  dinero: { etiqueta: 'Mueve plata', estilo: 'border-amber-500/30 bg-amber-500/10 text-amber-300' },
}

const VISTAS = [
  { valor: '', etiqueta: 'Por aprobar' },
  { valor: 'aprobada', etiqueta: 'Aprobadas' },
  { valor: 'rechazada', etiqueta: 'Rechazadas' },
]

// Lo que cambia estado que la app guarda en memoria (presupuesto, catálogos, viajes): tras aprobar
// hace falta recargar para verlo en las otras pantallas.
const PIDE_RECARGA = /^(presupuesto|configuracion|viajes)\./

function formatearValor(v) {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'boolean') return v ? 'sí' : 'no'
  if (typeof v === 'number') return Math.abs(v) >= 1000 ? v.toLocaleString('es-CL') : String(v)
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

function formatearFecha(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleString('es-CL', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function Detalle({ filas }) {
  if (!filas?.length) return null
  return (
    <div className="mt-2 overflow-x-auto rounded-lg border border-slate-700/40">
      <table className="w-full text-xs">
        <tbody className="divide-y divide-slate-700/30">
          {filas.map((f, i) => (
            <tr key={`${f.campo}-${i}`}>
              <td className="px-2 py-1 text-slate-500 whitespace-nowrap align-top">{f.campo}</td>
              {'despues' in f ? (
                <>
                  <td className="px-2 py-1 text-slate-400 break-words">{formatearValor(f.antes)}</td>
                  <td className="px-2 py-1 text-slate-600 w-4">→</td>
                  <td className="px-2 py-1 text-slate-200 break-words">{formatearValor(f.despues)}</td>
                </>
              ) : (
                <td colSpan={3} className="px-2 py-1 text-red-300/80 break-words">{formatearValor(f.antes)}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Aprobaciones (DEC-030): lo que el MCP propone editar, renombrar, eliminar o mover no se ejecuta
// hasta que lo apruebas acá. Aprobar corre el cambio por el mismo endpoint que usa la UI; si falla
// (por ejemplo, el dato cambió) queda en rojo con el motivo y se puede reintentar o rechazar.
export function PropuestasPage({ onRefetchGastos }) {
  const [vista, setVista] = useState('')
  const [filtroRiesgo, setFiltroRiesgo] = useState('')
  const [seleccion, setSeleccion] = useState(() => new Set())
  const [ocupado, setOcupado] = useState(false)
  const [error, setError] = useState(null)
  const [pideRecarga, setPideRecarga] = useState(false)
  const { propuestas, cargando, error: errorCarga, aprobar, rechazar } = usePropuestas(vista)

  const pendientes = vista === ''
  const visibles = propuestas.filter(p => !filtroRiesgo || p.riesgo === filtroRiesgo)
  const idsVisibles = visibles.map(p => p.id)
  const seleccionadas = visibles.filter(p => seleccion.has(p.id))

  function alternar(id) {
    setSeleccion(prev => {
      const sig = new Set(prev)
      if (sig.has(id)) sig.delete(id)
      else sig.add(id)
      return sig
    })
  }

  async function alRefrescarDatos(aprobadas) {
    avisarCambioIngresos()
    await onRefetchGastos?.()
    if (aprobadas.some(p => PIDE_RECARGA.test(p.accion))) setPideRecarga(true)
  }

  // Secuencial y en el orden de la lista: algunas propuestas dependen de que la anterior ya se aplicó.
  async function resolver(lista, accion) {
    setError(null)
    setOcupado(true)
    const hechas = []
    const fallos = []
    for (const p of lista) {
      try {
        await (accion === 'aprobar' ? aprobar(p.id) : rechazar(p.id))
        hechas.push(p)
      } catch (e) {
        fallos.push(`${p.titulo}: ${e.message}`)
      }
    }
    setSeleccion(prev => new Set([...prev].filter(id => !hechas.some(p => p.id === id))))
    if (accion === 'aprobar' && hechas.length) await alRefrescarDatos(hechas)
    if (fallos.length) setError(fallos.join(' · '))
    setOcupado(false)
  }

  function confirmarYResolver(lista, accion) {
    if (lista.length === 0) return
    const eliminaciones = lista.filter(p => p.riesgo === 'eliminacion').length
    if (accion === 'aprobar' && eliminaciones > 0) {
      const texto = lista.length === 1 ? `¿Aprobar y eliminar?\n\n${lista[0].titulo}` : `¿Aprobar ${lista.length} cambios, ${eliminaciones} de ellos eliminan datos?`
      if (!window.confirm(texto)) return
    }
    if (accion === 'aprobar' && lista.length > 1 && eliminaciones === 0 && !window.confirm(`¿Aprobar ${lista.length} cambios?`)) return
    resolver(lista, accion)
  }

  return (
    <main className="max-w-4xl mx-auto px-3 py-4 sm:px-6 sm:py-6 space-y-5">
      <div>
        <h1 className="font-heading text-3xl text-white">Aprobaciones</h1>
        <p className="mt-1 text-sm text-slate-500">
          Lo que el MCP quiere editar, renombrar, eliminar o mover queda acá y no se hace hasta que lo apruebes.
        </p>
      </div>

      {pideRecarga && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">
          <span>Aprobado. Para ver el cambio en el resto de las pantallas hay que recargar.</span>
          <button type="button" onClick={() => window.location.reload()} className={BOTON_PRIMARIO}>Recargar</button>
        </div>
      )}
      {(error || errorCarga) && (
        <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2 break-words">{error || errorCarga}</p>
      )}

      <section className={`${CARD} ${pendientes && propuestas.length ? 'border-amber-500/40' : ''}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2">
            <h2 className={TITULO_CARD}>{VISTAS.find(v => v.valor === vista).etiqueta}</h2>
            {pendientes && propuestas.length > 0 && (
              <span className="text-xs rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 px-2 py-0.5">{propuestas.length}</span>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {VISTAS.map(v => (
              <button
                key={v.valor || 'pendientes'}
                type="button"
                onClick={() => { setVista(v.valor); setSeleccion(new Set()) }}
                className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${vista === v.valor ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' : 'border-slate-600/50 text-slate-400 hover:bg-slate-700'}`}
              >
                {v.etiqueta}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 mb-3">
          {[['', 'Todos los tipos'], ...Object.entries(RIESGO).map(([k, r]) => [k, r.etiqueta])].map(([valor, etiqueta]) => (
            <button
              key={valor || 'todos'}
              type="button"
              onClick={() => setFiltroRiesgo(valor)}
              className={`px-2 py-0.5 rounded-full text-[11px] border transition-colors ${filtroRiesgo === valor ? 'border-slate-400 text-slate-100 bg-slate-700/60' : 'border-slate-700 text-slate-500 hover:text-slate-300'}`}
            >
              {etiqueta}
            </button>
          ))}
        </div>

        {pendientes && visibles.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 mb-2 text-xs text-slate-400">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={seleccionadas.length === idsVisibles.length && idsVisibles.length > 0}
                onChange={(e) => setSeleccion(e.target.checked ? new Set(idsVisibles) : new Set())}
              />
              Seleccionar todas
            </label>
            {seleccionadas.length > 0 && (
              <>
                <button type="button" disabled={ocupado} onClick={() => confirmarYResolver(seleccionadas, 'aprobar')} className={BOTON_PRIMARIO}>
                  Aprobar {seleccionadas.length}
                </button>
                <button type="button" disabled={ocupado} onClick={() => confirmarYResolver(seleccionadas, 'rechazar')} className={BOTON_SECUNDARIO}>
                  Rechazar {seleccionadas.length}
                </button>
              </>
            )}
          </div>
        )}

        {cargando ? (
          <p className="text-sm text-slate-500 text-center py-4">Cargando…</p>
        ) : visibles.length === 0 ? (
          <p className="text-sm text-slate-500 text-center py-4">
            {pendientes ? 'No hay cambios esperando aprobación.' : 'No hay propuestas en esta vista.'}
          </p>
        ) : (
          <div className="divide-y divide-slate-700/40">
            {visibles.map(p => {
              const riesgo = RIESGO[p.riesgo] || RIESGO.edicion
              const conError = p.estado === 'error'
              return (
                <div key={p.id} className="py-3 flex gap-3">
                  {pendientes && (
                    <input type="checkbox" className="mt-1 shrink-0" checked={seleccion.has(p.id)} onChange={() => alternar(p.id)} aria-label={`Seleccionar ${p.titulo}`} />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`text-[10px] rounded-full border px-1.5 py-0.5 ${riesgo.estilo}`}>{riesgo.etiqueta}</span>
                      <p className="text-sm text-slate-200 break-words min-w-0">{p.titulo}</p>
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5">
                      {formatearFecha(p.created_at)} · {p.origen === 'mcp' ? 'MCP' : p.origen}
                      {p.motivo && ` · “${p.motivo}”`}
                      {!pendientes && ` · ${p.estado} ${formatearFecha(p.resuelta_at)}`}
                    </p>
                    {conError && (
                      <p className="mt-1 text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded px-2 py-1 break-words">
                        No se pudo aprobar: {p.error}
                      </p>
                    )}
                    <Detalle filas={p.detalle} />
                    {pendientes && (
                      <div className="mt-2 flex items-center gap-3">
                        <button type="button" disabled={ocupado} onClick={() => confirmarYResolver([p], 'aprobar')} className={BOTON_PRIMARIO}>
                          {conError ? 'Reintentar' : 'Aprobar'}
                        </button>
                        <button type="button" disabled={ocupado} onClick={() => resolver([p], 'rechazar')} className="text-xs text-slate-500 hover:text-red-400">
                          Rechazar
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </main>
  )
}
