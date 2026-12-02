import { useCallback, useEffect, useState } from 'react'
import { apiJson } from '../utils/apiClient'

// Cambios que propone el MCP (DEC-030) y esperan aprobación humana en /aprobaciones.
const EVENTO = 'propuestas:cambio'
export const avisarCambioPropuestas = () => window.dispatchEvent(new Event(EVENTO))

const enviar = (url) => apiJson(url, { method: 'POST' })

// `estado` vacío = lo que pide atención (pendientes y las que fallaron al aprobar).
export function usePropuestas(estado = '') {
  const [propuestas, setPropuestas] = useState([])
  const [cargando, setCargando] = useState(true)
  const [error, setError] = useState(null)

  const refrescar = useCallback(async () => {
    try {
      const query = estado ? `?estado=${encodeURIComponent(estado)}` : ''
      const r = await apiJson(`/api/propuestas${query}`)
      setPropuestas(r.propuestas || [])
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setCargando(false)
    }
  }, [estado])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refrescar()
    window.addEventListener(EVENTO, refrescar)
    return () => window.removeEventListener(EVENTO, refrescar)
  }, [refrescar])

  // Aprobar ejecuta el cambio en el servidor. Si falla, la propuesta queda en `error` con el motivo
  // (se ve al refrescar) y se vuelve a lanzar para que la pantalla lo muestre.
  const aprobar = useCallback(async (id) => {
    try {
      return await enviar(`/api/propuestas/${id}/aprobar`)
    } finally {
      avisarCambioPropuestas()
    }
  }, [])

  const rechazar = useCallback(async (id) => {
    try {
      return await enviar(`/api/propuestas/${id}/rechazar`)
    } finally {
      avisarCambioPropuestas()
    }
  }, [])

  return { propuestas, cargando, error, refrescar, aprobar, rechazar }
}

// Cantidad para el menú; se refresca al cambiar de ruta y con el evento compartido.
export function useCantidadPropuestas(ruta) {
  const [cantidad, setCantidad] = useState(0)
  const refrescar = useCallback(async () => {
    try {
      const r = await apiJson('/api/propuestas/contador')
      setCantidad(r?.pendientes || 0)
    } catch {
      // El contador es decorativo: sin sesión o sin red simplemente no se muestra.
    }
  }, [])
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refrescar()
  }, [refrescar, ruta])
  useEffect(() => {
    window.addEventListener(EVENTO, refrescar)
    return () => window.removeEventListener(EVENTO, refrescar)
  }, [refrescar])
  return cantidad
}
