import { looseText, isAffirmative } from "./tools.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant Ticketing — garde-fou des réponses (reviewReply, cf.
   core/services/ai.agent.js)

   Le modèle (8B) annonce parfois une action au lieu d'appeler l'outil :
   « le ticket a été créé, numéro DEV/2026/0001 » sans aucun appel à
   creer_ticket, récapitulatif écrit à la main, « oui » de l'utilisateur
   resté sans création… Ce contrôle, déterministe, compare la réponse aux
   outils RÉELLEMENT exécutés pendant la requête :
   - action annoncée mais non faite → relance du modèle avec une consigne,
     puis, si elle échoue, réponse honnête à la place ;
   - récapitulatif de création écrit sans l'outil, ou confirmation de
     l'utilisateur restée sans appel → relance du modèle.
═══════════════════════════════════════════════════════════════ */

/** Réponse qui affirme qu'un ticket a été créé. */
const CLAIMS_CREATED =
  /\b(a ete|est|bien|vient d etre) (bien )?cree\b|\bcree avec succes\b|\bticket (a ete )?cree\b|\bj ai (bien )?cree\b|\bc est cree\b|\ben cours de creation\b|\bcreation (est )?(effectuee|terminee|reussie)\b/;

/** Récapitulatif de création (formule dédiée, ou titre + service + « oui »). */
function looksLikeRecap(text) {
  return (
    /\brecapitulatif\b|\bje vais (le |te )?creer\b|\bje le cree\b/.test(text) ||
    (/\btitre\b/.test(text) && /\bservice\b/.test(text) && /\boui\b/.test(text))
  );
}

/** Réponse qui affirme qu'un statut a été changé. */
const CLAIMS_MOVED =
  /\b(est|a ete) (maintenant |desormais |bien )*(passe|deplace|mis|remis) (en|au|a|dans)\b|\bpasse de .+ a\b|\bstatut (a ete |est )?(bien )?(change|modifie|mis a jour)\b/;

/** Demande (impérative) de changement de statut. */
const MOVE_REQUEST =
  /^(stp |merci de |peux tu |tu peux )?(passe|passer|mets|met|mettre|deplace|deplacer|bascule|basculer|cloture|cloturer|clos|ferme|fermer|annule|annuler|remets|remettre)\b|\b(tu peux|peux tu)( le| la)? (passer|mettre|deplacer|basculer|cloturer|fermer|annuler|remettre)\b/;

/** Demande de création d'un ticket. */
const CREATE_REQUEST =
  /\b(cree|creer|creez|ouvre|ouvrir|fais|faire|saisis|saisir)( moi| nous)? (un|une) (nouveau )?(ticket|demande)\b|\bnouveau ticket\b/;

/** Numéro de ticket cité dans un texte (TCK/261203/00001). */
const TCKCOD = /[A-Za-z0-9_-]+\/\d{4,8}\/\d{3,6}/;

/** Statut cible d'une demande, par mots-clés (texte déjà « loose »). */
const TARGET_STATUS = [
  [/\battente\b/, "En attente"],
  [/\ben cours\b/, "En cours"],
  [/\bresolu\b/, "Résolu"],
  [/\bclotur|\bclos\b|\bferme/, "Clôturé"],
  [/\bannul/, "Annulé"],
  [/\bnouveau\b/, "Nouveau"],
];

function targetStatus(text) {
  return TARGET_STATUS.find(([re]) => re.test(text))?.[1];
}

/** Mots sans information sur QUEL ticket est visé. */
const FILLER =
  /\b(stp|svp|merci|de|peux|tu|vous|pouvez|le|la|l|les|ce|cet|ca|mon|ma|moi|ticket|dossier|demande|en|au|a|statut|colonne|maintenant|directement|passe|passer|mets|met|mettre|deplace|deplacer|bascule|basculer|cloture|cloturer|clos|ferme|fermer|annule|annuler|remets|remettre|attente|cours|resolu|nouveau)\b/g;

function designatesCurrent(text) {
  return text.replace(FILLER, " ").trim() === "";
}

/** Dernier numéro de ticket cité dans la conversation (avant ce message). */
function lastCitedTicket(messages = []) {
  return messages
    .slice(0, -1)
    .reverse()
    .map((m) => String(m.content ?? "").match(TCKCOD)?.[0])
    .find(Boolean);
}

