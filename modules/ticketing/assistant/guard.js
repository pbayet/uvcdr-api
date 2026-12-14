import { looseText, isAffirmative } from "./tools.js";
import { RECAP_LABELS, MODIFY_RECAP_INTRO } from "./editTools.js";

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
     l'utilisateur restée sans appel → relance du modèle ;
   - même chose pour la modification d'un ticket (modifier_ticket) et
     l'ajout de tâches (gerer_taches).
═══════════════════════════════════════════════════════════════ */

/** Réponse qui affirme qu'un ticket a été créé. */
const CLAIMS_CREATED =
  /\b(a ete|est|bien|vient d etre) (bien )?cree\b|\bcree avec succes\b|\bticket (a ete )?cree\b|\bj ai (bien )?cree\b|\bc est cree\b|\ben cours de creation\b|\bcreation (est )?(effectuee|terminee|reussie)\b/;

/**
 * Récapitulatif de création : formule dédiée (« je le crée ? », « souhaites-tu
 * que je crée ce ticket ? »), titre + service + « oui », ou champs
 * « Titre : … » et « Service : … » écrits par le modèle. `text` est le texte
 * « loose » (sans ponctuation), `raw` le texte d'origine.
 */
function looksLikeRecap(text, raw = "") {
  return (
    /\brecapitulatif\b|\bje vais (le |te )?creer\b|\b(que )?je (le |te le )?cree\b/.test(text) ||
    (/\btitre\b/.test(text) && /\bservice\b/.test(text) && /\boui\b/.test(text)) ||
    (/^\W*titre\W*:/im.test(String(raw)) && /\bservice\W*:/i.test(String(raw)))
  );
}

/** L'utilisateur demande à l'assistant de rédiger lui-même titre / description. */
const WANTS_GENERATED =
  /\b(gener|redig|invent|propos|trouv|choisi|ecri)\w* (moi |nous )?(un |une |le |la |toi meme )?(titre|description)\b|\b(titre|description)s? (toi meme|a ta guise|comme tu veux)\b|\btoi meme (le |la |les )?(titre|description)\b/;

/** Réponse qui affirme qu'un statut a été changé. */
const CLAIMS_MOVED =
  /\b(est|a ete) (maintenant |desormais |bien )*(passe|deplace|mis|remis) (en|au|a|dans)\b|\bpasse de .+ a\b|\bstatut (a ete |est )?(bien )?(change|modifie|mis a jour)\b/;

/** Réponse qui affirme qu'un ticket a été modifié (classification…). */
const CLAIMS_MODIFIED =
  /\b(?:(?:a|ont) (?:bien )?ete|est|sont|bien) (?:bien )?(modifie|modifies|mis a jour|mise a jour|categorise|classe|reclasse|priorise|rattache|associe|associes|ajoute|ajoutes|ajoutee|ajoutees|retire|retires|retiree|retirees|transfere|reaffecte)\b|\bj ai (bien )?(modifie|mis a jour|categorise|classe|ajoute|retire|rattache|associe|change)\b|\bmodification(s)? (est |sont )?(effectuee|faite|enregistree|appliquee)s?\b/;

/**
 * Réponse qui décrit l'état d'un champ comme s'il venait de changer
 * (« le statut du ticket … est maintenant Basse », « est bien en priorité
 * Basse ») : vrai seulement si un outil l'a modifié ou lu pendant la requête.
 */
const CLAIMS_STATE =
  /\b(priorite|categorie|sous categorie|statut)\b(?: \S+){0,8} est (maintenant|desormais)\b|\best (?:(?:maintenant|desormais|bien) )+(?:en |dans (?:la )?)?(priorite|categorie|sous categorie)\b|\best (maintenant|desormais) (en )?(priorite )?(basse|moyenne|haute|critique)\b/;

/** Outils de lecture : une réponse qui décrit un ticket après eux est fondée. */
const READ_TOOLS = ["lire_ticket", "rechercher_tickets", "ouvrir_ticket", "options_ticket"];

/**
 * Proposition de modification écrite par le modèle (« Je vais modifier la
 * priorité du ticket … à Basse », « Voici ce que je vais modifier pour le
 * ticket … », « Je vais appliquer la sous-catégorie … »). Texte « loose ».
 */
const MODIFY_PROPOSAL =
  /\bje vais (modifier|appliquer|attribuer|changer|definir|mettre a jour)\b|\bje fais (cette|ces) modifications?\b/;

/** Proposition de changement de statut écrite par le modèle (texte « loose »). */
const MOVE_PROPOSAL = /\bje vais (deplacer|passer|basculer|remettre) (le|ce) ticket\b/;

