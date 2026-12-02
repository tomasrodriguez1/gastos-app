import sql from './client.js'

// Historial de cambios (DEC-031). Reemplaza a las propuestas de DEC-030: humanos e IA escriben
// directo, y cada escritura queda registrada fila por fila para poder deshacerla después.
//
// - `cambio`: una operación (una petición de la UI, una llamada del MCP o una tool del agente).
//   `grupo` junta las operaciones de una misma acción (ej. una llamada del MCP que edita 10 gastos).
// - `cambio_fila`: lo que esa operación hizo en cada fila (antes / después), escrito por el trigger
//   `cambio_historial` que llevan todas las tablas de negocio. El trigger solo registra cuando la
//   conexión tiene `app.cambio_id` (lo pone server/historial.js); el resto (sync n8n, ingesta,
//   migraciones) no deja rastro.
// - `cambio_revertir(id)`: deshace una operación con las filas guardadas. Si una fila cambió
//   después en los mismos campos, lanza SQLSTATE HC001 (conflicto) y no toca nada.
//
// Idempotente — corre en cada arranque, después de las demás migraciones.

// Tablas sin historial: sesiones y credenciales, el chat del agente, las propuestas (legacy) y el
// propio historial.
export const TABLAS_SIN_HISTORIAL = [
  'cambio', 'cambio_fila', 'propuesta',
  'agente_conversaciones', 'agente_mensajes',
  'passkey_credentials', 'webauthn_challenges', 'auth_sessions',
]

