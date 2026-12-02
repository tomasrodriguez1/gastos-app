// Llamadas de la app a su propia API, sin pasar por la red ni por el login (DEC-030).
//
// Sirven para dos cosas: ejecutar una propuesta aprobada con el mismo código que usa la UI, y
// que el MCP lea recursos que ya expone la API. Una petición es "interna" solo si el objeto
// Request quedó registrado acá: ese WeakSet vive en el proceso y no se puede falsificar desde
// afuera (no es un header ni un token). El gate global lo consulta con esSolicitudInterna.

const internas = new WeakSet()
let manejador = null

// index.js registra `app.fetch` una vez armadas todas las rutas.
export function registrarManejador(fn) {
  manejador = fn
}

export function esSolicitudInterna(req) {
  return internas.has(req)
}

/**
 * Ejecuta `metodo ruta` contra la app. Devuelve { status, ok, json }, donde `json` es null si el
 * cuerpo de la respuesta no es JSON. `ruta` va con su query y sin host (ej. "/api/gastos/ab%20c").
 */
export async function llamarInterno({ metodo, ruta, body }) {
  if (!manejador) throw new Error('La API interna no está registrada')
  const init = { method: metodo, headers: {} }
  if (body !== undefined && metodo !== 'GET') {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const req = new Request(`http://interno${ruta}`, init)
  internas.add(req)
  const res = await manejador(req)
  const texto = await res.text()
  let json
  try {
    json = JSON.parse(texto)
  } catch {
    json = null
  }
  return { status: res.status, ok: res.ok, json, texto }
}