/**
 * Relit le récapitulatif de creer_ticket (texte_a_afficher, éventuellement
 * remis en forme : gras, puces) pour en retrouver les valeurs.
 */
export function parseCreationRecap(reply) {
  const text = String(reply ?? "").replace(/\*+/g, "");
  const field = (label) =>
    text.match(new RegExp(`^\\s*[-•]?\\s*${label}\\s*:\\s*(.+)$`, "im"))?.[1]?.trim();
  const titre = field("Titre")?.replace(/^[«"“]\s*|\s*[»"”]$/g, "");
  const service = field("Service");
  const description = field("Description");
  const priorite = field("Priorit[ée]");
  if (!titre || !service || !description) return null;
  return { titre, description, service, ...(priorite ? { priorite } : {}) };
}

const CREATE_FALLBACK =
  "Je n'ai pas créé le ticket. Redis-moi le titre, la description et le service destinataire, et je te prépare le récapitulatif à confirmer.";
const MOVE_FALLBACK =
  "Je n'ai pas changé le statut du ticket. Redis-moi quel ticket et quel statut, et je m'en occupe.";

function lastByRole(messages, role) {
  return [...(messages ?? [])].reverse().find((m) => m.role === role)?.content;
}

/**
 * @param {object} options
 * @param {string} options.content Réponse proposée par le modèle.
 * @param {{ name: string, result: any }[]} options.executed Outils exécutés.
 * @param {{ role: string, content: string }[]} options.messages Conversation
 *   reçue du front (dernier message = question de l'utilisateur).
 */
