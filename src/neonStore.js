import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';
import { query, withTransaction } from './db.js';

const log = (...a) => console.log('[auth]', ...a);

/** ¿Las credenciales corresponden a un dispositivo ya vinculado? */
export function isRegisteredCreds(creds) {
  return !!(creds && (creds.registered || creds.me?.id));
}

/**
 * Estado de autenticación de Baileys guardado en la tabla whatsapp_auth (Neon).
 * Equivalente a useMultiFileAuthState, pero persistente en PostgreSQL.
 */
export async function useNeonAuthState() {
  const readOne = async (key) => {
    const { rows } = await query('SELECT value FROM whatsapp_auth WHERE key = $1', [key]);
    if (!rows[0]) return null;
    return JSON.parse(rows[0].value, BufferJSON.reviver);
  };

  let creds = null;
  try {
    creds = await readOne('creds');
  } catch (err) {
    // JSON corrupto o error de lectura: se descarta para evitar bucles con una sesión rota.
    log('credenciales ilegibles, se reinician:', err.message);
    await clearAuthState();
  }
  if (!creds) creds = initAuthCreds();

  // Escrituras de credenciales en serie para evitar condiciones de carrera.
  let saveChain = Promise.resolve();
  const saveCreds = () => {
    saveChain = saveChain
      .catch(() => {})
      .then(() =>
        query(
          `INSERT INTO whatsapp_auth (key, value) VALUES ('creds', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [JSON.stringify(creds, BufferJSON.replacer)],
        ),
      );
    return saveChain;
  };

  const keys = {
    get: async (type, ids) => {
      const data = {};
      if (!ids?.length) return data;
      const names = ids.map((id) => `${type}-${id}`);
      const { rows } = await query('SELECT key, value FROM whatsapp_auth WHERE key = ANY($1::text[])', [names]);
      const map = new Map(rows.map((r) => [r.key, r.value]));
      for (const id of ids) {
        const raw = map.get(`${type}-${id}`);
        if (!raw) continue;
        try {
          let value = JSON.parse(raw, BufferJSON.reviver);
          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }
          data[id] = value;
        } catch (err) {
          log(`clave ${type}-${id} ilegible:`, err.message);
        }
      }
      return data;
    },

    set: async (data) => {
      const upsertKeys = [];
      const upsertValues = [];
      const deleteKeys = [];
      for (const category of Object.keys(data)) {
        for (const id of Object.keys(data[category])) {
          const value = data[category][id];
          const name = `${category}-${id}`;
          if (value) {
            upsertKeys.push(name);
            upsertValues.push(JSON.stringify(value, BufferJSON.replacer));
          } else {
            deleteKeys.push(name);
          }
        }
      }
      if (!upsertKeys.length && !deleteKeys.length) return;
      await withTransaction(async (client) => {
        if (upsertKeys.length) {
          await client.query(
            `INSERT INTO whatsapp_auth (key, value)
             SELECT * FROM unnest($1::text[], $2::text[])
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
            [upsertKeys, upsertValues],
          );
        }
        if (deleteKeys.length) {
          await client.query('DELETE FROM whatsapp_auth WHERE key = ANY($1::text[])', [deleteKeys]);
        }
      });
    },
  };

  return { state: { creds, keys }, saveCreds };
}

/** Borra toda la sesión guardada (útil cuando está inválida o corrupta). */
export async function clearAuthState() {
  const res = await query('DELETE FROM whatsapp_auth');
  log(`sesión eliminada de Neon (${res.rowCount ?? 0} filas)`);
  return res.rowCount ?? 0;
}
