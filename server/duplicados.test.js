import { describe, test, expect, afterAll } from 'bun:test'
import sql from './db/client.js'
import { buscarSimilares, detectarDuplicadosCiclo } from './duplicados.js'
import { crearGastoPendiente } from './gastos/crear.js'
import { ejecutarCrearGasto } from './agente.js'

const idsCreados = []

afterAll(async () => {
  if (idsCreados.length) {
    await sql`DELETE FROM gastos WHERE id = ANY(${idsCreados})`
  }
})

async function insertar({ fecha, motivo, monto, banco, estado = 'confirmado', origen = 'mail', usd = 0 }) {
  const { gastoId } = await crearGastoPendiente({
    fecha,
    motivo,
    monto,
    usd,
    banco,
    tipos: [],
    contexto: '',
    estado,
    origen,
  })
  idsCreados.push(gastoId)
  return gastoId
}

const catalogosVacios = { tipos: ['Comida'], contextos: ['Personal'] }

describe('buscarSimilares', () => {
  test('alta: misma fecha + motivo + monto aunque el banco difiera', async () => {
    const id = await insertar({
      fecha: '2099-03-10',
      motivo: 'Unimarc',
      monto: 15000,
      banco: 'Edwards',
    })

    const matches = await buscarSimilares({
      fecha: '2099-03-10',
      motivo: 'UNIMARC',
      monto: 15000,
      banco: 'BICE',
    })

    expect(matches.some(m => m.gastoId === id && m.confianza === 'alta')).toBe(true)
  })

  test('media: mismo monto, fechas ±2 días, motivos distintos', async () => {
    const id = await insertar({
      fecha: '2099-03-11',
      motivo: 'UNIMARC S.A.',
      monto: 15000,
      banco: 'Edwards',
    })

    const matches = await buscarSimilares({
      fecha: '2099-03-10',
      motivo: 'almuerzo unimarc',
      monto: 15000,
      banco: 'BICE',
    })

    expect(matches.some(m => m.gastoId === id && m.confianza === 'media')).toBe(true)
  })

  test('no match si el monto y el motivo no se parecen', async () => {
    await insertar({
      fecha: '2099-03-12',
      motivo: 'Netflix',
      monto: 9990,
      banco: 'Edwards',
    })

    const matches = await buscarSimilares({
      fecha: '2099-03-12',
      motivo: 'Copec',
      monto: 45000,
      banco: 'BICE',
    })

    expect(matches).toEqual([])
  })

  test('ignora gastos descartados', async () => {
    await insertar({
      fecha: '2099-03-13',
      motivo: 'Starbucks',
      monto: 4500,
      banco: 'Edwards',
      estado: 'descartado',
    })

    const matches = await buscarSimilares({
      fecha: '2099-03-13',
      motivo: 'Starbucks',
      monto: 4500,
      banco: 'BICE',
    })

    expect(matches).toEqual([])
  })
})

describe('ejecutarCrearGasto — bloqueo por duplicado', () => {
  test('no inserta si hay similares y ignorar_duplicado es false', async () => {
    const existente = await insertar({
      fecha: '2099-04-01',
      motivo: 'Jumbo',
      monto: 22000,
      banco: 'Edwards',
      estado: 'pendiente',
    })

    const resultado = await ejecutarCrearGasto(catalogosVacios, {
      fecha: '2099-04-01',
      motivo: 'Jumbo',
      monto: 22000,
      banco: 'BICE',
      tipos: ['Comida'],
      contexto: 'Personal',
    })

    expect(resultado.bloqueado).toBe(true)
    expect(resultado.candidatos.some(c => c.gastoId === existente)).toBe(true)
    expect(resultado.gastoId).toBeUndefined()

    const extras = await sql`
      SELECT id FROM gastos
      WHERE fecha = '2099-04-01' AND motivo = 'Jumbo' AND banco = 'BICE'
    `
    expect(extras.length).toBe(0)
  })

  test('inserta si ignorar_duplicado es true', async () => {
    await insertar({
      fecha: '2099-04-02',
      motivo: 'Lider',
      monto: 8000,
      banco: 'Edwards',
    })

    const resultado = await ejecutarCrearGasto(catalogosVacios, {
      fecha: '2099-04-02',
      motivo: 'Lider',
      monto: 8000,
      banco: 'BICE',
      tipos: ['Comida'],
      contexto: 'Personal',
      ignorar_duplicado: true,
    })

    expect(resultado.bloqueado).toBeUndefined()
    expect(resultado.gastoId).toBeTruthy()
    expect(resultado.estado).toBe('confirmado')
    idsCreados.push(resultado.gastoId)
  })
})

