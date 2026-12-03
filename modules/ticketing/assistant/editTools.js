import { z } from "zod";
import * as v from "../validators.js";
import { updateTicketAs, createTodoAs, updateTodoAs } from "../controllers.js";
import {
  looseText,
  pickOne,
  loadMyCategories,
  resolveCategoryPath,
  categoryPaths,
  loadMyProjects,
  projectsForService,
} from "./references.js";
import {
  NEW_CODE,
  compact,
  numeroSchema,
  loadLookups,
  loadTicket,
  loadTodos,
  myServices,
  notFound,
  invalidateTickets,
  resolveTicketRef,
  resolveMany,
  resolvePeople,
  namesOf,
  isAffirmative,
} from "./tools.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — outils de modification d'un ticket

   - options_ticket (lecture) : ce que l'utilisateur peut modifier sur un
     ticket et les valeurs EXISTANTES possibles (priorités, services,
     catégories, projets) ;
   - modifier_ticket : demandeur, personnes en copie, service principal,
     services associés, priorité, catégorie (et sous-catégories), projets ;
     après CONFIRMATION explicite d'un récapitulatif, comme creer_ticket ;
   - gerer_taches : ajoute des tâches au ticket ou les marque faites.

   Aucune valeur n'est inventée : chaque libellé est rapproché des
   référentiels de l'application (cf. references.js) ; inconnu ou ambigu,
   l'outil refuse et renvoie les possibilités. Les droits sont ceux du
   formulaire de ticket (useTicketFormVisibility / TicketInformationSection
   côté front, cf. editableFields), et l'écriture passe par les mêmes
   fonctions que les routes PUT / et POST|PUT /todo (updateTicketAs,
   createTodoAs, updateTodoAs) : contrôles de l'API, journal des
   changements, temps réel et emails identiques à une action à l'écran.
═══════════════════════════════════════════════════════════════ */

const MAX_CATEGORY_PATHS = 120;

/** Champs de modifier_ticket, regroupés comme dans le formulaire. */
const FIELD_LABELS = {
  demandeur: "le demandeur",
  en_copie: "les personnes en copie",
  service: "le service principal",
  services_associes: "les services associés",
  priorite: "la priorité",
  categorie: "la catégorie",
  projets: "les projets",
};

/**
 * Ce que l'utilisateur peut modifier sur le ticket, d'après les règles du
 * formulaire de ticket :
 * - ticket supprimé ou clôturé définitivement : rien ;
 * - membre d'un service attribué (MYSRV, section « Classification ») :
 *   demandeur, copie, services associés, projets, priorité ; service
 *   principal et catégorie seulement pour le service PRINCIPAL
 *   (MYPRIMARYSRV, revérifié par l'API) ;
 * - demandeur d'un ticket encore « Nouveau » (bloc de saisie) : demandeur,
 *   service, copie ; services associés s'il est membre d'un service ;
 * - sinon : rien.
 * Tâches : membres d'un service attribué (TicketTodoList canManage).
 * @returns {{ fields: string[], tasks: boolean, reason?: string }}
 */
export function editableFields(ticket, USRID, { isServiceMember = false } = {}) {
  if (!ticket) return { fields: [], tasks: false };
  if (ticket.DLTD) {
    return { fields: [], tasks: false, reason: "Ce ticket est supprimé : il ne peut plus être modifié." };
  }
  if (ticket.CLSDAT) {
    return { fields: [], tasks: false, reason: "Ce ticket est clôturé définitivement : il est en consultation seule." };
  }
  if (ticket.MYSRV) {
    const fields = ["demandeur", "en_copie", "services_associes", "projets", "priorite"];
    if (ticket.MYPRIMARYSRV) fields.push("service", "categorie");
    return { fields, tasks: true };
  }
  const isMine = USRID != null && String(ticket.CREUSR) === String(USRID);
  if (isMine && ticket.STS?.CODE === NEW_CODE) {
    const fields = ["demandeur", "service", "en_copie"];
    if (isServiceMember) fields.push("services_associes");
    return { fields, tasks: false };
  }
  return {
    fields: [],
    tasks: false,
    reason: isMine
      ? "Le ticket a été pris en charge : seuls les membres du service concerné peuvent maintenant le modifier."
      : "Seuls les membres du service concerné (ou le demandeur tant que le ticket est « Nouveau ») peuvent modifier ce ticket.",
  };
}

