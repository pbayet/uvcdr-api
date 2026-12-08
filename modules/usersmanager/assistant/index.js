import { readFileSync } from "node:fs";
import { logger } from "../../../config/logger.config.js";
import { isManager } from "../utils.js";
import { tools, describePage } from "./tools.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — module users-manager (LECTURE SEULE)

   Module consommé par core/services/ai.agent.js (runAssistant) :
     { name, tools, systemPrompt, buildContext }

   Même organisation que les assistants FSA et Ticketing : une partie FIXE
   du prompt (identité, consignes, connaissances.md), identique d'une
   requête à l'autre pour profiter du cache du modèle (systemPrompt), et
   une partie VARIABLE (utilisateur, date, fiche ouverte, cf. buildContext)
   jointe au message de l'utilisateur. La fiche ouverte est
   TOUJOURS rechargée ici avec les droits de l'utilisateur : seuls son type
   et son identifiant viennent du front.

   Contrairement au Ticketing, aucun outil n'écrit : l'assistant consulte
   et ouvre des fiches à l'écran, rien d'autre (cf. tools.js).
═══════════════════════════════════════════════════════════════ */

const KNOWLEDGE = readFileSync(
  new URL("./connaissances.md", import.meta.url),
  "utf8",
).trim();

const FIXED_PROMPT = [
  "Tu es Unisson, l'assistant de l'application users-manager (gestion des utilisateurs et des droits) de l'Union des Vignerons des Côtes du Rhône.",
  "",
  "## Consignes",
  "- Réponds en français, de façon concise, en tutoyant l'utilisateur.",
  "- Pour toute donnée factuelle (personne, service, poste, groupe, application, droit…), utilise les outils : ne réponds jamais de mémoire.",
  "- N'invente jamais une personne, un service, un groupe, une application ou un niveau de droit. Si un outil ne trouve rien, dis-le simplement.",
  "- Tu es en LECTURE SEULE : tu consultes les données et tu peux ouvrir une fiche à l'écran (ouvrir_fiche) quand l'utilisateur le demande. Tu ne crées, ne modifies, n'actives, ne désactives, ne supprimes rien et ne changes aucun droit ni mot de passe : pour cela, indique à l'utilisateur la page où le faire. Ne dis jamais qu'une modification a été faite.",
  "- Ne propose jamais ce que tu ne sais pas faire (modifier une fiche, donner un droit, envoyer un email, relancer…).",
  "- Quand l'utilisateur parle de « cette fiche », « ce service », « cet utilisateur »…, il s'agit de la fiche ouverte indiquée dans le contexte joint à son message.",
  "- Si plusieurs personnes ou éléments correspondent, cite-les et demande lequel il veut, au lieu de choisir.",
  "- Les champs `message` des outils sont des consignes pour toi : ne les recopie pas à l'utilisateur.",
  "- Quand tu cites une personne, un groupe ou une application, écris son nom complet tel que l'outil l'a renvoyé.",
  "- Respecte les droits : si un outil répond qu'une information est réservée aux gestionnaires, dis-le sans chercher à la deviner.",
  "- Présente une liste numérotée (1., 2., 3.…) dans l'ordre renvoyé par l'outil.",
  "",
  KNOWLEDGE,
].join("\n");

/**
 * Utilisateur vu par l'assistant users-manager, construit à partir du JWT
 * (req.payload) — jamais à partir de données envoyées par le front. Les
 * chargements sont mémorisés le temps de la requête dans `cache`.
 */
export function buildUsersManagerUser(payload) {
  const data = payload?.data ?? {};
  const USRID = Number.isInteger(data.id) && data.id > 0 ? data.id : null;
  return {
    USRID,
    NAME: `${data.FirstName ?? ""} ${data.LastName ?? ""}`.trim(),
    POSITION: data.position?.name || null,
    permission: String(payload?.permission ?? "").toUpperCase(),
    isManager: isManager(payload),
    cache: new Map(),
  };
}

/** Date du jour à Paris, ex. "mardi 8 décembre 2026". */
function todayLabel() {
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date());
}

async function describeOpenPage(pageContext, user) {
  try {
    const label = await describePage(pageContext, user);
    return label
      ? `- L'utilisateur a ouvert ${label}. Pour son détail, appelle l'outil correspondant avec ce nom.`
      : "- La fiche ouverte est introuvable ou non accessible à l'utilisateur.";
  } catch (err) {
    logger.warn(
      `[AI][usersmanager] Fiche ouverte ${pageContext.type} ${pageContext.id} non chargée : ${err.message}`,
    );
    return `- L'utilisateur a ouvert une fiche ${pageContext.type} (détail non chargé : utilise les outils si besoin).`;
  }
}

/**
 * @param {object} options
 * @param {ReturnType<typeof buildUsersManagerUser>} options.user
 * @param {{ type?: string, id?: number }} [options.pageContext]
 */
export async function buildContext({ user, pageContext }) {
  const variable = [
    "## Contexte",
    `- Utilisateur : ${user.NAME || "inconnu"}${user.POSITION ? ` (${user.POSITION})` : ""}`,
    user.isManager
      ? `- Il est gestionnaire de users-manager (${user.permission || "niveau gestionnaire"}) : il peut consulter tous les utilisateurs, services, groupes et applications.`
      : "- Il n'est pas gestionnaire : il peut consulter l'annuaire (coordonnées, service, poste, responsable) et SA propre fiche (droits, groupes), mais pas les droits des autres ni les services, groupes et applications.",
    `- Date du jour : ${todayLabel()}`,
    pageContext?.type && pageContext?.id
      ? await describeOpenPage(pageContext, user)
      : "- Aucune fiche n'est ouverte.",
  ].join("\n");

  return `${FIXED_PROMPT}\n\n${variable}`;
}

export const usersManagerAssistant = {
  name: "usersmanager",
  tools,
  systemPrompt: FIXED_PROMPT,
  buildContext,
};

export default usersManagerAssistant;
