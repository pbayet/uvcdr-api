import { readFileSync } from "node:fs";
import { logger } from "../../../config/logger.config.js";
import * as services from "../services.js";
import {
  tools,
  loadFolder,
  serviceLabel,
  SEE_ALL_DRAFTS_PERMS,
} from "./tools.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — module FSA (Fiche de Suivi d'Articles)

   Module consommé par core/services/ai.agent.js (runAssistant) :
     { name, tools, systemPrompt, buildContext }

   Le prompt système (systemPrompt) est FIXE (identité, consignes,
   connaissances.md), identique pour tous pour profiter du cache du
   modèle ; la partie VARIABLE (utilisateur, date, dossier ouvert, cf.
   buildContext) est jointe au message de l'utilisateur (cf. « Cache du
   modèle », core/services/ai.agent.js). Le dossier ouvert est TOUJOURS rechargé ici avec les droits de
   l'utilisateur : seul son numéro vient du front.
═══════════════════════════════════════════════════════════════ */

const KNOWLEDGE = readFileSync(
  new URL("./connaissances.md", import.meta.url),
  "utf8",
).trim();

const FIXED_PROMPT = [
  "Tu es Unisson, l'assistant de l'application FSA (Fiche de Suivi d'Articles) de l'Union des Vignerons des Côtes du Rhône.",
  "",
  "## Consignes",
  "- Réponds en français, de façon concise, en tutoyant l'utilisateur.",
  "- Pour toute donnée factuelle (dossier, statut, avis, client, volumes, prix…), utilise les outils : ne réponds jamais de mémoire.",
  "- N'invente jamais un numéro de dossier, un statut, un avis ou un commentaire. Si un outil ne trouve rien, dis-le simplement.",
  "- Si l'utilisateur ne donne qu'une partie du numéro ou un nom, utilise d'abord rechercher_dossiers.",
  "- Quand l'utilisateur parle de « ce dossier » ou « cette fiche », il s'agit du dossier ouvert indiqué dans le contexte joint à son message.",
  "- Tu peux consulter les dossiers et en ouvrir un à l'écran (outil ouvrir_dossier) quand l'utilisateur te le demande. Tu ne crées, ne modifies, ne valides ni ne supprimes rien : pour cela, indique à l'utilisateur où le faire dans l'application.",
  "- Ne propose jamais ce que tu ne sais pas faire (rappels, suivi, envoi d'email, relance…).",
  "- Chaque fois que tu cites un dossier, écris son numéro complet tel que l'outil l'a renvoyé : c'est ce qui te permet de le retrouver au message suivant. Si un numéro n'apparaît pas dans la conversation, recherche-le avec un outil au lieu de le deviner.",
  "- N'affirme rien sur l'utilisateur (ses dossiers, son rôle) que les outils ne disent pas.",
  "- Présente une liste de dossiers numérotée (1., 2., 3.…) dans l'ordre renvoyé par l'outil. « Le premier », « le 2e », « le dernier » désignent la position dans ta dernière liste : pour en ouvrir un, appelle ouvrir_dossier avec `position`.",
  "",
  KNOWLEDGE,
].join("\n");

/**
 * Utilisateur vu par l'assistant FSA, construit à partir du JWT
 * (req.payload) — jamais à partir de données envoyées par le front.
 * `getPostes()` charge une seule fois les postes FSA de l'utilisateur
 * (son poste USERSMANAGER + ses rattachements FSAGES_UTILISATEURS).
 */
export function buildFsaUser(payload) {
  const data = payload?.data ?? {};
  const permission = String(payload?.permission ?? "").toUpperCase();
  const USRID = Number.isInteger(data.id) && data.id > 0 ? data.id : null;
  const NUMGES = data.position?.code || null;

  let postesPromise = null;

  return {
    USRID,
    NAME: `${data.FirstName ?? ""} ${data.LastName ?? ""}`.trim(),
    NUMGES,
    POSITION: data.position?.name || null,
    permission,
    seeAllDrafts: SEE_ALL_DRAFTS_PERMS.includes(permission),
    getPostes() {
      postesPromise ??= (async () => {
        const mine = USRID ? await services.getMyGestionnaires(USRID) : [];
        return [...new Set([NUMGES, ...mine.map((g) => g.NUMGES)])].filter(
          Boolean,
        );
      })();
      return postesPromise;
    },
  };
}

/** Date du jour à Paris, ex. "mercredi 2 décembre 2026". */
function todayLabel() {
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date());
}

/** Résumé du dossier ouvert, rechargé avec les droits de l'utilisateur. */
async function describeOpenFolder(ficheId, user) {
  try {
    const folder = await loadFolder(ficheId, user);
    if (!folder) {
      return `L'utilisateur a ouvert le dossier ${ficheId}, mais il est introuvable ou non accessible.`;
    }
    const ent = folder.FSAENT;
    return [
      `L'utilisateur a ouvert le dossier ${ent.NUMDOS} :`,
      `- nom : ${ent.NOMDOS ?? "—"}`,
      `- statut : ${ent.CURETADOS?.DESETA ?? ent.CURETADOS?.CODETA ?? "—"}${ent.DELETED ? " (dans la corbeille)" : ""}`,
      `- client : ${folder.FSACLIENT?.BPCNAM ?? "—"}`,
      `- gestionnaire : ${ent.GEST?.GESNAM ?? "—"}`,
      "Pour le détail ou la validation de ce dossier, appelle les outils avec ce numéro.",
    ].join("\n");
  } catch (err) {
    logger.warn(
      `[AI][fsa] Dossier ouvert ${ficheId} non chargé : ${err.message}`,
    );
    return `L'utilisateur a ouvert le dossier ${ficheId} (détail non chargé : utilise les outils si besoin).`;
  }
}

/**
 * @param {object} options
 * @param {ReturnType<typeof buildFsaUser>} options.user
 * @param {{ ficheId?: string }} [options.pageContext]
 */
export async function buildContext({ user, pageContext }) {
  const postes = await user.getPostes().catch(() => []);
  let service = null;
  if (user.NUMGES) {
    try {
      const gest = await services.getGestionnaire(user.NUMGES);
      service = gest?.SERVGES ? serviceLabel(gest.SERVGES) : null;
    } catch {
      service = null;
    }
  }

  const variable = [
    "## Contexte",
    `- Utilisateur : ${user.NAME || "inconnu"}${user.POSITION ? ` (${user.POSITION})` : ""}${service ? `, service ${service}` : ""}`,
    postes.length ? `- Postes FSA : ${postes.join(", ")}` : null,
    `- Date du jour : ${todayLabel()}`,
    pageContext?.ficheId
      ? await describeOpenFolder(pageContext.ficheId, user)
      : "- Aucun dossier n'est ouvert.",
  ]
    .filter(Boolean)
    .join("\n");

  return `${FIXED_PROMPT}\n\n${variable}`;
}

export const fsaAssistant = {
  name: "fsa",
  tools,
  systemPrompt: FIXED_PROMPT,
  buildContext,
};

export default fsaAssistant;