/** Chemin de catégorie actuel du ticket, ex. "Matériel > Imprimante". */
function currentCategory(ticket) {
  const c = ticket.CAT ?? {};
  return [c.CATNAM, c.SC1NAM, c.SC2NAM, c.SC3NAM].filter(Boolean).join(" > ");
}

/** Charge un ticket désigné par numéro ou position, avec les droits. */
async function loadTarget(args, user, lookups, messages) {
  const ref = resolveTicketRef(args, messages);
  if (ref.erreur) return { erreur: ref.erreur };
  const ticket = await loadTicket(ref.numero, user);
  if (!ticket) return { erreur: notFound(ref.numero) };
  const rights = editableFields(ticket, user.USRID, {
    isServiceMember: myServices(user, lookups).length > 0,
  });
  return { ticket, rights };
}

const ticketRefProperties = {
  numero: { type: "string", description: "Numéro complet du ticket." },
  position: {
    type: "integer",
    description: "Place du ticket dans ta dernière liste : 1 = premier, -1 = dernier.",
  },
};
const ticketRefSchema = {
  numero: numeroSchema.optional(),
  position: z.coerce.number().int().min(-1).max(50).optional(),
};
const hasTicketRef = (a) => a.numero || (a.position != null && a.position !== 0);
const ticketRefRequired = { message: "numero ou position est obligatoire.", path: ["numero"] };

const stringList = (max = 20) =>
  z.array(z.string().trim().min(1).max(150)).max(max).optional();

/* ─────────────────────────────────────────────
   options_ticket
───────────────────────────────────────────── */

const optionsTicket = {
  name: "options_ticket",
  description:
    "Indique ce que l'utilisateur peut modifier sur un ticket et les valeurs EXISTANTES possibles : priorités, services, catégories et sous-catégories, projets. " +
    "À appeler avant de catégoriser, prioriser ou rattacher un ticket à un projet : tu ne dois choisir QUE parmi ces valeurs, jamais en inventer. " +
    "Avec `categorie`, ne liste que les sous-catégories de cette catégorie.",
  parameters: {
    type: "object",
    properties: {
      ...ticketRefProperties,
      categorie: {
        type: "string",
        description: "Nom d'une catégorie existante, pour voir seulement ses sous-catégories. Facultatif.",
      },
    },
    additionalProperties: false,
  },
  schema: z
    .object({ ...ticketRefSchema, categorie: z.string().trim().max(100).optional() })
    .refine(hasTicketRef, ticketRefRequired),
  canUse: (user) => Boolean(user.USRID),
  async run(args, { user, messages }) {
    const lookups = await loadLookups(user);
    const target = await loadTarget(args, user, lookups, messages);
    if (target.erreur) return target.erreur;
    const { ticket, rights } = target;

    const canEdit = (field) => rights.fields.includes(field);
    const result = {
      numero: ticket.TCKCOD,
      titre: ticket.TITLE,
      champs_modifiables: rights.fields.map((f) => FIELD_LABELS[f]),
      peut_gerer_les_taches: rights.tasks,
      remarque: rights.reason ?? null,
      valeurs_actuelles: compact({
        demandeur: ticket.USRNAM,
        en_copie: (ticket.CC ?? []).map((c) => c.USRNAM),
        service_principal: ticket.SRV?.NAME,
        services_associes: (ticket.SERVICES ?? []).map((s) => s.NAME),
        priorite: ticket.PRI?.NAME,
        categorie: currentCategory(ticket),
        projets: (ticket.PROJECTS ?? []).map((p) => p.NAME),
      }),
    };

    if (canEdit("priorite")) {
      result.priorites_possibles = lookups.priorities.map((p) => p.NAME);
    }
    if (canEdit("service") || canEdit("services_associes")) {
      result.services_possibles = lookups.services.map((s) => s.NAME);
    }
    if (canEdit("projets")) {
      result.projets_possibles = projectsForService(
        await loadMyProjects(user),
        ticket.SRV?.SRVID,
      ).map((p) => p.NAME);
    }
    if (canEdit("categorie")) {
      let tree = await loadMyCategories(user);
      if (args.categorie) {
        const cat = pickOne(args.categorie, tree, (n) => [n.name]);
        if (!cat) {
          result.categorie_inconnue = `« ${args.categorie} » n'est pas une catégorie existante.`;
          result.categories_possibles = tree.map((n) => n.name);
          return compact(result);
        }
        tree = [cat];
      }
      const paths = categoryPaths(tree);
      if (paths.length <= MAX_CATEGORY_PATHS) {
        result.categories_possibles = paths;
      } else {
        result.categories_possibles = tree.map((n) => n.name);
        result.remarque_categories =
          "Liste réduite aux catégories : rappelle options_ticket avec `categorie` pour voir ses sous-catégories.";
      }
    }
    if (rights.fields.includes("demandeur") || rights.fields.includes("en_copie")) {
      result.personnes =
        "Toute personne active de l'entreprise : donne son prénom et son nom, l'outil vérifie qu'elle existe.";
    }
    return compact(result);
  },
};