/**
 * Action annoncée pour plus tard, sans question à l'utilisateur (« Un
 * instant. », « Je m'en occupe », « Je vais vérifier… ») : rien ne se passe
 * ensuite, l'utilisateur attend pour rien. Texte « loose ».
 */
const PROMISES_ACTION =
  /\b(un instant|je m en occupe|je procede|je reviens vers toi|je vais (d abord )?(verifier|chercher|regarder|rechercher|consulter|creer|modifier|appliquer|deplacer|ajouter|lancer))\b/;

/** Réponse courte qui refuse le commentaire proposé (« non », « sans commentaire »). */
const NO_COMMENT =
  /^(non|nan|sans|snas|sns|pas de|pas besoin|aucun|rien)\b/;

/** Réponse qui annule ou change le changement de statut proposé. */
const MOVE_CANCEL =
  /\b(plutot|annule|annuler|stop|laisse|oublie|attends|finalement|ne (le |la )?(deplace|passe|bouge) pas)\b/;

/** Réponse qui parle de tâches ajoutées ou faites. */
const MENTIONS_TASKS = /\btaches?\b/;

/** La demande porte sur une modification (pas un changement de statut). */
const EDIT_TOPIC =
  /\b(copie|cc|priorite|prioritaire|categorie|categoriser|categorise|sous categorie|classification|classer|classe|projet|projets|service|services|demandeur|tache|taches)\b/;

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
  /\b(stp|svp|s|il|te|vous|plait|please|merci|de|peux|tu|vous|pouvez|le|la|l|les|ce|cet|ca|mon|ma|moi|ticket|dossier|demande|en|au|a|statut|colonne|maintenant|directement|passe|passer|mets|met|mettre|deplace|deplacer|bascule|basculer|cloture|cloturer|clos|ferme|fermer|annule|annuler|remets|remettre|attente|cours|resolu|nouveau)\b/g;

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

/** Question posée par l'assistant (ou le garde-fou) pour compléter une création. */
const CREATE_ASK = /\bpour creer (le|ce|un) ticket\b|\bil me manque\b/;

/** « même chose dans la description », « description : pareil »… */
const SAME_DESCRIPTION =
  /\bm[eê]me chose (dans|pour|en) (la )?description\b|\bdescription\s*(:|=)?\s*(pareil|idem|la m[eê]me( chose)?|m[eê]me chose)\b/i;

/**
 * Valeurs d'une demande de création écrite par l'utilisateur sous forme de
 * champs (« titre : … description : … service : … », « objet : … »,
 * « affecte-le à mon service ») : un petit modèle redemande parfois ce qui
 * vient de lui être donné. Texte = un ou plusieurs messages de
 * l'utilisateur. Renvoie les champs trouvés (éventuellement incomplets).
 */
