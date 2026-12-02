import sql from './client.js'

// Propuestas de cambio (DEC-030): lo que el MCP quiere editar, renombrar o eliminar queda acá como
// una petición a la API de la app (`peticion`) y no se ejecuta hasta que un humano la aprueba en
// /aprobaciones. Una fila = una petición; un lote agrupa las que salieron de una misma llamada.
// Idempotente — corre en cada arranque.
export async function migratePropuestas() {
  await sql.begin(async (tx) => {
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS propuesta (
        id          BIGSERIAL PRIMARY KEY,
        lote        TEXT NOT NULL,
        accion      TEXT NOT NULL,
        riesgo      TEXT NOT NULL CHECK (riesgo IN ('edicion', 'eliminacion', 'dinero')),
        titulo      TEXT NOT NULL,
        detalle     JSONB NOT NULL DEFAULT '[]'::jsonb,
        peticion    JSONB NOT NULL,
        guardia     JSONB,
        estado      TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'aprobada', 'rechazada', 'error')),
        origen      TEXT NOT NULL DEFAULT 'mcp',
        motivo      TEXT,
        resultado   JSONB,
        error       TEXT,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        resuelta_at TIMESTAMPTZ
      )
    `)
    await tx.unsafe(`
      CREATE INDEX IF NOT EXISTS idx_propuesta_pendientes
      ON propuesta(created_at DESC)
      WHERE estado IN ('pendiente', 'error')
    `)
  })
}

if (import.meta.main) {
  try {
    await migratePropuestas()
    console.log('[migrate:propuestas] ✓ Tabla propuesta lista')
  } finally {
    await sql.end({ timeout: 5 })
  }
}
