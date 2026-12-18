import { z } from "zod";
import * as services from "./services.js";
import {
  clientIp,
  resolvePoste,
  isJournalReader,
  isTrustedRelay,
  lookupAdUser,
} from "./utils.js";
import * as requestUtils from "../../core/utils/request.utils.js";
import { logger } from "../../config/logger.config.js";

/* ─────────────────────────────────────────────
   CROISSANTAGE — Controllers
   - RELAIS : enregistrer.ashx (application IIS /croissantage, authentification
     Windows) transmet le compte Windows, l'IP et le navigateur du poste,
     avec la clé partagée CROISSANTAGE_RELAY_KEY. L'API complète avec le nom
     du poste (DNS inverse), l'email et le nom (AD).
   - PUBLIC : même enregistrement sans compte Windows (page appelant l'API
     directement, sans relais).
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
  USER: z.string().trim().min(1).max(254).optional(),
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

/** POST /relay/events — appelé par enregistrer.ashx (serveur IIS), jamais par un navigateur. */
const relaySchema = z.object({
  IPADDR: z.string().trim().max(45).optional(),
  USRWIN: z.string().trim().max(128).optional(),
  USRAGT: z.string().trim().max(512).optional(),
});

export async function createRelayEvent(req) {
  if (!isTrustedRelay(req)) throw new Error("ACCESS_DENIED_WO_LOGOUT");

  const body = relaySchema.parse(req.body || {});
  const IPADDR = (body.IPADDR || "").replace(/^::ffff:/, "") || null;
  const USRWIN = body.USRWIN || null;
  const USRAGT = body.USRAGT || null;

  const [{ POSTE, DNSNAM }, { USREMAIL, USRNAM }] = await Promise.all([
    resolvePoste(IPADDR),
    lookupAdUser(USRWIN),
  ]);

  const saved = await services.createEvent(
    { POSTE, DNSNAM, IPADDR, USRAGT, USRWIN, USREMAIL, USRNAM },
    { dedupMinutes: DEDUP_MINUTES },
  );

  if (!saved.duplicate) {
    logger.info(
      `[CROISSANTAGE] Poste ${POSTE || "(inconnu)"} | IP ${IPADDR} | ${USRWIN || "compte inconnu"} | EVTID ${saved.EVTID}`,
    );
  }

  return { ...saved, POSTE, DNSNAM, IPADDR, USRWIN, USREMAIL, USRNAM };
}

/* -------------------------------------------------------------------------- */
/*                                   JOURNAL                                  */
/* -------------------------------------------------------------------------- */

/** GET /events ?FROM&TO&POSTE&LIMIT */
export async function getEvents(req) {
  assertJournalReader(req);
  return services.getEvents(await params(req, journalSchema));
}

/** GET /stats ?FROM&TO — synthèse par poste et par utilisateur. */
export async function getStats(req) {
  assertJournalReader(req);
  const { FROM, TO } = await params(req, journalSchema);
  const [byPoste, byUser] = await Promise.all([
    services.getStatsByPoste({ FROM, TO }),
    services.getStatsByUser({ FROM, TO }),
  ]);
  return { byPoste, byUser };
}