export function reviewTicketingReply({
  content,
  executed = [],
  messages = [],
  pageContext,
}) {
  const text = looseText(content).toLowerCase();
  const ran = (name) => executed.filter((e) => e.name === name);

  const created = ran("creer_ticket").some((e) => e.result?.cree);
  const createCalled = ran("creer_ticket").length > 0;
  const moved = ran("deplacer_ticket").some((e) => e.result?.deplace);

  // Déplacement réel mais réponse qui ne le dit pas (le modèle part
  // parfois sur autre chose) : phrase factuelle à la place.
  const lastMove = ran("deplacer_ticket").findLast((e) => e.result?.deplace)?.result;
  if (lastMove?.nouveau_statut && !text.includes(looseText(lastMove.nouveau_statut).toLowerCase())) {
    return {
      replace: `Le ticket **${lastMove.numero}** est passé ${
        lastMove.ancien_statut ? `de « ${lastMove.ancien_statut} » ` : ""
      }à « ${lastMove.nouveau_statut} ».`,
    };
  }

  if (!created && CLAIMS_CREATED.test(text)) {
    return {
      retry:
        "ATTENTION : aucun ticket n'a été créé pendant cette réponse (creer_ticket n'a pas été appelé ou n'a rien créé). N'invente jamais un numéro de ticket. Si l'utilisateur a confirmé un récapitulatif, appelle MAINTENANT creer_ticket avec exactement les mêmes titre, description et service. Sinon, réponds sans prétendre avoir créé quoi que ce soit.",
      fallback: CREATE_FALLBACK,
    };
  }

  if (!moved && CLAIMS_MOVED.test(text)) {
    return {
      retry:
        "ATTENTION : aucun statut n'a été changé pendant cette réponse (deplacer_ticket n'a pas été appelé ou n'a rien déplacé). Si l'utilisateur a demandé ce changement, appelle MAINTENANT deplacer_ticket. Sinon, réponds sans prétendre l'avoir fait.",
      fallback: MOVE_FALLBACK,
    };
  }

  // Récapitulatif à confirmer renvoyé par l'outil : affiché tel quel (le
  // modèle le résume ou le déforme parfois, et le « oui » qui suit doit
  // retrouver ces valeurs exactes).
  const pending = ran("creer_ticket").at(-1)?.result;
  if (!created && pending?.a_confirmer && pending.texte_a_afficher) {
    return { replace: pending.texte_a_afficher };
  }

  // « oui » de l'utilisateur à un récapitulatif de création, sans appel.
  const previousReply = looseText(lastByRole(messages, "assistant")).toLowerCase();
  if (
    !createCalled &&
    isAffirmative(lastByRole(messages, "user")) &&
    looksLikeRecap(previousReply)
  ) {
    // Valeurs relues dans le récapitulatif : le serveur appelle l'outil.
    const args = parseCreationRecap(lastByRole(messages, "assistant"));
    if (args) return { call: { name: "creer_ticket", args }, fallback: CREATE_FALLBACK };
    return {
      retry:
        "L'utilisateur vient de confirmer le récapitulatif de création : appelle MAINTENANT creer_ticket avec exactement les titre, description et service de ce récapitulatif.",
      fallback: CREATE_FALLBACK,
    };
  }

  // Récapitulatif rédigé à la main : on veut celui de l'outil.
  if (!createCalled && looksLikeRecap(text)) {
    return {
      retry:
        "N'écris pas le récapitulatif toi-même : appelle creer_ticket avec le titre, la description et le service ; l'outil renvoie le texte à afficher (texte_a_afficher). S'il manque une de ces informations, demande-la simplement.",
    };
  }

  // Demande de création restée sans appel à creer_ticket (réponse vide de
  // sens ou récapitulatif oublié) : on relance, sauf si le modèle demande
  // une information manquante.
  const userAsk = looseText(lastByRole(messages, "user")).toLowerCase();
  if (
    !createCalled &&
    CREATE_REQUEST.test(userAsk) &&
    !/\?\s*$/.test(String(content ?? "").trim())
  ) {
    return {
      fallback:
        "Pour créer le ticket, donne-moi un titre court, la description du problème et le service destinataire.",
      retry:
        "L'utilisateur demande de créer un ticket : appelle MAINTENANT creer_ticket avec un titre court, la description et le service qu'il a donnés (l'outil ne crée rien sans sa confirmation et renvoie texte_a_afficher à recopier). S'il manque le service ou la description, pose seulement la question.",
    };
  }

  // Demande de changement de statut restée sans appel à deplacer_ticket
  // (le modèle refuse ou répond de lui-même, parfois à tort) : c'est
  // l'outil qui vérifie les droits et exécute.
  const moveCalled = ran("deplacer_ticket").length > 0;
  const userText = looseText(lastByRole(messages, "user")).toLowerCase();
  if (!moveCalled && MOVE_REQUEST.test(userText)) {
    // Ticket et statut explicites : le serveur appelle l'outil (qui
    // vérifie les droits) ; sinon on relance le modèle.
    // Sans numéro, une demande qui ne contient rien d'autre que le verbe,
    // le statut et des mots vides (« mets-le en attente », « passe ce
    // ticket en cours ») vise le ticket ouvert à l'écran, sinon le dernier
    // cité dans la conversation. Toute autre précision (« le ticket de
    // Marie », « le deuxième ») est laissée au modèle. deplacer_ticket
    // revérifie l'accès et les droits.
    const numero =
      String(lastByRole(messages, "user") ?? "").match(TCKCOD)?.[0] ??
      (designatesCurrent(userText)
        ? (pageContext?.ticketCode ?? lastCitedTicket(messages))
        : undefined);
    const statut = targetStatus(userText);
    if (numero && statut) {
      return { call: { name: "deplacer_ticket", args: { numero, statut } } };
    }
    return {
      fallback: MOVE_FALLBACK,
      retry:
        "L'utilisateur demande de changer le statut d'un ticket : appelle MAINTENANT deplacer_ticket (avec le numéro qu'il a donné, ou `position`, ou le ticket ouvert). C'est l'outil qui vérifie ses droits : ne réponds pas à sa place.",
    };
  }

  // Commentaire de mise en attente donné par l'utilisateur, sans appel.
  if (
    !moveCalled &&
    /\battente\b/.test(previousReply) &&
    /\b(commentaire|attendu|attends|precise|preciser|raison|pourquoi)\b/.test(previousReply)
  ) {
    const numero = lastCitedTicket(messages) ?? pageContext?.ticketCode;
    const commentaire = String(lastByRole(messages, "user") ?? "").trim();
    const declined = /^(non|laisse|annule|oublie|stop)\b/.test(userText);
    if (numero && commentaire && !declined) {
      return {
        call: { name: "deplacer_ticket", args: { numero, statut: "En attente", commentaire } },
      };
    }
    return {
      retry:
        "L'utilisateur vient de donner le commentaire demandé pour la mise en attente : appelle MAINTENANT deplacer_ticket avec le même ticket, le statut « En attente » et ce `commentaire`.",
    };
  }

  return null;
}