/* ─────────────────────────────────────────────
   modifier_ticket
───────────────────────────────────────────── */

/** Libellés des lignes du récapitulatif (relues par guard.js). */
export const RECAP_LABELS = {
  demandeur: "Demandeur",
  service: "Service principal",
  priorite: "Priorité",
  categorie: "Catégorie",
  ajouter_en_copie: "Ajout en copie",
  retirer_de_copie: "Retrait de la copie",
  ajouter_services_associes: "Ajout de services associés",
  retirer_services_associes: "Retrait de services associés",
  ajouter_projets: "Ajout aux projets",
  retirer_projets: "Retrait des projets",
};

export const MODIFY_RECAP_INTRO = "Je vais modifier le ticket";

/**
 * La modification est-elle confirmée ? De façon déterministe : le DERNIER
 * message de l'utilisateur est une approbation, et la dernière réponse de
 * l'assistant contient le numéro du ticket et EXACTEMENT les changements
 * à faire (on ne confirme que ce qui a été montré).
 */
export function isConfirmedModification(messages = [], numero = "", changeLines = []) {
  const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content;
  if (!isAffirmative(lastUser)) return false;
  const lastReply = looseText(
    [...messages].reverse().find((m) => m.role === "assistant")?.content,
  );
  return (
    Boolean(numero) &&
    lastReply.includes(looseText(numero)) &&
    changeLines.every((line) => lastReply.includes(looseText(line)))
  );
}

/** Éléments d'une liste actuelle désignés par leur nom (retraits). */
function pickCurrent(inputs, current, label) {
  return resolveMany(inputs, current, (x) => [x.NAME], {
    label,
    plural: "éléments actuels",
    nameOf: (x) => x.NAME,
  });
}