// sql falso: el detector solo hace dos SELECT (exclusiones y gastos del ciclo).
function sqlFalso(gastos, exclusiones = []) {
  return async (strings) => (strings.join('').includes('duplicado_exclusion') ? exclusiones : gastos)
}
const tal = g => g
let n = 0
const gasto = (campos) => ({ id: `g${++n}`, banco: 'Edwards', usd: 0, ...campos })

async function detectar(gastos, exclusiones) {
  return detectarDuplicadosCiclo(sqlFalso(gastos, exclusiones), '2099-05', tal)
}

describe('detectarDuplicadosCiclo — criterios', () => {
  test('baja: mismo motivo con montos distintos no es duplicado', async () => {
    const { grupos } = await detectar([
      gasto({ fecha: '2099-05-01', motivo: 'Uber', monto: 4500 }),
      gasto({ fecha: '2099-05-02', motivo: 'Uber', monto: 7800 }),
    ])
    expect(grupos).toEqual([])
  })

  test('baja: mismo motivo, monto similar y fechas cercanas sí', async () => {
    const { grupos } = await detectar([
      gasto({ fecha: '2099-05-01', motivo: 'Uber', monto: 4500 }),
      gasto({ fecha: '2099-05-02', motivo: 'Uber', monto: 4500 }),
    ])
    expect(grupos.map(g => g.confianza)).toEqual(['baja'])
  })

  test('media: $100 de diferencia en montos chicos ya no cuenta', async () => {
    const { grupos } = await detectar([
      gasto({ fecha: '2099-05-01', motivo: 'Kiosko', monto: 1500, banco: 'Edwards' }),
      gasto({ fecha: '2099-05-02', motivo: 'Panadería', monto: 1590, banco: 'BICE' }),
    ])
    expect(grupos).toEqual([])
  })

  test('media: mismo banco sin palabras en común no es duplicado', async () => {
    const { grupos } = await detectar([
      gasto({ fecha: '2099-05-01', motivo: 'Cine', monto: 5000, banco: 'Edwards' }),
      gasto({ fecha: '2099-05-02', motivo: 'Farmacia', monto: 5000, banco: 'Edwards' }),
    ])
    expect(grupos).toEqual([])
  })

  test('media: bancos distintos, mismo monto y fecha cercana sí', async () => {
    const { grupos } = await detectar([
      gasto({ fecha: '2099-05-01', motivo: 'UNIMARC S.A.', monto: 15000, banco: 'Edwards' }),
      gasto({ fecha: '2099-05-02', motivo: 'almuerzo unimarc', monto: 15000, banco: 'BICE' }),
    ])
    expect(grupos.map(g => g.confianza)).toEqual(['media'])
  })

  test('gastos en 0 no se agrupan entre sí', async () => {
    const { grupos } = await detectar([
      gasto({ fecha: '2099-05-01', motivo: 'Suscripción A', monto: 0, banco: 'BICE' }),
      gasto({ fecha: '2099-05-02', motivo: 'Suscripción B', monto: 0, banco: 'Edwards' }),
      gasto({ fecha: '2099-05-02', motivo: 'Cena', monto: 0, usd: 12, banco: 'BICE' }),
    ])
    expect(grupos).toEqual([])
  })

  test('alta: misma fecha + motivo + monto + banco', async () => {
    const { grupos } = await detectar([
      gasto({ fecha: '2099-05-01', motivo: 'Jumbo', monto: 22000 }),
      gasto({ fecha: '2099-05-01', motivo: 'JUMBO', monto: 22000 }),
    ])
    expect(grupos.map(g => [g.confianza, g.razon])).toEqual([['alta', 'fecha_motivo_monto_banco']])
  })

  test('alta: respeta los pares marcados como "no es duplicado"', async () => {
    const a = gasto({ fecha: '2099-05-01', motivo: 'Starbucks', monto: 4500 })
    const b = gasto({ fecha: '2099-05-01', motivo: 'Starbucks', monto: 4500 })
    const [x, y] = [a.id, b.id].sort()
    const { grupos } = await detectar([a, b], [{ gasto_id_a: x, gasto_id_b: y }])
    expect(grupos).toEqual([])
  })

  test('los grupos solo incluyen gastos parecidos entre sí', async () => {
    // a~b y a~c por monto/fecha, pero b y c están a 4 días entre sí
    const { grupos } = await detectar([
      gasto({ fecha: '2099-05-03', motivo: 'Compra uno', monto: 10000, banco: 'Edwards' }),
      gasto({ fecha: '2099-05-01', motivo: 'Tienda dos', monto: 10000, banco: 'BICE' }),
      gasto({ fecha: '2099-05-05', motivo: 'Local tres', monto: 10000, banco: 'BICE' }),
    ])
    expect(grupos.length).toBe(1)
    expect(grupos[0].gastos.length).toBe(2)
  })
})
