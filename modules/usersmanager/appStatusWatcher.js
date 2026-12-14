import { runQuery } from "../../core/utils/db.utils.js";
import { broadcastToApps } from "../../config/websocket/wsManager.js";
import { logger } from "../../config/logger.config.js";

/**
 * Temps réel de l'état des applications (client : @uvcdr/app-shell, via
 * @uvcdr/realtime) :
 *   - app.status.changed { APPCOD, MNTCE, VERSION }  quand une application
 *     passe en maintenance ou en sort (APPLICATIONS.MNTCE), ou quand sa
 *     dernière version publiée change (V_App_Last_Version_Details, même
 *     source que GET /usersmanager/application/current/version).
 *
 * MNTCE n'a pas de route d'API et les versions sont souvent insérées par
 * script SQL : un évènement émis depuis les routes ne verrait pas ces
 * changements. Le veilleur relit donc l'état de toutes les applications à
 * intervalle régulier (une requête) et ne diffuse que les différences, aux
 * seules connexions de l'application concernée (broadcastToApps).
 *
 * Le premier passage mémorise l'état sans rien diffuser : au chargement, les
 * fronts lisent eux-mêmes MNTCE et la version.
 *
 * Intervalle : APP_STATUS_WATCH_MS (défaut 15 000 ms, `0` désactive).
 */
export const APP_STATUS_EVENT = "app.status.changed";
export const DEFAULT_INTERVAL_MS = 15_000;

/** Map<APPCOD, { MNTCE, VERSION }> — dernier état connu. */
const known = new Map();
let timer = null;
let running = false;

/** État courant de toutes les applications. */
export async function readAppStatuses() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SELECT A.APPCOD,
           A.MNTCE,
           (SELECT TOP 1 V.VNUM
              FROM V_App_Last_Version_Details AS V
             WHERE V.APPCOD = A.APPCOD
             ORDER BY V.VNUM DESC) AS VERSION
      FROM APPLICATIONS AS A
     WHERE A.APPCOD IS NOT NULL
    `,
    inputs: {},
  });
  return result.recordset ?? [];
}

const normalize = (row) => ({
  APPCOD: String(row.APPCOD).toUpperCase(),
  MNTCE: !!row.MNTCE,
  VERSION: row.VERSION == null ? "" : String(row.VERSION),
});

/**
 * Un passage : compare à l'état connu et diffuse les changements. Ne lève
 * jamais (une erreur BDD est journalisée, le passage suivant réessaie).
 * @param {{ read?: () => Promise<object[]> }} [options] source (tests)
 */
export async function checkAppStatuses({ read = readAppStatuses } = {}) {
  if (running) return;
  running = true;
  try {
    const rows = (await read()).map(normalize);
    const first = known.size === 0;
    for (const row of rows) {
      const prev = known.get(row.APPCOD);
      known.set(row.APPCOD, { MNTCE: row.MNTCE, VERSION: row.VERSION });
      if (first || !prev) continue;
      if (prev.MNTCE === row.MNTCE && prev.VERSION === row.VERSION) continue;
      try {
        broadcastToApps([row.APPCOD], { type: APP_STATUS_EVENT, payload: row });
      } catch (err) {
        logger.warn(`[WS] ${APP_STATUS_EVENT} ${row.APPCOD} non diffusé : ${err.message}`);
      }
    }
  } catch (err) {
    logger.warn(`[WS] Lecture de l'état des applications impossible : ${err.message}`);
  } finally {
    running = false;
  }
}

/** Démarre le veilleur (sans effet s'il tourne déjà ou si l'intervalle vaut 0). */
export function startAppStatusWatcher(intervalMs = Number(process.env.APP_STATUS_WATCH_MS ?? DEFAULT_INTERVAL_MS)) {
  if (timer || !(intervalMs > 0)) return;
  void checkAppStatuses();
  timer = setInterval(() => void checkAppStatuses(), intervalMs);
  timer.unref?.();
}

/** Arrête le veilleur (arrêt propre de l'API). */
export function stopAppStatusWatcher() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Réinitialise l'état (tests uniquement). */
export function _resetAppStatusWatcher() {
  stopAppStatusWatcher();
  known.clear();
  running = false;
}

