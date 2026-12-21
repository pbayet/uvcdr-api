import { z } from "zod";
import * as services from "./services.js";
import {
  clientIp,
  resolvePoste,
  isJournalReader,
  isTrustedRelay,
  lookupAdUser,
  searchDirectory,
  resolveRecipients,
} from "./utils.js";
import * as requestUtils from "../../core/utils/request.utils.js";
import { sendTemplatedMail } from "../../core/services/mail.service.js";
import { logger } from "../../config/logger.config.js";

/* ─────────────────────────────────────────────
   CROISSANTAGE — Controllers
   - RELAIS : enregistrer.ashx (application IIS /croissantage, authentification
     Windows) transmet le compte Windows, l'IP et le navigateur du poste,
     avec la clé partagée CROISSANTAGE_RELAY_KEY. L'API complète avec le nom
     du poste (DNS inverse), l'email et le nom (AD).
   - PUBLIC : même enregistrement sans compte Windows (page appelant l'API
     directement, sans relais).
   - EMAIL CROISSANTS (relais uniquement) : depuis la page, la personne qui
     croissante choisit des collègues / groupes de l'annuaire ; l'API envoie
     au nom du compte Windows authentifié par IIS un email « c'est moi qui
     offre les croissants ». L'expéditeur n'est JAMAIS fourni par la page :
     c'est toujours le compte de la session restée ouverte. Un seul email
     par croissantage, dans les CROISSANTAGE_MAIL_WINDOW_MINUTES (30) qui
     suivent, destinataires vérifiés dans l'AD, copie à la personne.
   - JOURNAL : réservé aux profils gestionnaires (cf. utils.isJournalReader).
───────────────────────────────────────────── */

const DEDUP_MINUTES = Number(process.env.CROISSANTAGE_DEDUP_MINUTES) || 2;
const MAIL_WINDOW_MINUTES = Number(process.env.CROISSANTAGE_MAIL_WINDOW_MINUTES) || 30;
const MAIL_MAX_RECIPIENTS = Number(process.env.CROISSANTAGE_MAIL_MAX_RECIPIENTS) || 10;
const IS_PROD = process.env.NODE_ENV === "production";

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
/*                     EMAIL CROISSANTS (relais IIS uniquement)               */
/* -------------------------------------------------------------------------- */

// enregistrer.ashx ajoute toujours USRWIN / IPADDR lui-même ; ce que la page
// envoie arrive dans CLIENT, en texte JSON (jamais fusionné avec les champs
// du relais, pour qu'une page modifiée ne puisse pas imposer un autre compte).
const relayClientSchema = z.object({
  USRWIN: z.string().trim().min(1).max(128),
  IPADDR: z.string().trim().max(45).optional(),
  CLIENT: z.string().max(8192).optional(),
});

function relayRequest(req, clientSchema) {
  if (!isTrustedRelay(req)) throw new Error("ACCESS_DENIED_WO_LOGOUT");
  const relay = relayClientSchema.parse(req.body || {});
  let client;
  try {
    client = JSON.parse(relay.CLIENT || "{}");
  } catch {
    client = null;
  }
  return { ...relay, client: clientSchema.parse(client) };
}

/** POST /relay/directory — autocomplétion des destinataires { Q }. */
export async function searchRelayDirectory(req) {
  const { client } = relayRequest(req, z.object({ Q: z.string().trim().max(64) }));
  return searchDirectory(client.Q);
}

function dateHeureFr(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || "");
  return m ? `${m[3]}/${m[2]}/${m[1]} à ${m[4]}:${m[5]}` : "";
}

/** "Prénom NOM" <adresse> sans caractère qui casserait l'en-tête. */
function mailbox(name, address) {
  const clean = String(name || "").replace(/["<>\\\r\n]/g, " ").trim();
  return clean ? `"${clean}" <${address}>` : address;
}

/**
 * POST /relay/mail — { EVTID, RECIPIENTS: [email, ...] } : envoie l'email
 * « c'est moi qui offre les croissants » au nom du compte Windows du poste.
 *
 * Expéditeur (CROISSANTAGE_MAIL_FROM) :
 *   "cible"  (défaut) From = la personne croissantée. Le relais SMTP doit
 *            accepter d'envoyer avec cette adresse.
 *   "noreply"          From = "Prénom NOM" <EMAIL_FROM>, Reply-To = la personne :
 *                      même nom affiché, sans droit d'envoi particulier.
 * Hors production, tout part vers BASE_RECIPIENT_EMAIL (comme les autres modules).
 */
export async function sendCroissantsMail(req) {
  const { USRWIN, client } = relayRequest(
    req,
    z.object({
      EVTID: z.coerce.number().int().positive(),
      RECIPIENTS: z.array(z.string().trim().email().max(254)).min(1).max(MAIL_MAX_RECIPIENTS),
    }),
  );

  const devRecipient = process.env.BASE_RECIPIENT_EMAIL;
  if (!IS_PROD && !devRecipient) throw new Error("MISSING_RECIPIENT");

  const { USREMAIL, USRNAM } = await lookupAdUser(USRWIN);
  if (!USREMAIL) throw new Error("CRS_MAIL_TARGET_UNKNOWN");

  const recipients = await resolveRecipients(client.RECIPIENTS);
  const realTo = recipients.map((r) => r.EMAIL);

  const claimed = await services.claimMail({
    EVTID: client.EVTID,
    USRWIN,
    MAILTO: realTo.join(", ").slice(0, 4000),
    windowMinutes: MAIL_WINDOW_MINUTES,
  });
  if (!claimed) throw new Error("CRS_MAIL_EVENT_INVALID");

  const asTarget = String(process.env.CROISSANTAGE_MAIL_FROM || "cible").toLowerCase() !== "noreply";

  try {
    await sendTemplatedMail({
      template: "croissantage/annonce",
      to: IS_PROD ? realTo : devRecipient,
      cc: IS_PROD ? USREMAIL : undefined,
      from: mailbox(USRNAM, asTarget ? USREMAIL : process.env.EMAIL_FROM || "noreply@union-vignerons.com"),
      replyTo: asTarget ? undefined : USREMAIL,
      subject: "🥐 C'est moi qui offre les croissants !",
      data: {
        NOM: USRNAM || USREMAIL,
        POSTE: claimed.POSTE || "",
        DATE: dateHeureFr(claimed.EVTDAT),
      },
      noMailCopies: true,
    });
  } catch (err) {
    await services.releaseMail({ EVTID: client.EVTID }).catch(() => {});
    throw err;
  }

  logger.info(
    `[CROISSANTAGE] Email croissants | EVTID ${client.EVTID} | de ${USREMAIL} | à ${realTo.join(", ")}${IS_PROD ? "" : ` (redirigé vers ${devRecipient})`}`,
  );

  return { EVTID: client.EVTID, MAILDAT: claimed.MAILDAT, RECIPIENTS: recipients };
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