const FUNCIONES = `
CREATE OR REPLACE FUNCTION cambio_registrar() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  v_cambio  BIGINT := nullif(current_setting('app.cambio_id', true), '')::bigint;
  v_antes   JSONB;
  v_despues JSONB;
  v_pk      JSONB := '{}'::jsonb;
  v_fila    JSONB;
  i         INTEGER;
BEGIN
  IF v_cambio IS NULL THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN v_antes := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN v_despues := to_jsonb(NEW); END IF;
  -- Un UPDATE que solo toca updated_at no es un cambio que valga la pena mostrar ni deshacer.
  IF TG_OP = 'UPDATE' AND (v_antes - 'updated_at') = (v_despues - 'updated_at') THEN RETURN NULL; END IF;
  v_fila := coalesce(v_despues, v_antes);
  FOR i IN 0 .. TG_NARGS - 1 LOOP
    v_pk := v_pk || jsonb_build_object(TG_ARGV[i], v_fila -> TG_ARGV[i]);
  END LOOP;
  INSERT INTO cambio_fila (cambio_id, tabla, operacion, pk, antes, despues)
  VALUES (v_cambio, TG_TABLE_NAME, TG_OP, v_pk, v_antes, v_despues);
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION cambio_conflicto(p_tabla TEXT, p_pk JSONB, p_motivo TEXT) RETURNS VOID LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = 'HC001',
    MESSAGE = p_motivo,
    DETAIL = jsonb_build_object('tabla', p_tabla, 'pk', p_pk, 'motivo', p_motivo)::text;
END
$fn$;

-- ¿Algún cambio posterior a p_desde, todavía vigente, tocó esta fila? No cuentan los que ya se
-- deshicieron ni los "deshacer" de cambios posteriores (el par se anula), ni la operación en curso.
CREATE OR REPLACE FUNCTION cambio_posterior(p_tabla TEXT, p_pk JSONB, p_desde BIGINT) RETURNS BIGINT LANGUAGE sql STABLE AS $fn$
  SELECT c.id
    FROM cambio_fila f JOIN cambio c ON c.id = f.cambio_id
   WHERE f.tabla = p_tabla AND f.pk = p_pk AND f.cambio_id > p_desde
     AND c.revertido_por IS NULL
     AND (c.revierte_id IS NULL OR c.revierte_id <= p_desde)
     AND c.id <> coalesce(nullif(current_setting('app.cambio_id', true), '')::bigint, 0)
   ORDER BY f.id DESC
   LIMIT 1
$fn$;

-- Deshace una fila. INSERT → se borra; DELETE → se vuelve a insertar; UPDATE → vuelven al valor
-- anterior solo los campos que esa operación cambió (lo demás queda como está hoy).
DROP FUNCTION IF EXISTS cambio_revertir_fila(TEXT, TEXT, JSONB, JSONB, JSONB);
CREATE OR REPLACE FUNCTION cambio_revertir_fila(p_desde BIGINT, p_tabla TEXT, p_op TEXT, p_pk JSONB, p_antes JSONB, p_despues JSONB)
RETURNS VOID LANGUAGE plpgsql AS $fn$
DECLARE
  v_rel      REGCLASS := to_regclass(format('public.%I', p_tabla));
  v_where    TEXT;
  v_actual   JSONB;
  v_cols     TEXT[];
  v_aplicar  TEXT[] := '{}';
  v_choques  TEXT[] := '{}';
  v_col      TEXT;
  v_extra    TEXT := '';
BEGIN
  IF v_rel IS NULL THEN
    PERFORM cambio_conflicto(p_tabla, p_pk, format('La tabla %s ya no existe', p_tabla));
  END IF;

  SELECT format('(%s) = (SELECT %s FROM jsonb_populate_record(NULL::%s, $1) r)',
           string_agg(format('t.%I', k), ', '), string_agg(format('r.%I', k), ', '), v_rel)
    INTO v_where
    FROM jsonb_object_keys(p_pk) AS k;
  EXECUTE format('SELECT to_jsonb(t) FROM %s t WHERE %s', v_rel, v_where) INTO v_actual USING p_pk;

  -- Altas y bajas: si alguien la tocó después, deshacer pisaría ese cambio.
  IF p_op <> 'UPDATE' AND cambio_posterior(p_tabla, p_pk, p_desde) IS NOT NULL THEN
    PERFORM cambio_conflicto(p_tabla, p_pk, 'Se modificó después');
  END IF;

  IF p_op = 'INSERT' THEN
    IF v_actual IS NULL THEN RETURN; END IF;  -- ya no está: no hay nada que borrar
    EXECUTE format('DELETE FROM %s t WHERE %s', v_rel, v_where) USING p_pk;
    RETURN;
  END IF;

  -- Columnas de la tabla que la fila guardada conoce (si después se agregó una, toma NULL/default).
  SELECT array_agg(a.attname::text ORDER BY a.attnum) INTO v_cols
    FROM pg_attribute a
   WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
     AND p_antes ? a.attname;

  IF p_op = 'DELETE' THEN
    IF v_actual IS NOT NULL THEN
      IF v_actual = p_antes THEN RETURN; END IF;
      PERFORM cambio_conflicto(p_tabla, p_pk, 'Ya existe otra fila con la misma clave');
    END IF;
    EXECUTE format('INSERT INTO %s (%s) SELECT %s FROM jsonb_populate_record(NULL::%s, $1) r',
      v_rel,
      (SELECT string_agg(format('%I', c), ', ') FROM unnest(v_cols) c),
      (SELECT string_agg(format('r.%I', c), ', ') FROM unnest(v_cols) c),
      v_rel) USING p_antes;
    RETURN;
  END IF;

  -- UPDATE
  IF v_actual IS NULL THEN
    PERFORM cambio_conflicto(p_tabla, p_pk, 'La fila ya no existe');
  END IF;
  FOREACH v_col IN ARRAY v_cols LOOP
    CONTINUE WHEN v_col = 'updated_at';
    CONTINUE WHEN (p_antes -> v_col) IS NOT DISTINCT FROM (p_despues -> v_col);
    IF (v_actual -> v_col) IS NOT DISTINCT FROM (p_despues -> v_col) THEN
      v_aplicar := v_aplicar || v_col;
    ELSIF (v_actual -> v_col) IS DISTINCT FROM (p_antes -> v_col) THEN
      v_choques := v_choques || v_col;
    END IF;
  END LOOP;
  IF cardinality(v_choques) > 0 THEN
    PERFORM cambio_conflicto(p_tabla, p_pk, format('Cambió después: %s', array_to_string(v_choques, ', ')));
  END IF;
  IF cardinality(v_aplicar) = 0 THEN RETURN; END IF;
  IF p_antes ? 'updated_at' THEN v_extra := ', updated_at = NOW()'; END IF;
  EXECUTE format('UPDATE %s t SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::%s, $2) r)%s WHERE %s',
    v_rel,
    (SELECT string_agg(format('%I', c), ', ') FROM unnest(v_aplicar) c),
    (SELECT string_agg(format('r.%I', c), ', ') FROM unnest(v_aplicar) c),
    v_rel, v_extra, v_where) USING p_pk, p_antes;
END
$fn$;

-- Deshace todas las filas de una operación, de la última a la primera. Si una clave foránea o única
-- choca por el orden (ej. borrados en cascada), reintenta en otra pasada hasta que no avance.
CREATE OR REPLACE FUNCTION cambio_revertir(p_cambio BIGINT) RETURNS INTEGER LANGUAGE plpgsql AS $fn$
DECLARE
  v_pendientes BIGINT[];
  v_quedan     BIGINT[];
  v_error      TEXT;
  v_hechas     INTEGER := 0;
  f            RECORD;
BEGIN
  SELECT array_agg(id ORDER BY id DESC) INTO v_pendientes FROM cambio_fila WHERE cambio_id = p_cambio;
  IF v_pendientes IS NULL THEN RETURN 0; END IF;
  LOOP
    v_quedan := '{}';
    FOR f IN SELECT * FROM cambio_fila WHERE id = ANY(v_pendientes) ORDER BY id DESC LOOP
      BEGIN
        PERFORM cambio_revertir_fila(p_cambio, f.tabla, f.operacion, f.pk, f.antes, f.despues);
        v_hechas := v_hechas + 1;
      EXCEPTION WHEN foreign_key_violation OR unique_violation THEN
        v_quedan := v_quedan || f.id;
        v_error := SQLERRM;
      END;
    END LOOP;
    EXIT WHEN cardinality(v_quedan) = 0;
    IF cardinality(v_quedan) = cardinality(v_pendientes) THEN
      RAISE EXCEPTION USING ERRCODE = 'HC002', MESSAGE = v_error;
    END IF;
    v_pendientes := v_quedan;
  END LOOP;

  -- Efectos en cascada (ej. borrar un ciclo de presupuesto borra sus categorías): si arrastran filas
  -- que cambió alguien después, no se deshace.
  FOR f IN
    SELECT r.tabla, r.pk FROM cambio_fila r
     WHERE r.cambio_id = nullif(current_setting('app.cambio_id', true), '')::bigint
       AND NOT EXISTS (SELECT 1 FROM cambio_fila o WHERE o.cambio_id = p_cambio AND o.tabla = r.tabla AND o.pk = r.pk)
  LOOP
    IF cambio_posterior(f.tabla, f.pk, p_cambio) IS NOT NULL THEN
      PERFORM cambio_conflicto(f.tabla, f.pk, 'Arrastraría en cascada datos que se modificaron después');
    END IF;
  END LOOP;
  RETURN v_hechas;
END
$fn$;
`

