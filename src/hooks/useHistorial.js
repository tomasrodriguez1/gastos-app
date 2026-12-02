import { useCallback, useEffect, useState } from 'react'
import { apiFetch, apiJson } from '../utils/apiClient'

// Historial de cambios (DEC-031): lo que hicieron personas e IA, de lo más nuevo a lo más viejo,
// con la opción de deshacer.
export function useHistorial(actor = '') {
  const [cambios, setCambios] = useState([])
  const [siguiente, setSiguiente] = useState(null)
  const [cargando, setCargando] = useState(true)
  const [error, setError] = useState(null)

  const pedir = useCallback(async (antes) => {
    const params = new URLSearchParams({ limite: '50' })
    if (actor) params.set('actor', actor)
    if (antes) params.set('antes', String(antes))
    return apiJson(`/api/historial?${params}`)
  }, [actor])

  const refrescar = useCallback(async () => {
    try {
      const r = await pedir()
      setCambios(r.cambios || [])
      setSiguiente(r.siguiente ?? null)
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setCargando(false)
    }
  }, [pedir])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCargando(true)
    refrescar()
  }, [refrescar])

  const cargarMas = useCallback(async () => {
    if (!siguiente) return
    try {
      const r = await pedir(siguiente)
      setCambios(prev => [...prev, ...(r.cambios || [])])
      setSiguiente(r.siguiente ?? null)
    } catch (e) {
      setError(e.message)
    }
  }, [pedir, siguiente])

  // Devuelve { ok } o { error, conflicto } (sin lanzar): la pantalla ofrece deshacer primero el
  // cambio posterior que bloquea.
  const deshacer = useCallback(async ({ ids, grupo }) => {
    const res = await apiFetch('/api/historial/revertir', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(grupo ? { grupo } : { ids }),
    })
    const body = await res.json().catch(() => null)
    await refrescar()
    if (!res.ok) return { error: body?.error || `Error ${res.status}`, conflicto: body?.conflicto || null }
    return { ok: true, ...body }
  }, [refrescar])

  return { cambios, siguiente, cargando, error, refrescar, cargarMas, deshacer }
}
