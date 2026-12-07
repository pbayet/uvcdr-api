import { z } from "zod";
import * as services from "../services.js";
import * as utils from "../utils.js";
import * as v from "../validators.js";
import { createTicketAs, updateTicketAs } from "../controllers.js";
import {
  normalize,
  looseText,
  pickOne,
  memo,
  loadPeople,
  findPerson,
  loadMyProjects,
  projectsForService,
  matchAll,
} from "./references.js";

export { normalize, looseText, pickOne };

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — outils Ticketing

   Lecture : rechercher_tickets, lire_ticket, ouvrir_ticket (action
   d'interface). Mêmes droits que l'application : seuls les tickets renvoyés
   par services.getTickets / getTicket pour l'utilisateur du JWT (créateur,
   assigné, membre d'un service attribué, projet, copie) sont visibles ; un
   ticket non visible est présenté comme introuvable.

   Écriture :
   - creer_ticket : création seulement, toujours au statut initial
     « Nouveau », après CONFIRMATION explicite de l'utilisateur sur un
     récapitulatif (cf. isConfirmedCreation) ; demandeur, copie, projets et
     services associés facultatifs, pris dans les référentiels existants
     (cf. references.js) ;
   - deplacer_ticket : changement de statut, avec EXACTEMENT les règles du
     drag & drop du Kanban (canDrag / canDrop de useKanbanDragDrop.ts côté
     front, cf. allowedTargetStatuses), revérifiées ici côté serveur.
   Les deux passent par les mêmes fonctions que les routes POST / et PUT /
   (createTicketAs / updateTicketAs) : temps réel, emails, fusion et
   journal des changements identiques à une action faite à l'écran.
   Modification d'un ticket (classification, personnes, projets) et
   tâches : cf. editTools.js.
═══════════════════════════════════════════════════════════════ */

const MAX_ROWS = 20;
const MAX_NOTES = 15;
export const MAX_TEXT = 600;

/** Statuts entre lesquels le demandeur peut basculer SON ticket (cf. front). */
export const REQUESTER_TOGGLE_CODES = ["RSLV", "CLSD"];
/** Statut qui exige un commentaire (modale « mise en attente » du Kanban). */
export const WAIT_CODE = "WAIT";
/** Statut initial d'un ticket créé par l'assistant. */
export const NEW_CODE = "NEW";

const LOCATIONS = ["en_cours", "clotures", "supprimes", "tous"];
const SCOPES = ["tous", "crees_par_moi", "assignes_a_moi", "mes_services"];

/* ─────────────────────────────────────────────
   Helpers
───────────────────────────────────────────── */

/** ISO (utcToParisIso) -> "JJ/MM/AAAA". */
export function frDate(iso) {
  if (!iso || typeof iso !== "string" || iso.length < 10) return null;
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

/** Texte libre (éventuellement HTML) ramené à une ligne, tronqué. */
export function plainText(text, max = MAX_TEXT) {
  const value = String(text ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!value) return null;
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** Supprime les clés vides (null, undefined, "", tableaux/objets vides). */
export function compact(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([, value]) => {
      if (value === null || value === undefined) return false;
      if (typeof value === "string") return value.trim() !== "";
      if (Array.isArray(value)) return value.length > 0;
      if (typeof value === "object") return Object.keys(value).length > 0;
      return true;
    }),
  );
}

/** Numéro de ticket (TCKCOD), forme XXX/NNNNNN/NNNNN. */
export const numeroSchema = z
  .string()
  .trim()
  .min(1)
  .max(30)
  .regex(/^[A-Za-z0-9/_-]+$/, "Numéro de ticket invalide.");

/** Statuts, priorités et services actifs (référentiels de l'appli). */
export function loadLookups(user) {
  return memo(user, "lookups", async () => {
    const [statuses, priorities, srvRows] = await Promise.all([
      services.getStatuses(),
      services.getPriorities(),
      services.getServices(),
    ]);
    return {
      statuses: [...(statuses ?? [])].sort(
        (a, b) => (a.LVLVAL ?? 0) - (b.LVLVAL ?? 0),
      ),
      priorities: [...(priorities ?? [])].sort(
        (a, b) => (a.LVLVAL ?? 0) - (b.LVLVAL ?? 0),
      ),
      services: utils.formatServices(srvRows ?? []),
    };
  });
}

/** Tous les tickets visibles par l'utilisateur (droits de l'appli). */
export function loadTickets(user) {
  if (!user.USRID) return Promise.resolve([]);
  return memo(user, "tickets", async () =>
    utils.formatTickets(await services.getTickets(user.USRID)),
  );
}

/** Les tickets ont changé (création, statut) : on les relira. */
export function invalidateTickets(user) {
  user.cache?.delete("tickets");
}

/**
 * Charge un ticket avec les droits de l'utilisateur.
 * @returns {Promise<object|null>} ticket formaté, ou null s'il n'existe pas
 *   ou n'est pas accessible.
 */
export async function loadTicket(numero, user) {
  if (!user.USRID) return null;
  const rows = await services.getTicket(user.USRID, numero);
  return utils.formatTickets(rows)[0] ?? null;
}

export function notFound(numero) {
  return {
    trouve: false,
    message: `Aucun ticket accessible avec le numéro « ${numero} ». Ne devine jamais un numéro : utilise rechercher_tickets pour retrouver le bon.`,
  };
}

/** Où se trouve le ticket : Kanban, tickets clôturés ou supprimé. */
export function ticketLocation(ticket) {
  if (ticket.DLTD) return "supprimes";
  if (ticket.CLSDAT) return "clotures";
  return "en_cours";
}

/**
 * Statuts vers lesquels l'utilisateur peut déplacer le ticket — mêmes règles
 * que le drag & drop du Kanban (useKanbanDragDrop.ts, canDrag + canDrop) :
 * - membre d'un service attribué au ticket (MYSRV), ticket non supprimé :
 *   tous les statuts ;
 * - membre d'un service, ticket supprimé (hors « Annulé ») : « Annulé »
 *   seulement ;
 * - demandeur (créateur) d'un ticket non supprimé « Résolu » ou
 *   « Clôturé » : va-et-vient entre ces deux statuts ;
 * - sinon : aucun.
 * Un ticket clôturé définitivement (CLSDAT, page « Tickets clôturés ») est
 * en consultation seule : aucun déplacement.
 */
export function allowedTargetStatuses(ticket, USRID, statuses) {
  if (!ticket || ticket.CLSDAT) return [];
  const current = ticket.STS?.CODE ?? "";
  const isRequesterToggle =
    !ticket.DLTD &&
    USRID != null &&
    String(ticket.CREUSR) === String(USRID) &&
    REQUESTER_TOGGLE_CODES.includes(current);

  const canDrag =
    (ticket.MYSRV && (current !== "CNCL" || !ticket.DLTD)) || isRequesterToggle;
  if (!canDrag) return [];

  return statuses.filter((s) => {
    if (s.STSID === ticket.STS?.STSID) return false;
    if (ticket.DLTD && ticket.MYSRV && s.CODE === "CNCL") return true;
    if (ticket.MYSRV && !ticket.DLTD) return true;
    return isRequesterToggle && REQUESTER_TOGGLE_CODES.includes(s.CODE);
  });
}

/** Tâches du ticket visibles par l'utilisateur (publiques ou à lui). */
export async function loadTodos(ticket, user) {
  if (!user.USRID || !ticket?.TCKID) return [];
  return utils.formatTodos(
    await services.getTodosByTicket(user.USRID, ticket.TCKID),
  );
}

/** Services dont l'utilisateur est membre (référentiel des services). */
export function myServices(user, lookups) {
  return lookups.services.filter((s) =>
    (s.MEMBERS ?? []).some((m) => String(m.USRID) === String(user.USRID)),
  );
}

/** Ligne de liste -> résumé pour le modèle. */
function mapListItem(t) {
  return compact({
    numero: t.TCKCOD,
    titre: t.TITLE,
    statut: t.STS?.NAME,
    priorite: t.PRI?.NAME,
    service: t.SRV?.NAME,
    demandeur: t.USRNAM,
    assigne_a: t.ASGNAM,
    cree_le: frDate(t.CREDAT),
    modifie_le: frDate(t.UPDDAT),
    cloture_le: frDate(t.CLSDAT),
    supprime: t.DLTD || null,
    non_vu: t.UNSEEN || null,
  });
}

/** Texte recherché dans un ticket (numéro, titre, description, personnes…). */
function searchableText(t) {
  return looseText(
    [
      t.TCKCOD,
      t.TITLE,
      plainText(t.DESCR, 5000),
      t.USRNAM,
      t.ASGNAM,
      t.SRV?.NAME,
      ...(t.SERVICES ?? []).map((s) => s.NAME),
      t.STS?.NAME,
      t.PRI?.NAME,
      t.CAT?.CATNAM,
      t.CAT?.SC1NAM,
      t.CAT?.SC2NAM,
      t.CAT?.SC3NAM,
      ...(t.PROJECTS ?? []).map((p) => p.NAME),
    ]
      .filter(Boolean)
      .join(" "),
  );
}

/* ─────────────────────────────────────────────
   Numéros cités et désignation par la place dans une liste
   (même principe que l'assistant FSA : un petit modèle recopie souvent le
   mauvais numéro, alors que l'utilisateur, lui, est sans ambiguïté)
───────────────────────────────────────────── */

const TCKCOD_IN_TEXT = /[A-Za-z0-9_-]+\/\d{4,8}\/\d{3,6}/g;

/** Numéros de ticket cités dans la dernière réponse de l'assistant. */
export function numbersInLastReply(messages = []) {
  const last = [...messages].reverse().find((m) => m.role === "assistant");
  return [...new Set(String(last?.content ?? "").match(TCKCOD_IN_TEXT) ?? [])];
}

const ORDINAL_WORDS = {
  premier: 1,
  premiere: 1,
  second: 2,
  seconde: 2,
  deuxieme: 2,
  troisieme: 3,
  quatrieme: 4,
  cinquieme: 5,
  sixieme: 6,
  septieme: 7,
  huitieme: 8,
  neuvieme: 9,
  dixieme: 10,
};

function lastUserText(messages = []) {
  const last = [...messages].reverse().find((m) => m.role === "user");
  return normalize(last?.content).toLowerCase();
}

/**
 * Place désignée dans le DERNIER message de l'utilisateur (« le premier »,
 * « le 2e », « le dernier »…) : 1, 2… ou -1 pour le dernier ; null si
 * aucune, ou si le message cite lui-même un numéro de ticket.
 */
export function ordinalInLastUserMessage(messages = []) {
  const text = lastUserText(messages);
  TCKCOD_IN_TEXT.lastIndex = 0;
  const citesNumber = TCKCOD_IN_TEXT.test(text);
  TCKCOD_IN_TEXT.lastIndex = 0;
  if (!text || citesNumber) return null;

  if (/(^|[^a-z])derni(er|ere)([^a-z]|$)/.test(text)) return -1;
  for (const [word, rank] of Object.entries(ORDINAL_WORDS)) {
    if (new RegExp(`(^|[^a-z])${word}([^a-z]|$)`).test(text)) return rank;
  }
  const digits = /(^|[^0-9])(\d{1,2}) ?(er|ere|re|e|eme|ieme|°)(?![a-z])/.exec(
    text,
  );
  return digits ? Number(digits[2]) : null;
}

/**
 * Numéro visé par un outil : place dans la dernière liste (celle écrite par
 * l'utilisateur prime) ou numéro passé par le modèle.
 * @returns {{ numero: string } | { erreur: object }}
 */
export function resolveTicketRef({ numero, position }, messages) {
  const listed = numbersInLastReply(messages);
  const choosesFromList =
    position != null || (numero != null && listed.includes(numero));
  if (choosesFromList) {
    position = ordinalInLastUserMessage(messages) ?? position;
  }
  if (position != null && position !== 0) {
    const index = position === -1 ? listed.length - 1 : position - 1;
    if (!listed[index]) {
      return {
        erreur: {
          trouve: false,
          message: listed.length
            ? `Ta dernière réponse ne cite que ${listed.length} ticket(s) : demande à l'utilisateur lequel.`
            : "Ta dernière réponse ne cite aucun numéro de ticket : retrouve-le avec rechercher_tickets.",
        },
      };
    }
    return { numero: listed[index], fromPosition: true };
  }
  return { numero };
}

/* ─────────────────────────────────────────────
   Confirmation de création
───────────────────────────────────────────── */

const CONFIRMATION =
  /^(oui|ouais|ok|okay|d ?accord|dac|vas ?y|go|confirme|je confirme|confirmer|c est bon|cest bon|valide|je valide|parfait|yes|exact|exactement|tout a fait|absolument|cree le|tu peux y aller|c est ok)( |$)/;

/**
 * La création est-elle confirmée ? Il faut, de façon déterministe :
 * - que le DERNIER message de l'utilisateur soit une approbation (« oui »,
 *   « ok », « je confirme »…) ;
 * - que la dernière réponse de l'assistant (le récapitulatif) contienne le
 *   titre du ticket à créer : on ne confirme que ce qui a été montré.
 */
/** Le texte est-il une approbation (« oui », « ok », « je confirme »…) ? */
export function isAffirmative(text) {
  return CONFIRMATION.test(looseText(text).toLowerCase());
}

export function isConfirmedCreation(messages = [], titre = "") {
  const userText = looseText(
    [...messages].reverse().find((m) => m.role === "user")?.content,
  ).toLowerCase();
  if (!CONFIRMATION.test(userText)) return false;

  const lastReply = looseText(
    [...messages].reverse().find((m) => m.role === "assistant")?.content,
  );
  const wantedTitle = looseText(titre);
  return Boolean(wantedTitle) && lastReply.includes(wantedTitle);
}

/* ─────────────────────────────────────────────
   Changement de statut demandé par l'utilisateur
───────────────────────────────────────────── */

/** « mon service », « notre équipe »… (texte « loose », minuscules). */
export const OWN_SERVICE = /^(mon|notre|ma) (service|equipe)$/;

/** Façons de nommer chaque statut (texte « loose », minuscules). */
const STATUS_WORDS = {
  NEW: /\bnouveau\b/,
  INPR: /\ben cours\b|\bencours\b|\bprendre en charge\b|\bpris en charge\b/,
  WAIT: /\battente\b/,
  RSLV: /\bresolu|\bresoudre\b/,
  CLSD: /\bclotur|\bclos\b|\bfermer?\b/,
  CNCL: /\bannul/,
};

/** Le texte nomme-t-il ce statut (par son nom, son code ou un synonyme) ? */
export function mentionsStatus(text, status) {
  const loose = looseText(text).toLowerCase();
  if (!loose || !status) return false;
  const name = looseText(status.NAME).toLowerCase();
  return (
    (name && new RegExp(`\\b${name}\\b`).test(loose)) ||
    Boolean(STATUS_WORDS[status.CODE]?.test(loose))
  );
}

/**
 * L'utilisateur a-t-il demandé de passer un ticket à ce statut ? Le modèle
 * déplace parfois un ticket de lui-même (ex. « En cours » alors qu'on lui
 * parlait de copie) : on n'accepte que si le DERNIER message de
 * l'utilisateur nomme le statut cible, ou s'il approuve (« oui ») une
 * réponse de l'assistant qui le nommait, ou s'il donne le commentaire de
 * mise en attente que l'assistant vient de lui demander.
 */
export function userRequestedStatus(messages = [], status) {
  const lastUser = [...messages]
    .reverse()
    .find((m) => m.role === "user")?.content;
  if (mentionsStatus(lastUser, status)) return true;
  const lastReply = [...messages]
    .reverse()
    .find((m) => m.role === "assistant")?.content;
  if (!mentionsStatus(lastReply, status)) return false;
  return isAffirmative(lastUser) || status.CODE === WAIT_CODE;
}

/* ─────────────────────────────────────────────
   Outils — lecture
───────────────────────────────────────────── */

const rechercherTickets = {
  name: "rechercher_tickets",
  description:
    "Recherche des tickets par texte libre (numéro ou partie du numéro, titre, description, demandeur, personne assignée, service, catégorie, projet) et/ou par statut, service ou périmètre. " +
    "À utiliser pour retrouver un ticket dont on ne connaît pas le numéro complet, ou pour lister des tickets (« mes tickets », « les tickets en attente du service X »…). " +
    `Renvoie au plus ${MAX_ROWS} tickets, les plus récemment modifiés d'abord, avec le nombre total trouvé.`,
  parameters: {
    type: "object",
    properties: {
      texte: {
        type: "string",
        description:
          "Texte recherché (mots du titre, nom, partie du numéro). Facultatif.",
      },
      statuts: {
        type: "array",
        items: { type: "string" },
        description:
          "Statuts à garder (nom ou code, cf. liste des statuts). Facultatif.",
      },
      service: {
        type: "string",
        description: "Nom du service concerné. Facultatif.",
      },
      perimetre: {
        type: "string",
        enum: SCOPES,
        description:
          "tous (par défaut), crees_par_moi (tickets que l'utilisateur a demandés), assignes_a_moi, mes_services (tickets des services dont l'utilisateur est membre).",
      },
      emplacement: {
        type: "string",
        enum: LOCATIONS,
        description:
          "en_cours (par défaut : tickets du tableau Kanban), clotures (clôturés définitivement), supprimes, tous.",
      },
    },
    additionalProperties: false,
  },
  schema: z.object({
    texte: z.string().trim().max(200).optional(),
    statuts: z.array(z.string().trim().min(1).max(50)).max(10).optional(),
    service: z.string().trim().max(100).optional(),
    perimetre: z.enum(SCOPES).optional().default("tous"),
    emplacement: z.enum(LOCATIONS).optional().default("en_cours"),
  }),
  async run({ texte, statuts, service, perimetre, emplacement }, { user }) {
    const lookups = await loadLookups(user);

    let statusIds = null;
    if (statuts?.length) {
      const picked = statuts.map((s) =>
        pickOne(s, lookups.statuses, (st) => [st.CODE, st.NAME]),
      );
      if (picked.some((p) => !p)) {
        return {
          trouve: false,
          message: `Statut inconnu : ${statuts.filter((_, i) => !picked[i]).join(", ")}.`,
          statuts_possibles: lookups.statuses.map((s) => s.NAME),
        };
      }
      statusIds = new Set(picked.map((p) => p.STSID));
    }

    let srv = null;
    if (service) {
      srv = pickOne(service, lookups.services, (s) => [s.NAME]);
      if (!srv) {
        return {
          trouve: false,
          message: `Service « ${service} » inconnu ou ambigu.`,
          services: lookups.services.map((s) => s.NAME),
        };
      }
    }

    const words = looseText(texte).split(" ").filter(Boolean);
    const tickets = (await loadTickets(user)).filter((t) => {
      const location = ticketLocation(t);
      if (emplacement !== "tous" && location !== emplacement) return false;
      if (statusIds && !statusIds.has(t.STS?.STSID)) return false;
      if (
        srv &&
        t.SRV?.SRVID !== srv.SRVID &&
        !(t.SERVICES ?? []).some((s) => s.SRVID === srv.SRVID)
      )
        return false;
      if (
        perimetre === "crees_par_moi" &&
        String(t.CREUSR) !== String(user.USRID)
      )
        return false;
      if (
        perimetre === "assignes_a_moi" &&
        String(t.ASGUSR) !== String(user.USRID)
      )
        return false;
      if (perimetre === "mes_services" && !t.MYSRV) return false;
      if (words.length) {
        const haystack = searchableText(t);
        if (!words.every((w) => haystack.includes(w))) return false;
      }
      return true;
    });

    const shown = tickets.slice(0, MAX_ROWS).map(mapListItem);
    return compact({
      emplacement,
      total: tickets.length,
      affiches: shown.length,
      remarque:
        tickets.length > shown.length
          ? `Seuls les ${shown.length} plus récents sont affichés : propose à l'utilisateur d'affiner la recherche.`
          : null,
      tickets: shown,
    });
  },
};

const lireTicket = {
  name: "lire_ticket",
  description:
    "Lit le détail d'un ticket à partir de son numéro exact, tel que renvoyé par un outil : titre, description, statut, priorité, service(s), catégorie, demandeur, personne assignée, dates et planification, personnes en copie, projets, tâches, commentaires et commentaires de changement de statut, et les statuts vers lesquels l'utilisateur peut le déplacer.",
  parameters: {
    type: "object",
    properties: {
      numero: {
        type: "string",
        description:
          "Numéro complet du ticket, tel que renvoyé par un outil ou donné par l'utilisateur.",
      },
    },
    required: ["numero"],
    additionalProperties: false,
  },
  schema: z.object({ numero: numeroSchema }),
  async run({ numero }, { user }) {
    const ticket = await loadTicket(numero, user);
    if (!ticket) return notFound(numero);
    const { statuses } = await loadLookups(user);

    // Commentaires : publics, plus les commentaires privés de l'utilisateur
    // lui-même (un commentaire privé n'est visible que par son auteur).
    const notes = (ticket.NOTES ?? []).filter(
      (n) => n.PUBLIC || String(n.USRID) === String(user.USRID),
    );
    // Tâches visibles par l'utilisateur (publiques, ou privées à lui).
    const todos = await loadTodos(ticket, user);

    const cat = ticket.CAT ?? {};
    return compact({
      trouve: true,
      numero: ticket.TCKCOD,
      titre: ticket.TITLE,
      description: plainText(ticket.DESCR, 1500),
      statut: ticket.STS?.NAME,
      priorite: ticket.PRI?.NAME,
      service_principal: ticket.SRV?.NAME,
      services_associes: (ticket.SERVICES ?? []).map((s) => s.NAME),
      categorie: [cat.CATNAM, cat.SC1NAM, cat.SC2NAM, cat.SC3NAM]
        .filter(Boolean)
        .join(" > "),
      demandeur: ticket.USRNAM,
      assigne_a: ticket.ASGNAM,
      cree_le: frDate(ticket.CREDAT),
      modifie_le: frDate(ticket.UPDDAT),
      cloture_definitivement_le: frDate(ticket.CLSDAT),
      supprime: ticket.DLTD || null,
      fusionne_avec_d_autres_tickets: ticket.MRGID ? true : null,
      planification: compact({
        debut_prevu: frDate(ticket.DATDEB),
        fin_prevue: frDate(ticket.DATFIN),
        debut_reel: frDate(ticket.DATDEBREEL),
        fin_reelle: frDate(ticket.DATFINREEL),
        temps_prevu_minutes: ticket.TPSPREV,
        temps_reel_minutes: ticket.TPSREEL,
      }),
      en_copie: (ticket.CC ?? []).map((c) => c.USRNAM),
      projets: (ticket.PROJECTS ?? []).map((p) => p.NAME),
      pieces_jointes: (ticket.PJS ?? []).length || null,
      taches: todos.map((t) =>
        compact({ tache: t.LABEL, faite: t.DONE, section: t.SECTION || null }),
      ),
      commentaires: notes.slice(-MAX_NOTES).map((n) =>
        compact({
          par: n.USRNAM,
          le: frDate(n.CREDAT),
          prive: n.PUBLIC ? null : true,
          texte: plainText(n.CMNT),
        }),
      ),
      commentaires_de_statut: (ticket.TRACKCOMMENTS ?? [])
        .slice(-10)
        .map((t) =>
          compact({ le: frDate(t.CREDAT), texte: plainText(t.CMNT) }),
        ),
      deplacements_possibles: allowedTargetStatuses(
        ticket,
        user.USRID,
        statuses,
      ).map((s) => s.NAME),
    });
  },
};

/**
 * Action d'interface : afficher un ticket. Aucune écriture : le numéro est
 * vérifié ici avec les droits de l'utilisateur, puis le front l'ouvre comme
 * un clic (Kanban, ou page « Tickets clôturés »).
 */
const ouvrirTicket = {
  name: "ouvrir_ticket",
  description:
    "Ouvre à l'écran un ticket, quand l'utilisateur demande de l'ouvrir, l'afficher ou y aller. " +
    "Si l'utilisateur désigne un ticket par sa place dans ta dernière liste (« le premier », « le 2e », « le dernier »), passe seulement `position` (1 = premier, -1 = dernier). " +
    "Sinon passe `numero`, un numéro exact renvoyé par un outil ou donné par l'utilisateur ; si tu ne l'as pas, cherche-le d'abord avec rechercher_tickets. " +
    "N'ouvre qu'un seul ticket par réponse.",
  parameters: {
    type: "object",
    properties: {
      numero: { type: "string", description: "Numéro complet du ticket." },
      position: {
        type: "integer",
        description:
          "Place du ticket dans ta dernière liste : 1 = premier, 2 = deuxième, -1 = dernier.",
      },
    },
    additionalProperties: false,
  },
  schema: z
    .object({
      numero: numeroSchema.optional(),
      position: z.coerce.number().int().min(-1).max(50).optional(),
    })
    .refine((a) => a.numero || (a.position != null && a.position !== 0), {
      message: "numero ou position est obligatoire.",
      path: ["numero"],
    }),
  async run(args, { user, addAction, messages }) {
    const ref = resolveTicketRef(args, messages);
    if (ref.erreur) return ref.erreur;

    const ticket = await loadTicket(ref.numero, user);
    if (!ticket) return notFound(ref.numero);

    const location = ticketLocation(ticket);
    if (location === "supprimes") {
      return {
        ouvert: false,
        numero: ticket.TCKCOD,
        message:
          "Ce ticket est supprimé : il ne peut pas être ouvert à l'écran. Dis-le simplement.",
      };
    }

    addAction({
      type: "OPEN_TICKET",
      TCKCOD: ticket.TCKCOD,
      CLOSED: location === "clotures",
    });

    return {
      ouvert: true,
      numero: ticket.TCKCOD,
      titre: ticket.TITLE,
      message:
        (ref.fromPosition
          ? "C'est bien le ticket demandé par l'utilisateur dans ta dernière liste. "
          : "") +
        (location === "clotures"
          ? "Ce ticket est clôturé : la page « Tickets clôturés » s'ouvre à l'écran. Réponds en une phrase courte qui le dit, avec ce numéro."
          : "Sa fiche s'ouvre à l'écran. Réponds en une seule phrase courte qui le dit, avec ce numéro et ce titre, sans rien ajouter."),
    };
  },
};

/* ─────────────────────────────────────────────
   Outils — écriture
───────────────────────────────────────────── */

/**
 * Résout une liste de libellés saisis librement dans `items` (sans
 * doublon). Au premier libellé inconnu ou ambigu, renvoie `erreur` avec les
 * possibilités : rien n'est jamais choisi au hasard.
 * @returns {{ items: object[] } | { erreur: object }}
 */
export function resolveMany(inputs, items, keysOf, { label, plural, nameOf }) {
  const picked = [];
  for (const input of inputs ?? []) {
    const found = matchAll(input, items, keysOf);
    if (found.length !== 1) {
      return {
        erreur: compact({
          message: found.length
            ? `Plusieurs ${plural} correspondent à « ${input} » : demande lequel à l'utilisateur.`
            : `${label} « ${input} » introuvable parmi les ${plural} possibles. N'en invente pas : choisis dans la liste ou demande à l'utilisateur.`,
          possibles: (found.length ? found : items).slice(0, 40).map(nameOf),
        }),
      };
    }
    if (!picked.includes(found[0])) picked.push(found[0]);
  }
  return { items: picked };
}

/** Personnes (noms ou emails) -> utilisateurs actifs existants. */
export async function resolvePeople(inputs, user) {
  if (!inputs?.length) return { items: [] };
  const people = await loadPeople(user);
  const picked = [];
  for (const input of inputs) {
    const found = findPerson(input, people);
    if (!found.person) {
      return {
        erreur: compact({
          message: `${found.erreur} N'invente personne : demande à l'utilisateur de préciser (prénom et nom).`,
          personnes_possibles: found.candidats,
        }),
      };
    }
    if (!picked.includes(found.person)) picked.push(found.person);
  }
  return { items: picked };
}

/** Liste de noms pour un récapitulatif. */
export const namesOf = (list) => list.map((x) => x.NAME).join(", ");

const creerTicket = {
  name: "creer_ticket",
  description:
    "Crée un NOUVEAU ticket (statut « Nouveau ») adressé à un service. " +
    "Ne l'appelle que si l'utilisateur demande de créer un ticket. Il te faut un titre court, une description et le service destinataire ; demande ce qui manque au lieu de l'inventer. " +
    "Facultatif, seulement si l'utilisateur le demande : la priorité, le demandeur (si le ticket est demandé pour quelqu'un d'autre), les personnes en copie, les projets et les services associés. " +
    "Appelle-le directement, sans écrire de récapitulatif toi-même : le premier appel ne crée rien et renvoie `texte_a_afficher`, le récapitulatif à recopier tel quel ; quand l'utilisateur répond « oui », rappelle l'outil avec exactement les mêmes valeurs.",
  parameters: {
    type: "object",
    properties: {
      titre: {
        type: "string",
        description: "Titre court du ticket (255 caractères max).",
      },
      description: {
        type: "string",
        description: "Description de la demande ou du problème.",
      },
      service: {
        type: "string",
        description:
          "Nom du service destinataire (cf. liste des services), ou « mon service » si l'utilisateur le dit.",
      },
      priorite: {
        type: "string",
        description: "Priorité (nom, cf. liste des priorités). Facultatif.",
      },
      demandeur: {
        type: "string",
        description:
          "Prénom et nom du demandeur, si ce n'est pas l'utilisateur lui-même. Facultatif.",
      },
      en_copie: {
        type: "array",
        items: { type: "string" },
        description:
          "Prénoms et noms des personnes à mettre en copie. Facultatif.",
      },
      projets: {
        type: "array",
        items: { type: "string" },
        description:
          "Noms des projets auxquels rattacher le ticket. Facultatif.",
      },
      services_associes: {
        type: "array",
        items: { type: "string" },
        description:
          "Autres services à qui attribuer aussi le ticket. Facultatif.",
      },
    },
    required: ["titre", "description", "service"],
    additionalProperties: false,
  },
  schema: z.object({
    titre: z.string().trim().min(3).max(255),
    description: z.string().trim().min(1).max(2000),
    service: z.string().trim().min(1).max(100),
    priorite: z.string().trim().max(50).optional(),
    demandeur: z.string().trim().max(150).optional(),
    en_copie: z.array(z.string().trim().min(1).max(150)).max(20).optional(),
    projets: z.array(z.string().trim().min(1).max(150)).max(10).optional(),
    services_associes: z
      .array(z.string().trim().min(1).max(100))
      .max(10)
      .optional(),
  }),
  canUse: (user) => Boolean(user.USRID),
  async run(args, { user, addAction, messages }) {
    const { titre, description, service, priorite } = args;
    const lookups = await loadLookups(user);

    // « mon service » : le service dont l'utilisateur est membre, s'il n'y
    // en a qu'un.
    const own = OWN_SERVICE.test(looseText(service).toLowerCase())
      ? myServices(user, lookups)
      : null;
    const srv = own
      ? own.length === 1
        ? own[0]
        : null
      : pickOne(service, lookups.services, (s) => [s.NAME]);
    if (!srv) {
      return {
        cree: false,
        message: own
          ? own.length
            ? "L'utilisateur est membre de plusieurs services : demande-lui lequel."
            : "L'utilisateur n'est membre d'aucun service : demande-lui à quel service adresser le ticket."
          : `Service « ${service} » inconnu ou ambigu : demande à l'utilisateur de choisir dans la liste.`,
        services: (own?.length ? own : lookups.services).map((s) => s.NAME),
      };
    }

    let pri = null;
    if (priorite) {
      pri = pickOne(priorite, lookups.priorities, (p) => [p.CODE, p.NAME]);
      if (!pri) {
        return {
          cree: false,
          message: `Priorité « ${priorite} » inconnue.`,
          priorites: lookups.priorities.map((p) => p.NAME),
        };
      }
    }

    // Demandeur : n'importe quel utilisateur actif (liste « Demandeur » du
    // formulaire) ; par défaut, l'utilisateur lui-même.
    let requester = null;
    if (args.demandeur) {
      const found = await resolvePeople([args.demandeur], user);
      if (found.erreur) return { cree: false, ...found.erreur };
      requester = found.items[0];
      if (String(requester.USRID) === String(user.USRID)) requester = null;
    }
    const requesterId = requester?.USRID ?? user.USRID;

    // En copie : utilisateurs actifs, hors demandeur (comme le formulaire).
    const cc = await resolvePeople(args.en_copie, user);
    if (cc.erreur) return { cree: false, ...cc.erreur };
    const ccPeople = cc.items.filter(
      (p) => String(p.USRID) !== String(requesterId),
    );

    // Projets : ceux de l'utilisateur liés au service destinataire.
    let projects = [];
    if (args.projets?.length) {
      const allowed = projectsForService(await loadMyProjects(user), srv.SRVID);
      if (!allowed.length) {
        return {
          cree: false,
          message: `L'utilisateur n'a aucun projet lié au service ${srv.NAME} : le ticket ne peut pas y être rattaché. Dis-le simplement.`,
        };
      }
      const found = resolveMany(args.projets, allowed, (p) => [p.NAME], {
        label: "Projet",
        plural: "projets",
        nameOf: (p) => p.NAME,
      });
      if (found.erreur) return { cree: false, ...found.erreur };
      projects = found.items;
    }

    // Services associés : réservés aux membres d'un service (le champ
    // n'apparaît qu'à eux dans le formulaire de création).
    let extraServices = [];
    if (args.services_associes?.length) {
      if (!myServices(user, lookups).length) {
        return {
          cree: false,
          message:
            "Seuls les membres d'un service peuvent attribuer un ticket à plusieurs services : dis-le à l'utilisateur et propose un seul service.",
        };
      }
      const found = resolveMany(
        args.services_associes,
        lookups.services.filter((s) => s.SRVID !== srv.SRVID),
        (s) => [s.NAME],
        { label: "Service", plural: "services", nameOf: (s) => s.NAME },
      );
      if (found.erreur) return { cree: false, ...found.erreur };
      extraServices = found.items;
    }

    const newStatus = lookups.statuses.find((s) => s.CODE === NEW_CODE);
    const recapitulatif = compact({
      titre,
      description,
      service: srv.NAME,
      services_associes: extraServices.map((s) => s.NAME),
      priorite: pri?.NAME,
      demandeur: requester?.NAME,
      en_copie: ccPeople.map((p) => p.NAME),
      projets: projects.map((p) => p.NAME),
      statut: newStatus?.NAME ?? "Nouveau",
    });

    if (!isConfirmedCreation(messages, titre)) {
      return {
        cree: false,
        a_confirmer: true,
        recapitulatif,
        message:
          "Rien n'est encore créé. Réponds en recopiant exactement `texte_a_afficher`, sans rien ajouter.",
        texte_a_afficher: [
          "Je vais créer ce ticket :",
          `- Titre : « ${titre} »`,
          `- Service : ${srv.NAME}`,
          extraServices.length
            ? `- Services associés : ${namesOf(extraServices)}`
            : null,
          pri ? `- Priorité : ${pri.NAME}` : null,
          requester ? `- Demandeur : ${requester.NAME}` : null,
          ccPeople.length ? `- En copie : ${namesOf(ccPeople)}` : null,
          projects.length ? `- Projets : ${namesOf(projects)}` : null,
          `- Description : ${description}`,
          "",
          "Je le crée ? Réponds « oui » pour confirmer.",
        ]
          .filter((line) => line !== null)
          .join("\n"),
      };
    }

    // Garde-fou anti-doublon : même titre créé par l'utilisateur (ou pour
    // le même demandeur) il y a moins de 10 minutes (ex. un « oui » répété).
    const recentLimit = Date.now() - 10 * 60 * 1000;
    const duplicate = (await loadTickets(user)).find(
      (t) =>
        [String(user.USRID), String(requesterId)].includes(String(t.CREUSR)) &&
        looseText(t.TITLE) === looseText(titre) &&
        new Date(t.CREDAT).getTime() >= recentLimit,
    );
    if (duplicate) {
      return {
        cree: false,
        deja_cree: true,
        numero: duplicate.TCKCOD,
        message: `Ce ticket a déjà été créé (${duplicate.TCKCOD}) : ne le recrée pas.`,
      };
    }

    const body = v.ticketCreateSchema.parse(
      compact({
        TITLE: titre,
        DESCR: description,
        SRVID: srv.SRVID,
        PRIID: pri?.PRIID,
        STSID: newStatus?.STSID,
        USRID: requester?.USRID,
        // Comme le formulaire : assigné au premier membre du service.
        ASGUSR: srv.MEMBERS?.[0]?.USRID,
        CCUSRIDS: ccPeople.map((p) => p.USRID),
        PRJIDS: projects.map((p) => p.PRJID),
        SRVIDS: extraServices.map((s) => s.SRVID),
      }),
    );
    const created = await createTicketAs(body, user.USRID);
    invalidateTickets(user);

    // Ticket créé pour quelqu'un d'autre : l'utilisateur peut ne pas y avoir
    // accès (ni demandeur, ni membre du service, ni en copie) ; on ne
    // l'ouvre que s'il le voit.
    const visible = !requester || (await loadTicket(created.TCKCOD, user));
    if (visible) {
      addAction({ type: "OPEN_TICKET", TCKCOD: created.TCKCOD, CLOSED: false });
    }

    return {
      cree: true,
      numero: created.TCKCOD,
      titre: created.TITLE,
      service: created.SRV?.NAME ?? srv.NAME,
      statut: created.STS?.NAME,
      message: `Le ticket est créé${visible ? " et s'ouvre à l'écran" : ""} ; les membres du service sont prévenus par email. Réponds en une phrase courte qui le dit, avec ce numéro, sans rien ajouter.`,
    };
  },
};

const deplacerTicket = {
  name: "deplacer_ticket",
  description:
    "Change le statut d'un ticket (le déplace dans une autre colonne du Kanban), quand l'utilisateur le demande explicitement. " +
    "Les droits sont ceux du Kanban : si le déplacement n'est pas autorisé, l'outil le dit et donne les statuts possibles. " +
    "Mettre « En attente » exige un commentaire expliquant ce qui est attendu : demande-le à l'utilisateur s'il ne l'a pas donné. " +
    "Si l'utilisateur désigne le ticket par sa place dans ta dernière liste, passe `position` au lieu de `numero`.",
  parameters: {
    type: "object",
    properties: {
      numero: { type: "string", description: "Numéro complet du ticket." },
      position: {
        type: "integer",
        description:
          "Place du ticket dans ta dernière liste : 1 = premier, -1 = dernier.",
      },
      statut: {
        type: "string",
        description: "Statut cible (nom ou code, cf. liste des statuts).",
      },
      commentaire: {
        type: "string",
        description:
          "Commentaire du changement de statut (obligatoire pour la mise en attente).",
      },
    },
    required: ["statut"],
    additionalProperties: false,
  },
  schema: z
    .object({
      numero: numeroSchema.optional(),
      position: z.coerce.number().int().min(-1).max(50).optional(),
      statut: z.string().trim().min(1).max(50),
      commentaire: z.string().trim().max(4000).optional(),
    })
    .refine((a) => a.numero || (a.position != null && a.position !== 0), {
      message: "numero ou position est obligatoire.",
      path: ["numero"],
    }),
  canUse: (user) => Boolean(user.USRID),
  async run(args, { user, messages }) {
    const ref = resolveTicketRef(args, messages);
    if (ref.erreur) return { deplace: false, ...ref.erreur };

    const ticket = await loadTicket(ref.numero, user);
    if (!ticket) return { deplace: false, ...notFound(ref.numero) };

    const { statuses } = await loadLookups(user);
    const target = pickOne(args.statut, statuses, (s) => [s.CODE, s.NAME]);
    if (!target) {
      return {
        deplace: false,
        message: `Statut « ${args.statut} » inconnu ou ambigu.`,
        statuts_possibles: statuses.map((s) => s.NAME),
      };
    }

    if (!userRequestedStatus(messages, target)) {
      return {
        deplace: false,
        non_demande: true,
        numero: ticket.TCKCOD,
        statut_actuel: ticket.STS?.NAME,
        message: `L'utilisateur n'a pas demandé de passer ce ticket en « ${target.NAME} » : ne change pas le statut. Si tu penses que c'est utile, demande-lui d'abord sa permission ; sinon réponds à sa vraie demande.`,
      };
    }

    if (target.STSID === ticket.STS?.STSID) {
      return {
        deplace: false,
        numero: ticket.TCKCOD,
        message: `Le ticket est déjà au statut « ${target.NAME} ».`,
      };
    }

    const allowed = allowedTargetStatuses(ticket, user.USRID, statuses);
    if (!allowed.some((s) => s.STSID === target.STSID)) {
      return {
        deplace: false,
        non_autorise: true,
        numero: ticket.TCKCOD,
        statut_actuel: ticket.STS?.NAME,
        deplacements_possibles: allowed.map((s) => s.NAME),
        message: ticket.CLSDAT
          ? "Ce ticket est clôturé définitivement : il est en consultation seule."
          : allowed.length
            ? `L'utilisateur ne peut pas passer ce ticket en « ${target.NAME} » : seuls les statuts listés sont possibles.`
            : "L'utilisateur n'a pas le droit de déplacer ce ticket (réservé aux membres du service concerné ; le demandeur peut seulement basculer son ticket entre Résolu et Clôturé).",
      };
    }

    const commentaire = args.commentaire?.trim() || null;
    if (target.CODE === WAIT_CODE && !commentaire) {
      return {
        deplace: false,
        commentaire_requis: true,
        numero: ticket.TCKCOD,
        message:
          "Pour mettre un ticket en attente, un commentaire est obligatoire : demande à l'utilisateur ce qui est attendu, puis rappelle l'outil avec `commentaire`.",
      };
    }

    const body = v.ticketUpdateSchema.parse({
      TCKNUM: ticket.TCKCOD,
      STSID: target.STSID,
      CMNT: commentaire,
    });
    const updated = await updateTicketAs(body, user.USRID);
    invalidateTickets(user);

    return compact({
      deplace: true,
      numero: ticket.TCKCOD,
      titre: ticket.TITLE,
      ancien_statut: ticket.STS?.NAME,
      nouveau_statut: updated?.STS?.NAME ?? target.NAME,
      tickets_fusionnes_deplaces_aussi: ticket.MRGID ? true : null,
      message:
        "C'est fait (le Kanban se met à jour automatiquement). Réponds en une phrase courte : le ticket, son ancien et son nouveau statut, sans rien ajouter.",
    });
  },
};

export const tools = [
  rechercherTickets,
  lireTicket,
  ouvrirTicket,
  creerTicket,
  deplacerTicket,
];