export function parseCreationRequest(text) {
  const raw = String(text ?? "");
  const field = (labels) =>
    raw
      .match(
        new RegExp(
          `(?:^|[\\s.,;])(?:l['’]\\s*)?(?:${labels})\\s*(?::|=|\\s+est\\s+)\\s*([^\\n.;]+)`,
          "i",
        ),
      )?.[1]
      ?.trim()
      .replace(/^[«"“]\s*|\s*[»"”]$/g, "");

  const titre = field("titre|objet|sujet");
  let description = SAME_DESCRIPTION.test(raw) ? titre : field("description|desc");
  if (description && /^(pareil|idem|la m[eê]me( chose)?|m[eê]me chose)$/i.test(description)) {
    description = titre;
  }

  let service = field("service destinataire|affectation|destinataire|service");
  if (service) service = service.replace(/^(le |au )?service\s+/i, "").trim();
  if (!service && /\b(mon|notre) service\b/i.test(raw)) service = "mon service";
  // « c'est le service informatique », « au service Maintenance »
  if (!service) {
    service = raw
      .match(/\b(?:le|au|du|pour le) service (?!destinataire\b)([\p{L}'’ -]{2,40}?)\s*(?=[,.;!?\n]|$)/iu)?.[1]
      ?.trim();
  }
  if (service && /^(mon|notre) service$/i.test(service)) service = "mon service";

  const demandeur =
    field("demandeur") ??
    raw.match(/\b(?:mets?|mettre)\s+([^,.;\n]+?)\s+(?:en|comme)\s+demandeur\b/i)?.[1]?.trim() ??
    raw.match(/\ben demandeur\s+([^,.;\n]+)/i)?.[1]?.trim();

  return Object.fromEntries(
    Object.entries({ titre, description, service, demandeur }).filter(([, val]) => val),
  );
}

/** Message qui demande seulement ce qui manque pour créer le ticket. */
function missingForCreation(found = {}) {
  const missing = [
    !found.titre && "un titre court",
    !found.description && "la description du problème",
    !found.service && "le service destinataire",
  ].filter(Boolean);
  if (!missing.length || missing.length === 3) {
    return "Pour créer le ticket, donne-moi un titre court, la description du problème et le service destinataire.";
  }
  const list =
    missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(", ")} et ${missing.at(-1)}`;
  return `Pour créer le ticket, il me manque ${list}.`;
}

/**
 * Messages de l'utilisateur de la demande de création en cours : le dernier,
 * plus les précédents tant que l'assistant ne faisait que compléter la
 * création (au plus 4).
 */
function creationRequest(messages = []) {
  const parts = [];
  let active = false;
  let askedOnlyService = false;
  for (let i = messages.length - 1; i >= 0 && parts.length < 4; i--) {
    const m = messages[i];
    const loose = looseText(m.content).toLowerCase();
    if (m.role === "user") {
      parts.unshift(String(m.content ?? ""));
      if (CREATE_REQUEST.test(loose)) {
        active = true;
        break;
      }
    } else if (CREATE_ASK.test(loose)) {
      // Seule la question la plus récente compte pour la réponse courte.
      if (!active) askedOnlyService = /\bil me manque le service destinataire\b/.test(loose);
      active = true;
    } else {
      break;
    }
  }
  if (!active) return null;
  const text = parts.join("\n");
  const fields = parseCreationRequest(text);
  // Réponse courte à « il me manque le service destinataire » : « Informatique ».
  const answer = parts.at(-1)?.trim() ?? "";
  if (!fields.service && askedOnlyService && answer.split(/\s+/).length <= 4) {
    fields.service = answer
      .replace(/^(c['’]est |pour )?(le |au )?(service )?/i, "")
      .replace(/[.!]+$/, "")
      .trim();
  }
  const delegated = WANTS_GENERATED.test(looseText(text).toLowerCase());
  return { fields, delegated, text };
}

/** Formule de création et demande de rédaction, retirées du brouillon. */
const DRAFT_NOISE = [
  /^.*?\b(?:un|une)\s+(?:nouveau\s+)?(?:ticket|demande)\b[\s,:;-]*/i,
  /[,;]?\s*(?:et\s+)?(?:tu\s+peux\s+|peux[- ]tu\s+)?(?:g[ée]n[èée]r|r[ée]dig|invent|propos|trouv|choisi|[ée]cri)\w*[^,.;\n]*?(?:titre|description)[^,.;\n]*/gi,
];

/**
 * Titre et description rédigés par le serveur, en dernier recours, quand
 * l'utilisateur a demandé à l'assistant de les rédiger et que le modèle
 * n'a pas appelé creer_ticket : tirés de sa demande, puis montrés dans le
 * récapitulatif à confirmer (rien n'est créé sans son « oui »).
 */
export function draftFromRequest(text) {
  const first = String(text ?? "").split("\n")[0];
  let body = DRAFT_NOISE.reduce((acc, re) => acc.replace(re, ""), first)
    .replace(/\s+/g, " ")
    .replace(/^[\s,;:-]+|[\s,;:-]+$/g, "");
  if (body.length < 3) return null;
  body = body[0].toUpperCase() + body.slice(1);
  const sentence = body.replace(/[.!?]+$/, "");
  const titre =
    sentence.length <= 80 ? sentence : `${sentence.slice(0, 80).replace(/\s+\S*$/, "")}…`;
  return { titre, description: `${sentence}.` };
}

/** Ligne d'un récapitulatif qui n'appartient plus à la description. */
const RECAP_FIELD =
  /^\s*[-•*]?\s*(titre|service|services associ[ée]s|priorit[ée]|demandeur|en copie|projets)\s*:/i;
const RECAP_END = /\?|^\s*(je le cr[ée]e|r[ée]ponds|souhait|veux|voulez)/i;

/**
 * Description d'un récapitulatif : sur la ligne « Description : » ou, si
 * elle est vide, sur les lignes suivantes, jusqu'au champ suivant ou à la
 * question de confirmation.
 */
function recapDescription(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*[-•*]?\s*description\s*:/i.test(l));
  if (start < 0) return undefined;
  const parts = [lines[start].replace(/^\s*[-•*]?\s*description\s*:\s*/i, "")];
  for (const line of lines.slice(start + 1)) {
    if (RECAP_FIELD.test(line) || RECAP_END.test(line)) break;
    parts.push(line);
  }
  return parts.join("\n").trim() || undefined;
}

/**
 * Relit le récapitulatif de creer_ticket (texte_a_afficher, éventuellement
 * remis en forme : gras, puces) pour en retrouver les valeurs.
 */
export function parseCreationRecap(reply) {
  const text = String(reply ?? "").replace(/\*\*+/g, "");
  const field = (label) =>
    text.match(new RegExp(`^\\s*[-•*]?\\s*${label}[ \\t]*:[ \\t]*(.+)$`, "im"))?.[1]?.trim();
  // Champ cité dans une phrase : « (Service : Informatique, priorité : Moyenne) ».
  const inline = (label) =>
    text.match(new RegExp(`\\b${label}\\s*:\\s*([^,;)\\n]+)`, "i"))?.[1]?.trim();
  const titre = field("Titre")?.replace(/^[«"“]\s*|\s*[»"”]$/g, "");
  const service = field("Service") ?? inline("Service");
  const description = recapDescription(text);
  const priorite = field("Priorit[ée]") ?? inline("Priorit[ée]");
  const demandeur = field("Demandeur");
  const list = (label) =>
    field(label)
      ?.split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const en_copie = list("En copie");
  const projets = list("Projets");
  const services_associes = list("Services associ[ée]s");
  if (!titre || !service || !description) return null;
  return {
    titre,
    description,
    service,
    ...(priorite ? { priorite } : {}),
    ...(demandeur ? { demandeur } : {}),
    ...(en_copie?.length ? { en_copie } : {}),
    ...(projets?.length ? { projets } : {}),
    ...(services_associes?.length ? { services_associes } : {}),
  };
}

/**
 * Relit le récapitulatif de modifier_ticket (texte_a_afficher,
 * éventuellement remis en forme : gras, puces) pour en retrouver les
 * valeurs à passer à l'outil.
 */
export function parseModificationRecap(reply) {
  const text = String(reply ?? "").replace(/\*+/g, "");
  const numero = text.match(
    new RegExp(`${MODIFY_RECAP_INTRO}\\s+([A-Za-z0-9_-]+\\/\\d{4,8}\\/\\d{3,6})`, "i"),
  )?.[1];
  if (!numero) return null;
  const field = (label) =>
    text
      .match(new RegExp(`^\\s*[-•]?\\s*${label}\\s*:\\s*(.+)$`, "im"))?.[1]
      ?.trim();
  const after = (value) => value?.split("→").at(-1).trim();
  const list = (value) =>
    value
      ?.split(",")
      .map((x) => x.trim())
      .filter(Boolean);

  const args = { numero };
  const demandeur = after(field(RECAP_LABELS.demandeur));
  if (demandeur) args.demandeur = demandeur;
  const service = after(field(RECAP_LABELS.service));
  if (service) args.service = service;
  const priorite = after(field("Priorit[ée]"));
  if (priorite) args.priorite = priorite;
  const categorie = after(field("Cat[ée]gorie"));
  if (categorie) {
    const [cat, sc1, sc2, sc3] = categorie.split(">").map((x) => x.trim());
    Object.assign(
      args,
      Object.fromEntries(
        Object.entries({
          categorie: cat,
          sous_categorie_1: sc1,
          sous_categorie_2: sc2,
          sous_categorie_3: sc3,
        }).filter(([, val]) => val),
      ),
    );
  }
  for (const key of [
    "ajouter_en_copie",
    "retirer_de_copie",
    "ajouter_services_associes",
    "retirer_services_associes",
    "ajouter_projets",
    "retirer_projets",
  ]) {
    const values = list(field(RECAP_LABELS[key]));
    if (values?.length) args[key] = values;
  }
  return Object.keys(args).length > 1 ? args : null;
}

/** Valeur d'un champ : après la flèche, sans parenthèse finale ni guillemets. */
function fieldValue(value) {
  return value
    ?.split("→")
    .at(-1)
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(/^[«"“'\s]+|[»"”'\s.]+$/g, "")
    .trim();
}

/** « CAT > SC1 > SC2 » → { categorie, sous_categorie_1, … }. */
function categoryPath(path) {
  const [categorie, sc1, sc2, sc3] = path
    .split(">")
    .map((x) => x.trim())
    .filter(Boolean);
  return Object.fromEntries(
    Object.entries({
      categorie,
      sous_categorie_1: sc1,
      sous_categorie_2: sc2,
      sous_categorie_3: sc3,
    }).filter(([, val]) => val),
  );
}

/**
 * Relit une proposition de modification écrite par le modèle (et non par
 * modifier_ticket) : numéro du ticket et champs à changer, en lignes
 * « - Priorité : … » ou dans une phrase (« la priorité du ticket … à
 * **Basse** », « la sous-catégorie **INFRA > SERVEURS > UPGRADE** »).
 * Le serveur passe ces valeurs à modifier_ticket, dont le premier appel ne
 * modifie rien : il renvoie son propre récapitulatif à confirmer.
 * @returns {object | null} Arguments de modifier_ticket.
 */
export function parseModificationProposal(reply) {
  const raw = String(reply ?? "");
  const numero = raw.match(TCKCOD)?.[0];
  if (!numero) return null;
  const text = raw.replace(/[*`]+/g, "");
  const line = (label) =>
    fieldValue(text.match(new RegExp(`^\\s*[-•]?\\s*${label}\\s*:\\s*(.+)$`, "im"))?.[1]);
  // Valeur en gras ou entre ` ` juste après le mot (« la priorité … à **Basse** »).
  const bold = (re) => fieldValue(raw.match(re)?.[1]);

  const args = { numero };
  const priorite =
    line("Priorit[ée]") ??
    bold(/\bpriorit[ée](?!\p{L})[^.\n]*?(?<=\s)(?:en|à|a|sur)\s+(?:\*\*|`)([^*`\n]+)(?:\*\*|`)/iu);
  if (priorite) args.priorite = priorite;
  const service = line(RECAP_LABELS.service);
  if (service) args.service = service;
  const demandeur = line(RECAP_LABELS.demandeur);
  if (demandeur) args.demandeur = demandeur;

  const categorie =
    line("Cat[ée]gorie") ??
    bold(/(?<![-\w])cat[ée]gorie\s+(?:\*\*|`|«\s*)([^*`»\n]+?)(?:\*\*|`|\s*»)/i);
  if (categorie) {
    Object.assign(args, categoryPath(categorie));
    for (const n of [1, 2, 3]) {
      const sc = line(`Sous-cat[ée]gorie\\s*${n}`);
      if (sc) args[`sous_categorie_${n}`] = sc;
    }
  } else {
    // Sous-catégorie seule : utilisable si elle est donnée en chemin complet.
    const path =
      line("Sous-cat[ée]gorie") ??
      bold(/\bsous-cat[ée]gorie\s+(?:\*\*|`|«\s*)([^*`»\n]+?)(?:\*\*|`|\s*»)/i);
    if (path?.includes(">")) Object.assign(args, categoryPath(path));
  }
  return Object.keys(args).length > 1 ? args : null;
}

/**
 * Relit une proposition de changement de statut écrite par le modèle
 * (« Je vais déplacer le ticket … du statut Nouveau vers Résolu ») : numéro,
 * statut cible (après « vers », sinon le dernier « à / en … ») et si elle
 * demande un commentaire.
 * @returns {{ numero: string, statut: string, asksComment: boolean } | null}
 */
export function parseMoveProposal(reply) {
  const raw = String(reply ?? "");
  const loose = looseText(raw).toLowerCase();
  if (!MOVE_PROPOSAL.test(loose)) return null;
  const numero = raw.match(TCKCOD)?.[0];
  if (!numero) return null;
  const sentence = raw.replace(/[*`«»"“”]+/g, "").split(/[.?!\n]/).find((s) => s.includes(numero));
  const targets = [
    ...(sentence ?? "").matchAll(/(?<=^|\s)(vers|à|a|en)\s+(?:le statut\s+)?([\p{L} ]+?)\s*(?=[,;(]|$)/giu),
  ];
  const chosen =
    targets.find((m) => m[1].toLowerCase() === "vers") ?? targets.at(-1);
  const statut = chosen ? targetStatus(looseText(chosen[2]).toLowerCase()) : undefined;
  if (!statut) return null;
  return { numero, statut, asksComment: /\bcommentaire\b/.test(loose) };
}

/**
 * Réponse de l'utilisateur à une proposition de changement de statut :
 * arguments de deplacer_ticket, ou null si elle ne confirme pas (le modèle
 * répond alors). « non » / « sans commentaire » ne valent confirmation que
 * si la proposition demandait un commentaire ; un autre texte devient alors
 * le commentaire.
 */
function moveFromAnswer(proposal, answer) {
  const text = String(answer ?? "").trim();
  const loose = looseText(text).toLowerCase();
  const args = { numero: proposal.numero, statut: proposal.statut };
  if (isPlainConfirmation(text)) return args;
  if (!proposal.asksComment || !loose || MOVE_CANCEL.test(loose)) return null;
  if (NO_COMMENT.test(loose) && loose.split(/\s+/).length <= 4) return args;
  if (
    targetStatus(loose) ||
    TCKCOD.test(text) ||
    CREATE_REQUEST.test(loose) ||
    /\?\s*$/.test(text) ||
    text.length > 1000
  ) {
    return null;
  }
  return { ...args, commentaire: text };
}

const MODIFY_FALLBACK =
  "Je n'ai pas modifié le ticket. Redis-moi quel ticket et ce qu'il faut changer, et je te prépare le récapitulatif à confirmer.";
const TASKS_FALLBACK =
  "Je n'ai pas encore touché aux tâches. Redis-moi quel ticket et quelles tâches, et je m'en occupe.";

const CREATE_FALLBACK =
  "Je n'ai pas créé le ticket. Redis-moi le titre, la description et le service destinataire, et je te prépare le récapitulatif à confirmer.";
const ACTION_FALLBACK =
  "Je n'ai encore rien fait. Redis-moi le ticket et ce que tu veux changer, et je te prépare la modification à confirmer.";
const MOVE_FALLBACK =
  "Je n'ai pas changé le statut du ticket. Redis-moi quel ticket et quel statut, et je m'en occupe.";

function lastByRole(messages, role) {
  return [...(messages ?? [])].reverse().find((m) => m.role === role)?.content;
}

/** « oui mais… », « ok, change le titre » : pas une simple confirmation. */
const CONFIRMATION_WITH_CHANGE =
  /\b(mais|sauf|plutot|change|changer|modifie|modifier|remplace|ajoute|retire|enleve|non|pas)\b/;

/**
 * Confirmation sans réserve (« oui », « ok vas-y », « je confirme ») : courte
 * et sans demande de changement.
 */
export function isPlainConfirmation(text) {
  const loose = looseText(text).toLowerCase().trim();
  return (
    isAffirmative(text) &&
    loose.split(/\s+/).length <= 4 &&
    !CONFIRMATION_WITH_CHANGE.test(loose)
  );
}

/**
 * beforeModel (cf. core/services/ai.agent.js) : « oui » à un récapitulatif
 * de création ou de modification → le serveur appelle l'outil avec les
 * valeurs relues dans ce récapitulatif, sans attendre le modèle. L'outil
 * revérifie la confirmation et les droits, et renvoie le texte à afficher :
 * la requête se fait sans aucun appel au modèle (avant : 2 appels, ~2 min,
 * qui dépassaient le délai du reverse proxy → 502 alors que le ticket était
 * créé). Si le récapitulatif ne se relit pas, le modèle prend la main.
 * @returns {{ call: { name: string, args: object } } | null}
 */
export function ticketingCallBeforeModel({ messages = [] }) {
  if (messages.at(-1)?.role !== "user") return null;

  const lastReply = lastByRole(messages, "assistant");
  if (!lastReply) return null;
  const previousReply = looseText(lastReply).toLowerCase();

  // Proposition de changement de statut : « oui », ou réponse à la question
  // sur le commentaire (« non », « sans commentaire », le commentaire).
  const move = parseMoveProposal(lastReply);
  if (move) {
    const args = moveFromAnswer(move, messages.at(-1).content);
    return args ? { call: { name: "deplacer_ticket", args } } : null;
  }

  if (!isPlainConfirmation(messages.at(-1).content)) return null;

  if (previousReply.includes(looseText(MODIFY_RECAP_INTRO).toLowerCase())) {
    const args = parseModificationRecap(lastReply) ?? parseModificationProposal(lastReply);
    return args ? { call: { name: "modifier_ticket", args } } : null;
  }
  // Proposition de modification écrite par le modèle : modifier_ticket
  // renvoie son récapitulatif (le seul qui vaut confirmation), au lieu
  // d'un nouveau « Je fais cette modification ? » du modèle.
  if (MODIFY_PROPOSAL.test(previousReply) && !looksLikeRecap(previousReply, lastReply)) {
    const args = parseModificationProposal(lastReply);
    if (args) return { call: { name: "modifier_ticket", args } };
  }
  if (looksLikeRecap(previousReply, lastReply)) {
    const args = parseCreationRecap(lastReply);
    return args ? { call: { name: "creer_ticket", args } } : null;
  }
  return null;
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
  const modifyCalled = ran("modifier_ticket").length > 0;
  const modified = ran("modifier_ticket").some((e) => e.result?.modifie);
  const tasksCalled = ran("gerer_taches").length > 0;
  const tasksDone = ran("gerer_taches").some((e) => e.result?.fait);
  const editCalled = modifyCalled || tasksCalled || ran("options_ticket").length > 0;
  const previousReply = looseText(lastByRole(messages, "assistant")).toLowerCase();
  const userText = looseText(lastByRole(messages, "user")).toLowerCase();
  const modifyRecapShown = previousReply.includes(looseText(MODIFY_RECAP_INTRO).toLowerCase());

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

  // Tâches annoncées sans gerer_taches.
  if (!tasksDone && !created && MENTIONS_TASKS.test(text) && CLAIMS_MODIFIED.test(text)) {
    return {
      retry:
        "ATTENTION : aucune tâche n'a été ajoutée ni terminée pendant cette réponse (gerer_taches n'a pas été appelé ou n'a rien fait). Si l'utilisateur l'a demandé, appelle MAINTENANT gerer_taches. Sinon, réponds sans prétendre l'avoir fait.",
      fallback: TASKS_FALLBACK,
    };
  }

  // Modification annoncée sans modifier_ticket.
  if (!modified && !tasksDone && !moved && !created && CLAIMS_MODIFIED.test(text)) {
    return {
      retry:
        "ATTENTION : le ticket n'a pas été modifié pendant cette réponse (modifier_ticket n'a pas été appelé ou n'a rien modifié). Si l'utilisateur a confirmé un récapitulatif de modification, appelle MAINTENANT modifier_ticket avec exactement les mêmes valeurs. Sinon, réponds sans prétendre avoir modifié quoi que ce soit.",
      fallback: MODIFY_FALLBACK,
    };
  }

  // État d'un champ décrit sans aucun outil de lecture ni de modification
  // (« la priorité est maintenant Basse ») : souvent une modification
  // imaginée.
  const readCalled = READ_TOOLS.some((name) => ran(name).length > 0);
  if (!modified && !moved && !created && !tasksDone && !readCalled && CLAIMS_STATE.test(text)) {
    return {
      retry:
        "ATTENTION : aucun outil n'a lu ni modifié ce ticket pendant cette réponse : tu ne peux pas affirmer sa priorité, sa catégorie ou son statut. Si l'utilisateur a demandé une modification, appelle MAINTENANT modifier_ticket (ou deplacer_ticket pour un statut). Sinon, réponds sans affirmer d'état.",
      fallback: MODIFY_FALLBACK,
    };
  }

  // Récapitulatif de modification renvoyé par l'outil : affiché tel quel
  // (le « oui » qui suit doit retrouver ces valeurs exactes).
  const pendingEdit = ran("modifier_ticket").at(-1)?.result;
  if (!modified && pendingEdit?.a_confirmer && pendingEdit.texte_a_afficher) {
    return { replace: pendingEdit.texte_a_afficher };
  }

  // « oui » de l'utilisateur à un récapitulatif de modification, sans appel.
  if (!modifyCalled && modifyRecapShown && isAffirmative(lastByRole(messages, "user"))) {
    const args = parseModificationRecap(lastByRole(messages, "assistant"));
    if (args) return { call: { name: "modifier_ticket", args }, fallback: MODIFY_FALLBACK };
    return {
      retry:
        "L'utilisateur vient de confirmer le récapitulatif de modification : appelle MAINTENANT modifier_ticket avec exactement les valeurs de ce récapitulatif.",
      fallback: MODIFY_FALLBACK,
    };
  }

  // Récapitulatif ou annonce de modification rédigé à la main : on veut
  // celui de l'outil. Si le ticket et les champs se relisent, le serveur
  // appelle modifier_ticket (qui ne modifie rien et renvoie son
  // récapitulatif à confirmer) ; sinon on relance le modèle.
  const writesModifyRecap = text.includes(looseText(MODIFY_RECAP_INTRO).toLowerCase());
  if (!modifyCalled && (writesModifyRecap || MODIFY_PROPOSAL.test(text))) {
    const args = parseModificationProposal(content);
    if (args) return { call: { name: "modifier_ticket", args }, fallback: MODIFY_FALLBACK };
  }
  if (!modifyCalled && writesModifyRecap) {
    return {
      retry:
        "N'écris pas le récapitulatif toi-même : appelle modifier_ticket avec le ticket et les seuls champs à changer ; l'outil renvoie le texte à afficher (texte_a_afficher).",
    };
  }

  if (!moved && !modified && !tasksDone && CLAIMS_MOVED.test(text)) {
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
  if (
    !createCalled &&
    !modifyRecapShown &&
    isAffirmative(lastByRole(messages, "user")) &&
    looksLikeRecap(previousReply, lastByRole(messages, "assistant"))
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

  // Demande de création dont l'utilisateur a donné titre, description et
  // service (« titre : … description : … service : … ») : le serveur
  // appelle creer_ticket, qui ne crée rien et renvoie le récapitulatif à
  // confirmer. Évite de redemander ce qui vient d'être dit.
  const pendingRequest = !createCalled && !modifyRecapShown ? creationRequest(messages) : null;
  const request = pendingRequest?.fields;
  if (request?.titre && request.description && request.service) {
    return {
      call: { name: "creer_ticket", args: request },
      fallback: CREATE_FALLBACK,
    };
  }

  // Récapitulatif rédigé à la main : on veut celui de l'outil. S'il donne
  // titre, description et service, le serveur appelle creer_ticket avec ces
  // valeurs (l'outil renvoie alors son propre récapitulatif à confirmer) ;
  // sinon on relance le modèle. Sans cela, le « oui » qui suit un
  // récapitulatif « maison » pouvait rester sans création.
  if (!createCalled && looksLikeRecap(text, content)) {
    const args = parseCreationRecap(content);
    if (args) return { call: { name: "creer_ticket", args } };
    return {
      retry:
        "N'écris pas le récapitulatif toi-même : appelle creer_ticket avec le titre, la description et le service ; l'outil renvoie le texte à afficher (texte_a_afficher). S'il manque une de ces informations, demande-la simplement.",
    };
  }

  // Demande de création restée sans appel à creer_ticket (réponse vide de
  // sens ou récapitulatif oublié) : on relance, sauf si le modèle demande
  // une information manquante.
  // Y compris la suite d'une demande (réponse à « il me manque … »).
  if (
    !createCalled &&
    (CREATE_REQUEST.test(userText) || pendingRequest) &&
    !/\?\s*$/.test(String(content ?? "").trim())
  ) {
    // « génère le titre et la description toi-même » : seul le service
    // peut encore manquer. Si le modèle ne rédige toujours pas après la
    // relance, le serveur tire titre et description de la demande et
    // appelle creer_ticket (récapitulatif à confirmer, rien n'est créé).
    if (pendingRequest?.delegated) {
      const { service } = request;
      const draft = service ? draftFromRequest(pendingRequest.text) : null;
      return {
        fallback: missingForCreation({ titre: true, description: true, ...request }),
        ...(draft
          ? { fallbackCall: { name: "creer_ticket", args: { ...draft, ...request } } }
          : {}),
        retry: service
          ? `L'utilisateur t'a demandé de rédiger toi-même le titre et la description, et le service est « ${service} » : rédige un titre court et une description d'après sa demande, puis appelle MAINTENANT creer_ticket (l'outil ne crée rien sans sa confirmation et renvoie texte_a_afficher à recopier). Ne lui redemande rien.`
          : "L'utilisateur te demande de rédiger toi-même le titre et la description : rédige-les d'après sa demande (titre court, description de quelques phrases) et appelle MAINTENANT creer_ticket avec le service qu'il a donné (l'outil ne crée rien sans sa confirmation et renvoie texte_a_afficher à recopier). S'il n'a pas donné le service, demande seulement le service.",
      };
    }
    return {
      fallback: missingForCreation(request ?? {}),
      retry:
        "L'utilisateur demande de créer un ticket : appelle MAINTENANT creer_ticket avec un titre court, la description et le service qu'il a donnés (l'outil ne crée rien sans sa confirmation et renvoie texte_a_afficher à recopier). S'il manque le service ou la description, pose seulement la question.",
    };
  }

  // Demande de changement de statut restée sans appel à deplacer_ticket
  // (le modèle refuse ou répond de lui-même, parfois à tort) : c'est
  // l'outil qui vérifie les droits et exécute.
  const moveCalled = ran("deplacer_ticket").length > 0;
  // « mets Paul en copie », « passe la priorité en haute » : modification,
  // pas changement de statut (sauf statut explicitement cité).
  const isEditRequest =
    editCalled || (EDIT_TOPIC.test(userText) && !targetStatus(userText));
  if (!moveCalled && !isEditRequest && MOVE_REQUEST.test(userText)) {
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

  // Action annoncée pour plus tard (« Un instant. », « Je vais vérifier… »)
  // sans aucun outil ni question : l'utilisateur attendrait pour rien.
  if (
    !executed.length &&
    PROMISES_ACTION.test(text) &&
    !/\?/.test(String(content ?? ""))
  ) {
    return {
      retry:
        "Tu annonces une action sans l'avoir faite : rien ne se passe après ta réponse. Appelle MAINTENANT l'outil qui la fait ; s'il te manque une information, pose la question ; si aucun outil ne permet de le faire, dis-le simplement.",
      fallback: ACTION_FALLBACK,
    };
  }

  return null;
}
