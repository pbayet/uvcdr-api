import { z } from "zod";
import * as services from "./services.js";
import { clientIp, resolvePoste, isJournalReader } from "./utils.js";
import * as requestUtils from "../../core/utils/request.utils.js";
import { logger } from "../../config/logger.config.js";

/* ─────────────────────────────────────────────
   CROISSANTAGE — Controllers
   - PUBLIC : la page de sensibilisation enregistre le poste à son ouverture
     (aucune connexion : le poste « croissanté » n'est pas forcément
     connecté au portail).
   - JOURNAL : réservé aux profils gestionnaires (cf. utils.isJournalReader).
───────────────────────────────────────────── */

const DEDUP_MINUTES = Number(process.env.CROISSANTAGE_DEDUP_MINUTES) || 2;

const dateStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Format attendu : AAAA-MM-JJ")
  .optional();

const journalSchema = z.object({
  FROM: dateStr,
  TO: dateStr,
  POSTE: z.string().trim().min(1).max(64).optional(),
  LIMIT: z.coerce.number().int().min(1).max(10000).optional(),
});

async function params(req, schema) {
  return schema.parse((await requestUtils.getRequestParams(req)).params);
}

function assertJournalReader(req) {
  if (!isJournalReader(req.payload)) throw new Error("ACCESS_DENIED_WO_LOGOUT");
}

/* -------------------------------------------------------------------------- */
/*                                   PUBLIC                                   */
/* -------------------------------------------------------------------------- */

/** POST /public/events — enregistre le poste qui a ouvert la page. */
export async function createEvent(req) {
  const IPADDR = clientIp(req);
  const { POSTE, DNSNAM } = await resolvePoste(IPADDR);
  const USRAGT = String(req.headers["user-agent"] || "").slice(0, 512) || null;

  const saved = await services.createEvent(
    { POSTE, DNSNAM, IPADDR, USRAGT },
    { dedupMinutes: DEDUP_MINUTES },
  );

  if (!saved.duplicate) {
    logger.info(`[CROISSANTAGE] Poste ${POSTE || "(inconnu)"} | IP ${IPADDR} | EVTID ${saved.EVTID}`);
  }

  return { ...saved, POSTE, DNSNAM, IPADDR };
}

/* -------------------------------------------------------------------------- */
/*                                   JOURNAL                                  */
/* -------------------------------------------------------------------------- */

/** GET /events ?FROM&TO&POSTE&LIMIT */
export async function getEvents(req) {
  assertJournalReader(req);
  return services.getEvents(await params(req, journalSchema));
}

/** GET /stats ?FROM&TO */
export async function getStats(req) {
  assertJournalReader(req);
  const { FROM, TO } = await params(req, journalSchema);
  return services.getStatsByPoste({ FROM, TO });
}