const modifierTicket = {
  name: "modifier_ticket",
  description:
    "Modifie un ticket existant : demandeur, personnes en copie (ajout/retrait), service principal, services associés (ajout/retrait), priorité, catégorie et sous-catégories, projets (ajout/retrait). " +
    "Ne passe QUE les champs que l'utilisateur veut changer, avec des valeurs existantes (cf. options_ticket) : n'invente jamais une catégorie, un projet, un service ou une personne. " +
    "Appelle-le directement, sans écrire de récapitulatif toi-même : le premier appel ne modifie rien et renvoie `texte_a_afficher`, à recopier tel quel ; quand l'utilisateur répond « oui », rappelle l'outil avec exactement les mêmes valeurs. " +
    "Si l'utilisateur désigne le ticket par sa place dans ta dernière liste, passe `position` au lieu de `numero`.",
  parameters: {
    type: "object",
    properties: {
      ...ticketRefProperties,
      demandeur: { type: "string", description: "Prénom et nom du nouveau demandeur." },
      ajouter_en_copie: {
        type: "array",
        items: { type: "string" },
        description: "Prénoms et noms des personnes à mettre en copie.",
      },
      retirer_de_copie: {
        type: "array",
        items: { type: "string" },
        description: "Noms des personnes à retirer de la copie.",
      },
      service: { type: "string", description: "Nouveau service principal (nom existant)." },
      ajouter_services_associes: {
        type: "array",
        items: { type: "string" },
        description: "Services à associer au ticket (noms existants).",
      },
      retirer_services_associes: {
        type: "array",
        items: { type: "string" },
        description: "Services associés à retirer.",
      },
      priorite: { type: "string", description: "Nouvelle priorité (nom existant)." },
      categorie: { type: "string", description: "Catégorie (nom existant)." },
      sous_categorie_1: { type: "string", description: "Sous-catégorie 1 (nom existant, dans la catégorie)." },
      sous_categorie_2: { type: "string", description: "Sous-catégorie 2 (nom existant, dans la sous-catégorie 1)." },
      sous_categorie_3: { type: "string", description: "Sous-catégorie 3 (nom existant, dans la sous-catégorie 2)." },
      ajouter_projets: {
        type: "array",
        items: { type: "string" },
        description: "Projets auxquels rattacher le ticket (noms existants).",
      },
      retirer_projets: {
        type: "array",
        items: { type: "string" },
        description: "Projets dont détacher le ticket.",
      },
    },
    additionalProperties: false,
  },
  schema: z
    .object({
      ...ticketRefSchema,
      demandeur: z.string().trim().min(1).max(150).optional(),
      ajouter_en_copie: stringList(),
      retirer_de_copie: stringList(),
      service: z.string().trim().min(1).max(100).optional(),
      ajouter_services_associes: stringList(10),
      retirer_services_associes: stringList(10),
      priorite: z.string().trim().min(1).max(50).optional(),
      categorie: z.string().trim().min(1).max(100).optional(),
      sous_categorie_1: z.string().trim().min(1).max(100).optional(),
      sous_categorie_2: z.string().trim().min(1).max(100).optional(),
      sous_categorie_3: z.string().trim().min(1).max(100).optional(),
      ajouter_projets: stringList(10),
      retirer_projets: stringList(10),
    })
    .refine(hasTicketRef, ticketRefRequired),
  canUse: (user) => Boolean(user.USRID),
  async run(args, { user, messages }) {
    const lookups = await loadLookups(user);
    const target = await loadTarget(args, user, lookups, messages);
    if (target.erreur) return { modifie: false, ...target.erreur };
    const { ticket, rights } = target;

    const has = (list) => Boolean(list?.length);
    const requested = compact({
      demandeur: args.demandeur ? true : null,
      en_copie: has(args.ajouter_en_copie) || has(args.retirer_de_copie) || null,
      service: args.service ? true : null,
      services_associes:
        has(args.ajouter_services_associes) || has(args.retirer_services_associes) || null,
      priorite: args.priorite ? true : null,
      categorie:
        args.categorie || args.sous_categorie_1 || args.sous_categorie_2 || args.sous_categorie_3
          ? true
          : null,
      projets: has(args.ajouter_projets) || has(args.retirer_projets) || null,
    });
    const fields = Object.keys(requested);
    if (!fields.length) {
      return {
        modifie: false,
        message: "Aucune modification demandée : demande à l'utilisateur ce qu'il veut changer.",
      };
    }

    const refused = fields.filter((f) => !rights.fields.includes(f));
    if (refused.length) {
      return compact({
        modifie: false,
        non_autorise: true,
        numero: ticket.TCKCOD,
        message:
          rights.reason ??
          `L'utilisateur ne peut pas modifier ${refused.map((f) => FIELD_LABELS[f]).join(", ")} sur ce ticket${
            refused.some((f) => f === "categorie" || f === "service")
              ? " (réservé au service principal du ticket)"
              : ""
          }.`,
        champs_modifiables: rights.fields.map((f) => FIELD_LABELS[f]),
      });
    }

    const body = { TCKNUM: ticket.TCKCOD };
    const changes = [];
    const fail = (erreur) => ({ modifie: false, numero: ticket.TCKCOD, ...erreur });

    // Demandeur
    let requesterId = ticket.CREUSR;
    if (args.demandeur) {
      const found = await resolvePeople([args.demandeur], user);
      if (found.erreur) return fail(found.erreur);
      const person = found.items[0];
      if (String(person.USRID) !== String(ticket.CREUSR)) {
        requesterId = person.USRID;
        body.USRID = person.USRID;
        changes.push(`${RECAP_LABELS.demandeur} : ${ticket.USRNAM || "—"} → ${person.NAME}`);
      }
    }

    // Service principal (comme le formulaire : réassigné au premier membre
    // du nouveau service ; l'utilisateur peut perdre l'accès au ticket).
    let srvId = ticket.SRV?.SRVID ?? null;
    let serviceChanged = false;
    if (args.service) {
      const srv = pickOne(args.service, lookups.services, (s) => [s.NAME]);
      if (!srv) {
        return fail({
          message: `Service « ${args.service} » inconnu ou ambigu : n'en invente pas, demande à l'utilisateur de choisir dans la liste.`,
          services_possibles: lookups.services.map((s) => s.NAME),
        });
      }
      if (srv.SRVID !== srvId) {
        serviceChanged = true;
        srvId = srv.SRVID;
        body.SRVID = srv.SRVID;
        body.SRVCHD = true;
        if (srv.MEMBERS?.[0]?.USRID) body.ASGUSR = srv.MEMBERS[0].USRID;
        changes.push(`${RECAP_LABELS.service} : ${ticket.SRV?.NAME || "—"} → ${srv.NAME}`);
      }
    }

    // Priorité
    if (args.priorite) {
      const pri = pickOne(args.priorite, lookups.priorities, (p) => [p.CODE, p.NAME]);
      if (!pri) {
        return fail({
          message: `Priorité « ${args.priorite} » inconnue : choisis parmi les priorités existantes.`,
          priorites_possibles: lookups.priorities.map((p) => p.NAME),
        });
      }
      if (pri.PRIID !== ticket.PRI?.PRIID) {
        body.PRIID = pri.PRIID;
        changes.push(`${RECAP_LABELS.priorite} : ${ticket.PRI?.NAME || "aucune"} → ${pri.NAME}`);
      }
    }

    // Catégorie : chaque niveau doit exister sous le précédent. Un niveau
    // inférieur seul garde les niveaux supérieurs actuels du ticket.
    if (requested.categorie) {
      const cat = ticket.CAT ?? {};
      const given = [args.categorie, args.sous_categorie_1, args.sous_categorie_2, args.sous_categorie_3];
      const current = [cat.CATNAM, cat.SC1NAM, cat.SC2NAM, cat.SC3NAM];
      const deepest = given.findLastIndex(Boolean);
      const levels = given.slice(0, deepest + 1).map((g, i) => g || current[i] || null);
      if (levels.some((l) => !l)) {
        return fail({
          message: "Il manque un niveau de catégorie au-dessus de celui donné : demande la catégorie complète à l'utilisateur.",
        });
      }
      const resolved = resolveCategoryPath(levels, await loadMyCategories(user));
      if (resolved.erreur) {
        return fail({
          message: resolved.erreur,
          niveau: resolved.niveau,
          choix_possibles: resolved.choix,
        });
      }
      const [CATID = null, SC1ID = null, SC2ID = null, SC3ID = null] = resolved.ids;
      const before = currentCategory(ticket);
      const after = resolved.names.join(" > ");
      if (looseText(before) !== looseText(after)) {
        Object.assign(body, { CATID, SC1ID, SC2ID, SC3ID });
        changes.push(`${RECAP_LABELS.categorie} : ${before || "aucune"} → ${after}`);
      }
    }

    // Personnes en copie (jamais le demandeur, comme le formulaire).
    if (requested.en_copie || body.USRID) {
      const currentCc = (ticket.CC ?? []).map((c) => ({ USRID: c.USRID, NAME: c.USRNAM }));
      const added = await resolvePeople(args.ajouter_en_copie, user);
      if (added.erreur) return fail(added.erreur);
      const removed = pickCurrent(args.retirer_de_copie, currentCc, "Personne en copie");
      if (removed.erreur) return fail(removed.erreur);

      const isRequester = (p) => String(p.USRID) === String(requesterId);
      const removedIds = new Set(removed.items.map((p) => String(p.USRID)));
      const kept = currentCc.filter((p) => !removedIds.has(String(p.USRID)));
      const newOnes = added.items.filter(
        (p) => !isRequester(p) && !kept.some((k) => String(k.USRID) === String(p.USRID)),
      );
      const next = [...kept.filter((p) => !isRequester(p)), ...newOnes];
      const dropped = currentCc.filter(
        (p) => !next.some((n) => String(n.USRID) === String(p.USRID)),
      );
      if (newOnes.length || dropped.length) {
        body.CCUSRIDS = next.map((p) => p.USRID);
        if (newOnes.length) changes.push(`${RECAP_LABELS.ajouter_en_copie} : ${namesOf(newOnes)}`);
        if (dropped.length) changes.push(`${RECAP_LABELS.retirer_de_copie} : ${namesOf(dropped)}`);
      }
    }

    // Services associés (jamais le service principal).
    if (requested.services_associes || serviceChanged) {
      const currentSrv = (ticket.SERVICES ?? []).map((s) => ({ SRVID: s.SRVID, NAME: s.NAME }));
      const added = resolveMany(
        args.ajouter_services_associes,
        lookups.services.filter((s) => s.SRVID !== srvId),
        (s) => [s.NAME],
        { label: "Service", plural: "services", nameOf: (s) => s.NAME },
      );
      if (added.erreur) return fail(added.erreur);
      const removed = pickCurrent(args.retirer_services_associes, currentSrv, "Service associé");
      if (removed.erreur) return fail(removed.erreur);

      const removedIds = new Set(removed.items.map((s) => s.SRVID));
      const kept = currentSrv.filter((s) => !removedIds.has(s.SRVID) && s.SRVID !== srvId);
      const newOnes = added.items.filter((s) => !kept.some((k) => k.SRVID === s.SRVID));
      const next = [...kept, ...newOnes];
      const dropped = currentSrv.filter((s) => !next.some((n) => n.SRVID === s.SRVID));
      if (newOnes.length || dropped.length) {
        body.SRVIDS = next.map((s) => s.SRVID);
        if (newOnes.length) changes.push(`${RECAP_LABELS.ajouter_services_associes} : ${namesOf(newOnes)}`);
        if (dropped.length) changes.push(`${RECAP_LABELS.retirer_services_associes} : ${namesOf(dropped)}`);
      }
    }

    // Projets : ajout parmi les projets de l'utilisateur liés au service du
    // ticket ; retrait parmi ceux qu'il voit (les autres sont conservés,
    // comme hiddenProjectIdsRef côté front).
    if (requested.projets) {
      const mine = await loadMyProjects(user);
      const allowed = projectsForService(mine, srvId);
      const currentPrj = (ticket.PROJECTS ?? []).map((p) => ({ PRJID: p.PRJID, NAME: p.NAME }));
      if (has(args.ajouter_projets) && !allowed.length) {
        return fail({
          message: `L'utilisateur n'a aucun projet lié au service de ce ticket : il ne peut pas l'y rattacher. Dis-le simplement.`,
        });
      }
      const added = resolveMany(args.ajouter_projets, allowed, (p) => [p.NAME], {
        label: "Projet",
        plural: "projets",
        nameOf: (p) => p.NAME,
      });
      if (added.erreur) return fail(added.erreur);
      const removable = currentPrj.filter((p) => mine.some((m) => m.PRJID === p.PRJID));
      const removed = pickCurrent(args.retirer_projets, removable, "Projet rattaché");
      if (removed.erreur) return fail(removed.erreur);

      const removedIds = new Set(removed.items.map((p) => p.PRJID));
      const kept = currentPrj.filter((p) => !removedIds.has(p.PRJID));
      const newOnes = added.items.filter((p) => !kept.some((k) => k.PRJID === p.PRJID));
      if (newOnes.length || removed.items.length) {
        body.PRJIDS = [...kept, ...newOnes].map((p) => p.PRJID);
        if (newOnes.length) changes.push(`${RECAP_LABELS.ajouter_projets} : ${namesOf(newOnes)}`);
        if (removed.items.length) changes.push(`${RECAP_LABELS.retirer_projets} : ${namesOf(removed.items)}`);
      }
    }

    if (!changes.length) {
      return {
        modifie: false,
        rien_a_changer: true,
        numero: ticket.TCKCOD,
        message: "Le ticket a déjà ces valeurs : rien à modifier. Dis-le simplement.",
      };
    }

    if (!isConfirmedModification(messages, ticket.TCKCOD, changes)) {
      return {
        modifie: false,
        a_confirmer: true,
        numero: ticket.TCKCOD,
        message:
          "Rien n'est encore modifié. Réponds en recopiant exactement `texte_a_afficher`, sans rien ajouter.",
        texte_a_afficher: [
          `${MODIFY_RECAP_INTRO} ${ticket.TCKCOD} (« ${ticket.TITLE} ») :`,
          ...changes.map((c) => `- ${c}`),
          serviceChanged
            ? "\nLe ticket sera transféré au nouveau service : selon tes attributions, tu pourrais ne plus y avoir accès."
            : null,
          "",
          "Je fais ces modifications ? Réponds « oui » pour confirmer.",
        ]
          .filter((line) => line !== null)
          .join("\n"),
      };
    }

    await updateTicketAs(v.ticketUpdateSchema.parse(body), user.USRID);
    invalidateTickets(user);

    return {
      modifie: true,
      numero: ticket.TCKCOD,
      modifications: changes,
      message:
        "C'est fait (le ticket se met à jour à l'écran). Réponds en une phrase courte qui dit que le ticket a été modifié, avec ce numéro, sans rien ajouter.",
    };
  },
};