export async function migrateHistorial() {
  await sql.begin(async (tx) => {
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS cambio (
        id            BIGSERIAL PRIMARY KEY,
        grupo         TEXT NOT NULL,
        actor         TEXT NOT NULL CHECK (actor IN ('humano', 'ia')),
        canal         TEXT NOT NULL,
        titulo        TEXT,
        motivo        TEXT,
        metodo        TEXT,
        ruta          TEXT,
        revierte_id   BIGINT REFERENCES cambio(id) ON DELETE SET NULL,
        revertido_por BIGINT REFERENCES cambio(id) ON DELETE SET NULL,
        created_at    TIMESTAMPTZ DEFAULT NOW()
      )
    `)
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS cambio_fila (
        id         BIGSERIAL PRIMARY KEY,
        cambio_id  BIGINT NOT NULL REFERENCES cambio(id) ON DELETE CASCADE,
        tabla      TEXT NOT NULL,
        operacion  TEXT NOT NULL CHECK (operacion IN ('INSERT', 'UPDATE', 'DELETE')),
        pk         JSONB NOT NULL,
        antes      JSONB,
        despues    JSONB
      )
    `)
    await tx.unsafe('CREATE INDEX IF NOT EXISTS idx_cambio_created ON cambio(created_at DESC, id DESC)')
    await tx.unsafe('CREATE INDEX IF NOT EXISTS idx_cambio_grupo ON cambio(grupo)')
    await tx.unsafe('CREATE INDEX IF NOT EXISTS idx_cambio_fila_cambio ON cambio_fila(cambio_id)')
    await tx.unsafe('CREATE INDEX IF NOT EXISTS idx_cambio_fila_clave ON cambio_fila(tabla, pk)')
    await tx.unsafe(FUNCIONES)

    // Todas las tablas con clave primaria del esquema public, salvo las excluidas. Así una tabla
    // nueva queda con historial sin tocar este archivo.
    const tablas = await tx`
      SELECT c.relname AS tabla,
             array_agg(a.attname::text ORDER BY array_position(i.indkey, a.attnum)) AS pk
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
        JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
       WHERE c.relkind = 'r'
       GROUP BY c.relname
    `
    const conTrigger = new Set((await tx`
      SELECT c.relname AS tabla FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname = 'cambio_historial'
    `).map(r => r.tabla))
    const ident = (s) => `"${s.replace(/"/g, '""')}"`
    const literal = (s) => `'${s.replace(/'/g, "''")}'`
    for (const { tabla, pk } of tablas) {
      if (conTrigger.has(tabla)) await tx.unsafe(`DROP TRIGGER cambio_historial ON ${ident(tabla)}`)
      if (TABLAS_SIN_HISTORIAL.includes(tabla)) continue
      await tx.unsafe(`
        CREATE TRIGGER cambio_historial
        AFTER INSERT OR UPDATE OR DELETE ON ${ident(tabla)}
        FOR EACH ROW EXECUTE FUNCTION cambio_registrar(${pk.map(literal).join(', ')})
      `)
    }
  })
}

if (import.meta.main) {
  try {
    await migrateHistorial()
    console.log('[migrate:historial] ✓ Historial de cambios listo')
  } finally {
    await sql.end({ timeout: 5 })
  }
}
