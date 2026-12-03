import { readFileSync } from "node:fs";
import { logger } from "../../../config/logger.config.js";
import { tools, loadLookups, loadTicket, allowedTargetStatuses } from "./tools.js";
import { reviewTicketingReply } from "./guard.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — module Ticketing

   Module consommé par core/services/ai.agent.js (runAssistant) :
     { name, tools, buildSystemPrompt }

   Même organisation que l'assistant FSA (modules/fsa/assistant/) : une
   partie FIXE du prompt (identité, consignes, connaissances.md), identique
   d'une requête à l'autre pour profiter du cache du modèle, suivie d'une
   partie VARIABLE (utilisateur, date, référentiels, ticket ouvert). Le
   ticket ouvert est TOUJOURS rechargé ici avec les droits de
   l'utilisateur : seul son numéro vient du front.
═══════════════════════════════════════════════════════════════ */

const KNOWLEDGE = readFileSync(
  new URL("./connaissances.md", import.meta.url),
  "utf8",
).trim();

const FIXED_PROMPT = [
  "Tu es Unisson, l'assistant de l'application Ticketing de l'Union des Vignerons des Côtes du Rhône.",
  "",
  "## Consignes",
  "- Réponds en français, de façon concise, en tutoyant l'utilisateur.",
  "- Pour toute donnée factuelle (ticket, statut, commentaire, personne, service…), utilise les outils : ne réponds jamais de mémoire.",
  "- N'invente jamais un numéro de ticket, un statut ou un commentaire. Si un outil ne trouve rien, dis-le simplement.",
  "- Si l'utilisateur ne donne qu'une partie du numéro, un titre ou un nom, utilise d'abord rechercher_tickets.",
  "- Quand l'utilisateur parle de « ce ticket », il s'agit du ticket ouvert indiqué plus bas.",
  "- Tu peux consulter les tickets, en ouvrir un à l'écran (ouvrir_ticket), CRÉER un nouveau ticket (creer_ticket) et CHANGER LE STATUT d'un ticket (deplacer_ticket). Tu ne modifies rien d'autre (titre, description, priorité, assignation, commentaires, suppression…) : pour cela, indique à l'utilisateur où le faire dans l'application.",
  "- Agis avec les outils, n'annonce pas : n'écris jamais « je vais créer », « voici ce que je vais faire » ou « c'est en cours » à la place d'un appel d'outil. Si tu as ce qu'il faut, appelle l'outil tout de suite dans la même réponse.",
  "- Création : dès que tu connais le titre, la description et le service destinataire, APPELLE creer_ticket, sans écrire de récapitulatif toi-même : c'est l'outil qui le prépare (`texte_a_afficher`, à recopier tel quel). S'il manque une de ces trois informations, demande-la (n'invente rien). Quand l'utilisateur répond « oui » à ce récapitulatif, rappelle creer_ticket avec exactement les mêmes valeurs. Ne dis jamais qu'un ticket est créé tant que l'outil n'a pas répondu `cree: true`.",
  "- Changement de statut : quand l'utilisateur te demande de déplacer un ticket ou de changer son statut, appelle deplacer_ticket (ne réponds pas toi-même qu'il n'en a pas le droit : l'outil vérifie). Une simple question (« est-ce que je peux… ? ») n'est pas une demande : réponds sans rien déplacer. Si l'outil refuse, explique pourquoi et cite les statuts possibles. Si l'outil demande un commentaire et que l'utilisateur le donne, rappelle aussitôt deplacer_ticket avec ce `commentaire`. Ne dis jamais qu'un ticket est déplacé tant que l'outil n'a pas répondu `deplace: true`.",
  "- Ne propose jamais ce que tu ne sais pas faire (ajouter un commentaire, rappels, envoi d'email, relance…).",
  "- Les champs `message` des outils sont des consignes pour toi : ne les recopie pas à l'utilisateur.",
  "- Chaque fois que tu cites un ticket, écris son numéro complet tel que l'outil l'a renvoyé.",
  "- N'affirme rien sur l'utilisateur (ses tickets, ses services, ses droits) que les outils ou le contexte ne disent pas.",
  "- Présente une liste de tickets numérotée (1., 2., 3.…) dans l'ordre renvoyé par l'outil. « Le premier », « le 2e », « le dernier » désignent la position dans ta dernière liste : passe alors `position` aux outils ouvrir_ticket ou deplacer_ticket.",
  "",
  KNOWLEDGE,
].join("\n");