/* ─────────────────────────────────────────────
   gerer_taches
───────────────────────────────────────────── */

const gererTaches = {
  name: "gerer_taches",
  description:
    "Ajoute des tâches (liste de choses à faire) à un ticket et/ou marque des tâches existantes comme faites, quand l'utilisateur le demande. " +
    "Les tâches à ajouter sont celles que l'utilisateur a énoncées, formulées brièvement : n'en ajoute pas d'autres. " +
    "Réservé aux membres du service du ticket : l'outil vérifie. Si l'utilisateur désigne le ticket par sa place dans ta dernière liste, passe `position`.",
  parameters: {
    type: "object",
    properties: {
      ...ticketRefProperties,
      ajouter: {
        type: "array",
        items: { type: "string" },
        description: "Libellés des tâches à ajouter (500 caractères max chacun).",
      },
      terminer: {
        type: "array",
        items: { type: "string" },
        description: "Libellés (ou début des libellés) des tâches existantes à marquer comme faites.",
      },
    },
    additionalProperties: false,
  },
  schema: z
    .object({
      ...ticketRefSchema,
      ajouter: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
      terminer: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
    })
    .refine(hasTicketRef, ticketRefRequired)
    .refine((a) => a.ajouter?.length || a.terminer?.length, {
      message: "ajouter ou terminer est obligatoire.",
      path: ["ajouter"],
    }),
  canUse: (user) => Boolean(user.USRID),
  async run(args, { user, messages }) {
    const lookups = await loadLookups(user);
    const target = await loadTarget(args, user, lookups, messages);
    if (target.erreur) return { fait: false, ...target.erreur };
    const { ticket, rights } = target;

    if (!rights.tasks) {
      return {
        fait: false,
        non_autorise: true,
        numero: ticket.TCKCOD,
        message:
          rights.reason ??
          "Seuls les membres du service concerné peuvent gérer les tâches de ce ticket. Dis-le simplement.",
      };
    }

    const todos = await loadTodos(ticket, user);
    const asItems = todos.map((t) => ({ ...t, NAME: t.LABEL }));

    // Tâches à terminer : uniquement des tâches existantes, désignées sans
    // ambiguïté.
    const toFinish = resolveMany(args.terminer, asItems, (t) => [t.LABEL], {
      label: "Tâche",
      plural: "tâches du ticket",
      nameOf: (t) => t.LABEL,
    });
    if (toFinish.erreur) return { fait: false, numero: ticket.TCKCOD, ...toFinish.erreur };

    const added = [];
    for (const label of args.ajouter ?? []) {
      // Pas de doublon d'une tâche déjà présente (ex. demande répétée).
      if (asItems.some((t) => looseText(t.LABEL) === looseText(label))) continue;
      if (added.some((l) => looseText(l) === looseText(label))) continue;
      await createTodoAs(
        v.todoCreateSchema.parse({ TCKID: ticket.TCKID, LABEL: label, PUBLIC: true }),
        user.USRID,
      );
      added.push(label);
    }

    const finished = [];
    for (const todo of toFinish.items) {
      if (todo.DONE) continue;
      await updateTodoAs(v.todoUpdateSchema.parse({ TDOID: todo.TDOID, DONE: true }), user.USRID);
      finished.push(todo.LABEL);
    }

    return compact({
      fait: added.length > 0 || finished.length > 0,
      numero: ticket.TCKCOD,
      taches_ajoutees: added,
      taches_terminees: finished,
      message:
        added.length || finished.length
          ? "C'est fait. Réponds en une phrase courte : les tâches ajoutées ou terminées sur ce ticket, sans rien ajouter."
          : "Rien à faire : ces tâches existent déjà ou sont déjà faites. Dis-le simplement.",
    });
  },
};

export const editTools = [optionsTicket, modifierTicket, gererTaches];
