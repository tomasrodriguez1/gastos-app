// db falsa de la tabla `propuesta` para los tests (mismo estilo que viajes.test.js: un tagged template
// que despacha por el texto de la consulta). No es un test: no se ejecuta con `bun test`.

export function dbPropuestasFalsa() {
  const state = { filas: [], sig: 1 }
  const buscar = (id) => state.filas.find(f => f.id === Number(id))

  const db = async (strings, ...values) => {
    const q = strings.join('?')

    if (q.includes('INSERT INTO propuesta')) {
      const [lote, accion, riesgo, titulo, detalle, peticion, guardia, origen, motivo] = values
      const fila = {
        id: state.sig++, lote, accion, riesgo, titulo,
        detalle, peticion, guardia,
        estado: 'pendiente', origen, motivo, resultado: null, error: null, created_at: new Date(), resuelta_at: null,
      }
      state.filas.push(fila)
      return [fila]
    }
    if (q.includes("SET estado = 'aprobada'")) {
      const fila = buscar(values[0])
      if (!fila || !['pendiente', 'error'].includes(fila.estado)) return []
      Object.assign(fila, { estado: 'aprobada', error: null, resuelta_at: new Date() })
      return [fila]
    }
    if (q.includes("SET estado = 'rechazada'")) {
      const fila = buscar(values[0])
      if (!fila || !['pendiente', 'error'].includes(fila.estado)) return []
      Object.assign(fila, { estado: 'rechazada', resuelta_at: new Date() })
      return [fila]
    }
    if (q.includes("SET estado = 'error'")) {
      const [mensaje, id] = values
      const fila = buscar(id)
      Object.assign(fila, { estado: 'error', error: mensaje, resuelta_at: new Date() })
      return [fila]
    }
    if (q.includes('SET resultado')) {
      const [resultado, id] = values
      const fila = buscar(id)
      fila.resultado = resultado
      return [fila]
    }
    if (q.includes('SELECT estado FROM propuesta')) {
      const fila = buscar(values[0])
      return fila ? [{ estado: fila.estado }] : []
    }
    if (q.includes('SELECT COUNT(*)')) {
      return [{ n: state.filas.filter(f => ['pendiente', 'error'].includes(f.estado)).length }]
    }
    if (q.includes('SELECT * FROM propuesta WHERE estado = ')) {
      return state.filas.filter(f => f.estado === values[0])
    }
    if (q.includes("SELECT * FROM propuesta WHERE estado IN ('pendiente', 'error')")) {
      return state.filas.filter(f => ['pendiente', 'error'].includes(f.estado))
    }
    throw new Error(`consulta no soportada por la db falsa: ${q}`)
  }

  db.state = state
  return db
}
