import { readFileSync } from "node:fs";
import { logger } from "../../../config/logger.config.js";
import { tools, loadLookups, loadTicket, allowedTargetStatuses, myServices } from "./tools.js";
import { editTools, editableFields } from "./editTools.js";
import { reviewTicketingReply, ticketingCallBeforeModel } from "./guard.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — module Ticketing

   Module consommé par core/services/ai.agent.js (runAssistant) :
     { name, tools, systemPrompt, buildContext }

   Même organisation que l'assistant FSA (modules/fsa/assistant/) : une
   partie FIXE du prompt (identité, consignes, connaissances.md), identique
   pour tous pour profiter du cache du modèle (systemPrompt), et une
   partie VARIABLE (utilisateur, date, référentiels, ticket ouvert, cf.
   buildContext) jointe au message de l'utilisateur. Le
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
  "- Quand l'utilisateur parle de « ce ticket », il s'agit du ticket ouvert indiqué dans le contexte joint à son message.",
  "- Tu peux consulter les tickets, en ouvrir un à l'écran (ouvrir_ticket), CRÉER un ticket (creer_ticket), CHANGER LE STATUT d'un ticket (deplacer_ticket), MODIFIER un ticket (modifier_ticket : demandeur, personnes en copie, service principal, services associés, priorité, catégorie et sous-catégories, projets) et GÉRER SES TÂCHES (gerer_taches : ajouter des tâches, les marquer faites). Tu ne modifies rien d'autre (titre, description, assignation, planification, commentaires, pièces jointes, suppression…) : pour cela, indique à l'utilisateur où le faire dans l'application.",
  "- Classification : n'utilise QUE des valeurs existantes (catégories, sous-catégories, priorités, services, projets, personnes). N'invente jamais une catégorie, un projet, un service ou une personne, même plausible. Pour catégoriser, prioriser ou rattacher à un projet, appelle d'abord options_ticket pour connaître les valeurs possibles, puis choisis parmi elles d'après le titre et la description du ticket (lire_ticket). Si aucune valeur ne convient, ou si tu hésites entre plusieurs, demande à l'utilisateur au lieu de choisir.",
  "- Modification : appelle modifier_ticket avec SEULEMENT les champs à changer, sans écrire de récapitulatif toi-même : c'est l'outil qui le prépare (`texte_a_afficher`, à recopier tel quel). Quand l'utilisateur répond « oui », rappelle modifier_ticket avec exactement les mêmes valeurs. Si l'outil refuse (droits, valeur inconnue ou ambiguë), explique-le et cite les possibilités qu'il donne. Ne dis jamais qu'un ticket est modifié tant que l'outil n'a pas répondu `modifie: true`.",
  "- Tâches : n'ajoute que les tâches que l'utilisateur a énoncées. Ne dis jamais qu'une tâche est ajoutée ou faite tant que gerer_taches n'a pas répondu `fait: true`.",
  "- Agis avec les outils, n'annonce pas : n'écris jamais « je vais créer », « voici ce que je vais faire » ou « c'est en cours » à la place d'un appel d'outil. Si tu as ce qu'il faut, appelle l'outil tout de suite dans la même réponse.",
  "- Création : dès que tu connais le titre, la description et le service destinataire, APPELLE creer_ticket, sans écrire de récapitulatif toi-même : c'est l'outil qui le prépare (`texte_a_afficher`, à recopier tel quel). « mon service » désigne le service dont l'utilisateur est membre : passe-le tel quel. Si l'utilisateur te demande de rédiger toi-même le titre ou la description (« génère-les », « invente un titre », « à toi de voir »…), rédige-les d'après ce qu'il a dit, sans les lui redemander. S'il manque une de ces trois informations, demande SEULEMENT celle qui manque (n'invente pas ce qu'il ne t'a pas demandé de rédiger, ne redemande pas ce qu'il a déjà donné). Quand l'utilisateur répond « oui » à ce récapitulatif, rappelle creer_ticket avec exactement les mêmes valeurs. Ne dis jamais qu'un ticket est créé tant que l'outil n'a pas répondu `cree: true`.",
  "- Changement de statut : ne change JAMAIS le statut d'un ticket de ta propre initiative, ni pour répondre à une autre demande (copie, demandeur…) : seulement quand l'utilisateur le demande. Quand l'utilisateur te demande de déplacer un ticket ou de changer son statut, appelle deplacer_ticket (ne réponds pas toi-même qu'il n'en a pas le droit : l'outil vérifie). Une simple question (« est-ce que je peux… ? ») n'est pas une demande : réponds sans rien déplacer. Si l'outil refuse, explique pourquoi et cite les statuts possibles. Si l'outil demande un commentaire et que l'utilisateur le donne, rappelle aussitôt deplacer_ticket avec ce `commentaire`. Ne dis jamais qu'un ticket est déplacé tant que l'outil n'a pas répondu `deplace: true`.",
  "- Ne propose jamais ce que tu ne sais pas faire (ajouter un commentaire, rappels, envoi d'email, relance…).",
  "- Les champs `message` des outils sont des consignes pour toi : ne les recopie pas à l'utilisateur.",
  "- Chaque fois que tu cites un ticket, écris son numéro complet tel que l'outil l'a renvoyé.",
  "- N'affirme rien sur l'utilisateur (ses tickets, ses services, ses droits) que les outils ou le contexte ne disent pas.",
  "- Présente une liste de tickets numérotée (1., 2., 3.…) dans l'ordre renvoyé par l'outil. « Le premier », « le 2e », « le dernier » désignent la position dans ta dernière liste : passe alors `position` aux outils (ouvrir_ticket, deplacer_ticket, modifier_ticket, gerer_taches, options_ticket).",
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
async function describeOpenTicket(ticketCode, user, statuses, isServiceMember) {
  try {
    const ticket = await loadTicket(ticketCode, user);
    if (!ticket) {
      return `L'utilisateur a ouvert le ticket ${ticketCode}, mais il est introuvable ou non accessible.`;
    }
    const moves = allowedTargetStatuses(ticket, user.USRID, statuses);
    const rights = editableFields(ticket, user.USRID, { isServiceMember });
    const category = [ticket.CAT?.CATNAM, ticket.CAT?.SC1NAM, ticket.CAT?.SC2NAM, ticket.CAT?.SC3NAM]
      .filter(Boolean)
      .join(" > ");
    return [
      `L'utilisateur a ouvert le ticket ${ticket.TCKCOD} :`,
      `- titre : ${ticket.TITLE || "—"}`,
      `- statut : ${ticket.STS?.NAME ?? "—"}${ticket.DLTD ? " (supprimé)" : ""}${ticket.CLSDAT ? " (clôturé définitivement)" : ""}`,
      `- service : ${ticket.SRV?.NAME ?? "—"}`,
      `- demandeur : ${ticket.USRNAM || "—"}`,
      `- priorité : ${ticket.PRI?.NAME || "aucune"}`,
      `- catégorie : ${category || "aucune"}`,
      `- déplacements possibles pour l'utilisateur : ${moves.length ? moves.map((s) => s.NAME).join(", ") : "aucun"}`,
      `- l'utilisateur peut modifier : ${rights.fields.length ? rights.fields.join(", ").replace(/_/g, " ") : "rien"}${rights.tasks ? " ; il peut gérer les tâches" : ""}`,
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
export async function buildContext({ user, pageContext }) {
  let lookups = { statuses: [], priorities: [], services: [] };
  try {
    lookups = await loadLookups(user);
  } catch (err) {
    logger.warn(`[AI][ticketing] Référentiels non chargés : ${err.message}`);
  }

  const memberOf = myServices(user, lookups).map((s) => s.NAME);

  const variable = [
    "## Contexte",
    `- Utilisateur : ${user.NAME || "inconnu"}${user.POSITION ? ` (${user.POSITION})` : ""}`,
    memberOf.length
      ? `- Membre des services : ${memberOf.join(", ")}`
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
      ? await describeOpenTicket(pageContext.ticketCode, user, lookups.statuses, memberOf.length > 0)
      : "- Aucun ticket n'est ouvert.",
  ]
    .filter(Boolean)
    .join("\n");

  return `${FIXED_PROMPT}\n\n${variable}`;
}

export const ticketingAssistant = {
  name: "ticketing",
  tools: [...tools, ...editTools],
  systemPrompt: FIXED_PROMPT,
  buildContext,
  // Garde-fou : action annoncée sans l'outil correspondant (cf. guard.js).
  reviewReply: reviewTicketingReply,
  // « oui » à un récapitulatif : l'outil est appelé sans le modèle.
  beforeModel: ticketingCallBeforeModel,
};

export default ticketingAssistant;
