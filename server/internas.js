// Llamadas de la app a su propia API, sin pasar por la red ni por el login (DEC-030, DEC-031).
//
// Sirven para que el MCP edite con el mismo código que usa la UI (mismas validaciones, mismos
// efectos colaterales) y lea recursos que ya expone la API. Una petición es "interna" solo si el
// objeto Request quedó registrado acá: ese WeakMap vive en el proceso y no se puede falsificar desde
// afuera (no es un header ni un token). El gate global lo consulta con esSolicitudInterna y el
// historial lee de acá quién hizo el cambio (`autor`).

const internas = new WeakMap()
let manejador = null

// index.js registra `app.fetch` una vez armadas todas las rutas.
export function registrarManejador(fn) {
  manejador = fn
}

export function esSolicitudInterna(req) {
  return internas.has(req)
}

// { actor, canal, grupo, titulo, motivo } de una petición interna, o null.
export function autorInterno(req) {
  return internas.get(req) || null
}

/**
 * Ejecuta `metodo ruta` contra la app. Devuelve { status, ok, json }, donde `json` es null si el
 * cuerpo de la respuesta no es JSON. `ruta` va con su query y sin host (ej. "/api/gastos/ab%20c").
 * `autor` (opcional) es lo que el historial registra como quién lo hizo.
 */
export async function llamarInterno({ metodo, ruta, body, autor = null }) {
  if (!manejador) throw new Error('La API interna no está registrada')
  const init = { method: metodo, headers: {} }
  if (body !== undefined && metodo !== 'GET') {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const req = new Request(`http://interno${ruta}`, init)
  internas.set(req, autor)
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