/**
 * Utilisateur vu par l'assistant Ticketing, construit à partir du JWT
 * (req.payload) — jamais à partir de données envoyées par le front. Les
 * chargements (tickets, référentiels) sont mémorisés le temps de la
 * requête dans `cache` (cf. tools.js).
 */
export function buildTicketingUser(payload) {
  const data = payload?.data ?? {};
  const USRID = Number.isInteger(data.id) && data.id > 0 ? data.id : null;
  return {
    USRID,
    NAME: `${data.FirstName ?? ""} ${data.LastName ?? ""}`.trim(),
    POSITION: data.position?.name || null,
    permission: String(payload?.permission ?? "").toUpperCase(),
    cache: new Map(),
  };
}

/** Date du jour à Paris, ex. "jeudi 3 décembre 2026". */
function todayLabel() {
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date());
}

/** Résumé du ticket ouvert, rechargé avec les droits de l'utilisateur. */
async function describeOpenTicket(ticketCode, user, statuses) {
  try {
    const ticket = await loadTicket(ticketCode, user);
    if (!ticket) {
      return `L'utilisateur a ouvert le ticket ${ticketCode}, mais il est introuvable ou non accessible.`;
    }
    const moves = allowedTargetStatuses(ticket, user.USRID, statuses);
    return [
      `L'utilisateur a ouvert le ticket ${ticket.TCKCOD} :`,
      `- titre : ${ticket.TITLE || "—"}`,
      `- statut : ${ticket.STS?.NAME ?? "—"}${ticket.DLTD ? " (supprimé)" : ""}${ticket.CLSDAT ? " (clôturé définitivement)" : ""}`,
      `- service : ${ticket.SRV?.NAME ?? "—"}`,
      `- demandeur : ${ticket.USRNAM || "—"}`,
      `- déplacements possibles pour l'utilisateur : ${moves.length ? moves.map((s) => s.NAME).join(", ") : "aucun"}`,
      "Pour le détail de ce ticket, appelle lire_ticket avec ce numéro.",
    ].join("\n");
  } catch (err) {
    logger.warn(
      `[AI][ticketing] Ticket ouvert ${ticketCode} non chargé : ${err.message}`,
    );
    return `L'utilisateur a ouvert le ticket ${ticketCode} (détail non chargé : utilise les outils si besoin).`;
  }
}

/**
 * @param {object} options
 * @param {ReturnType<typeof buildTicketingUser>} options.user
 * @param {{ ticketCode?: string }} [options.pageContext]
 */
export async function buildSystemPrompt({ user, pageContext }) {
  let lookups = { statuses: [], priorities: [], services: [] };
  try {
    lookups = await loadLookups(user);
  } catch (err) {
    logger.warn(`[AI][ticketing] Référentiels non chargés : ${err.message}`);
  }

  const myServices = lookups.services
    .filter((s) =>
      (s.MEMBERS ?? []).some((m) => String(m.USRID) === String(user.USRID)),
    )
    .map((s) => s.NAME);

  const variable = [
    "## Contexte",
    `- Utilisateur : ${user.NAME || "inconnu"}${user.POSITION ? ` (${user.POSITION})` : ""}`,
    myServices.length
      ? `- Membre des services : ${myServices.join(", ")}`
      : "- L'utilisateur n'est membre d'aucun service : il peut créer des tickets et suivre les siens.",
    `- Date du jour : ${todayLabel()}`,
    lookups.statuses.length
      ? `- Statuts (ordre du Kanban) : ${lookups.statuses.map((s) => `${s.NAME} (${s.CODE})`).join(", ")}`
      : null,
    lookups.priorities.length
      ? `- Priorités : ${lookups.priorities.map((p) => p.NAME).join(", ")}`
      : null,
    lookups.services.length
      ? `- Services destinataires possibles : ${lookups.services.map((s) => s.NAME).join(", ")}`
      : null,
    pageContext?.ticketCode
      ? await describeOpenTicket(pageContext.ticketCode, user, lookups.statuses)
      : "- Aucun ticket n'est ouvert.",
  ]
    .filter(Boolean)
    .join("\n");

  return `${FIXED_PROMPT}\n\n${variable}`;
}

export const ticketingAssistant = {
  name: "ticketing",
  tools,
  buildSystemPrompt,
  // Garde-fou : action annoncée sans l'outil correspondant (cf. guard.js).
  reviewReply: reviewTicketingReply,
};

export default ticketingAssistant;
