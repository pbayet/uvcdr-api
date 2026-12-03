import { z } from "zod";
import * as services from "../services.js";
import * as utils from "../utils.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — outils FSA (lecture seule)

   Chaque outil réutilise les services existants du module (requêtes
   paramétrées, aucune écriture métier) et renvoie un résultat réduit aux
   champs utiles au modèle, limité à MAX_ROWS lignes pour les listes.

   Droits : les mêmes que l'application, avec la règle du mode opératoire
   sur les brouillons (visibles seulement par leur créateur, les postes
   gestionnaire / demandeur, ou les profils DEV / SUPERADMIN) — cf.
   canSeeFolder() et services.getAssistantFsas(). Un dossier non visible
   est présenté comme introuvable, sans révéler son existence.

   NB : les services "must validate" exécutent usp_UpdateFsaConditionResults
   (recalcul des conditions de validation), exactement comme les lectures
   de l'application.
═══════════════════════════════════════════════════════════════ */

const MAX_ROWS = 20;

/** Profils qui voient tous les brouillons (même règle que l'appli). */
export const SEE_ALL_DRAFTS_PERMS = ["DEV", "SUPERADMIN"];

const SERVICE_LABELS = { FINANCIER: "Contrôle de gestion" };

const DECISION_LABELS = {
  VAL: "Validé",
  REF: "Refusé",
  VAP: "Validation partielle",
};

const ALERT_TARGET_LABELS = {
  ALL: "tout le monde",
  GES: "le gestionnaire du dossier",
  SELF: "son auteur",
};

const LOCATION_TYPES = {
  en_cours: "default",
  archives: "archive",
  corbeille: "delete",
  tous: "all",
};

/* ─────────────────────────────────────────────
   Helpers
───────────────────────────────────────────── */

/** Libellé affiché d'un code service (cf. FsaGES.serviceLabel côté front). */
export function serviceLabel(SERVGES) {
  return SERVICE_LABELS[SERVGES] ?? SERVGES;
}

/** ISO (utcToParisIso) -> "JJ/MM/AAAA". */
function frDate(iso) {
  if (!iso || typeof iso !== "string" || iso.length < 10) return null;
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

/** Majuscules sans accents, pour comparer des libellés saisis librement. */
function normalize(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .trim();
}

/**
 * Supprime les clés vides : null, undefined, "", "null" (certaines colonnes
 * texte contiennent la chaîne "null"), tableaux et objets vides.
 */
function compact(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([, value]) => {
      if (value === null || value === undefined) return false;
      if (typeof value === "string")
        return value.trim() !== "" && value.trim().toLowerCase() !== "null";
      if (Array.isArray(value)) return value.length > 0;
      if (typeof value === "object") return Object.keys(value).length > 0;
      return true;
    }),
  );
}

/** Numéro de dossier (NUMDOS), forme TYPE/POSTE/AAMMJJss/NNNNN. */
const numeroSchema = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .regex(/^[A-Za-z0-9/_-]+$/, "Numéro de dossier invalide.");

/** Le dossier est-il visible par l'utilisateur ? (règle des brouillons) */
async function canSeeFolder(folder, user) {
  const ent = folder?.FSAENT;
  if (!ent) return false;
  if (ent.CURETADOS?.CODETA !== "BRO") return true;
  if (user.seeAllDrafts) return true;
  if (user.USRID != null && ent.GESUSRID === user.USRID) return true;
  const postes = await user.getPostes();
  return [ent.GEST?.NUMGES, ent.DEMA?.NUMGES].some(
    (numges) => numges && postes.includes(numges),
  );
}

/**
 * Charge un dossier complet avec les droits de l'utilisateur.
 * @returns {Promise<object|null>} dossier formaté (formatFsasJson), ou null
 *   s'il n'existe pas ou n'est pas visible.
 */
export async function loadFolder(numero, user) {
  let raw;
  try {
    raw = await services.getFsa(numero, user.USRID ?? null);
  } catch (err) {
    if (err?.message === "DATA_NOT_FOUND") return null;
    throw err;
  }

  const gests = utils.formatGestsMustValidate(
    await services.getGestsMustValidateByNumDos(numero),
  );
  const folder = utils.formatFsasJson(raw, gests)[0];
  if (!folder || !(await canSeeFolder(folder, user))) return null;
  return folder;
}

function notFound(numero) {
  return {
    trouve: false,
    message: `Aucun dossier accessible avec le numéro « ${numero} ». Ne devine jamais un numéro : utilise rechercher_dossiers pour retrouver le bon.`,
  };
}

/**
 * Dernier avis de chaque service (FSAVALIDS), du plus récent au plus ancien.
 * Un dernier événement "DEL" (avis supprimé) ou "NONE" remet le service en
 * attente, comme vw_FsaCurrentStatus.
 */
function latestValidationsByService(folder) {
  const sorted = [...(folder.FSAVALIDS ?? [])].sort(
    (a, b) =>
      String(b.CREDAT).localeCompare(String(a.CREDAT)) ||
      (b.VALIDID ?? 0) - (a.VALIDID ?? 0),
  );
  const latest = new Map();
  for (const v of sorted) {
    const srv = v.GEST?.SERVGES;
    if (srv && !latest.has(srv)) latest.set(srv, v);
  }
  for (const [srv, v] of latest) {
    if (["DEL", "NONE"].includes(v.VALTYP?.VALTYPCOD)) latest.delete(srv);
  }
  return latest;
}

/** Statut final d'un dossier archivé, d'après ses derniers avis. */
function archivedFinalStatus(folder) {
  const latest = latestValidationsByService(folder);
  const required = folder.FSAENT.SRVMSTVAL ?? [];
  if ([...latest.values()].some((v) => v.VALTYP?.VALTYPCOD === "REF"))
    return "Refusé";
  if (
    required.length &&
    required.every((s) => latest.get(s.SERVGES)?.VALTYP?.VALTYPCOD === "VAL")
  )
    return "Validé";
  return "Non finalisé";
}

function folderStatus(folder) {
  const ent = folder.FSAENT;
  return compact({
    statut: ent.CURETADOS?.DESETA ?? ent.CURETADOS?.CODETA,
    statut_final:
      ent.CURETADOS?.CODETA === "ARC" && !ent.IS_OLD
        ? archivedFinalStatus(folder)
        : null,
    dans_la_corbeille: ent.DELETED || null,
    dossier_historique: ent.IS_OLD || null,
  });
}

/** Ligne de liste (formatFsasJsonList) -> résumé pour le modèle. */
function mapListItem(item) {
  const lastByService = new Map(
    (item.LAST_VALIDATIONS ?? []).map((v) => [v.SERVGES, v]),
  );
  const pending =
    item.CODETA === "EAV"
      ? (item.SRVMSTVAL ?? [])
          .filter(
            (s) =>
              !["VAL", "REF"].includes(lastByService.get(s.SERVGES)?.VALTYPCOD),
          )
          .map((s) => serviceLabel(s.SERVGES) + (s.LATE ? " (en retard)" : ""))
      : [];

  return compact({
    numero: item.NUMDOS,
    nom: item.NOMDOS,
    statut: item.DESETA ?? item.CODETA,
    statut_final:
      item.CODETA === "ARC" && !item.IS_OLD
        ? item.IS_REF
          ? "Refusé"
          : "Validé"
        : null,
    dans_la_corbeille: item.DELETED || null,
    client: item.BPCNAM,
    gestionnaire: item.GES_GESNAM,
    demandeur: item.DEM_GESNAM,
    date: frDate(item.EAVDAT ?? item.CREDAT),
    avis_rendus: (item.LAST_VALIDATIONS ?? []).map(
      (v) =>
        `${serviceLabel(v.SERVGES)} : ${DECISION_LABELS[v.VALTYPCOD] ?? v.VALTYPCOD}`,
    ),
    services_en_attente: pending,
    en_alerte: (item.ALERT_SERVICES ?? []).length ? true : null,
  });
}

/** Résultat de liste commun aux outils de recherche. */
function listResult(rows, total, extra = {}) {
  const dossiers = rows.slice(0, MAX_ROWS).map(mapListItem);
  return compact({
    ...extra,
    total,
    affiches: dossiers.length,
    remarque:
      total > dossiers.length
        ? `Seuls les ${dossiers.length} plus récents sont affichés : propose à l'utilisateur d'affiner la recherche.`
        : null,
    dossiers,
  });
}

/** Postes et droits de l'utilisateur pour les requêtes de liste. */
async function listScope(user) {
  return {
    postes: await user.getPostes(),
    seeAllDrafts: !!user.seeAllDrafts,
  };
}

/* ─────────────────────────────────────────────
   Outils
───────────────────────────────────────────── */

const STATUTS = ["BRO", "EAV", "VAL", "REF", "VAP"];

const rechercherDossiers = {
  name: "rechercher_dossiers",
  description:
    "Recherche des dossiers FSA par texte libre (numéro ou partie du numéro, nom du dossier, notes, client, gestionnaire, demandeur, statut) et/ou par statut. " +
    "À utiliser pour retrouver un dossier dont on ne connaît pas le numéro complet, ou pour lister les dossiers d'un client ou d'un commercial. " +
    "Statuts : BRO = brouillon, EAV = en attente de validation, VAL = validé, REF = refusé, VAP = validé partiellement. " +
    `Renvoie au plus ${MAX_ROWS} dossiers, les plus récents d'abord, avec le nombre total trouvé.`,
  parameters: {
    type: "object",
    properties: {
      texte: {
        type: "string",
        description:
          "Texte recherché (ex. nom du client, nom du commercial, partie du numéro). Facultatif.",
      },
      statuts: {
        type: "array",
        items: { type: "string", enum: STATUTS },
        description: "Statuts à garder. Facultatif.",
      },
      emplacement: {
        type: "string",
        enum: Object.keys(LOCATION_TYPES),
        description:
          "Où chercher : en_cours (par défaut), archives, corbeille ou tous.",
      },
    },
    additionalProperties: false,
  },
  schema: z.object({
    texte: z.string().trim().max(200).optional(),
    statuts: z.array(z.enum(STATUTS)).max(STATUTS.length).optional(),
    emplacement: z
      .enum(Object.keys(LOCATION_TYPES))
      .optional()
      .default("en_cours"),
  }),
  async run({ texte, statuts, emplacement }, { user }) {
    const gests = utils.formatGestsMustValidate(
      await services.getGestsMustValidate(),
    );
    const { rows, total } = await services.getAssistantFsas(
      user.USRID ?? null,
      LOCATION_TYPES[emplacement],
      {
        page: 1,
        limit: MAX_ROWS,
        search: texte || undefined,
        status: statuts?.length ? statuts : undefined,
      },
      await listScope(user),
    );
    return listResult(utils.formatFsasJsonList(rows, gests), total, {
      emplacement,
    });
  },
};

const lireDossier = {
  name: "lire_dossier",
  description:
    "Lit le contenu complet d'un dossier FSA à partir de son numéro exact, tel que renvoyé par un outil : statut, gestionnaire, demandeur, client, vin (vrac), nomenclature (conditionnement et matières sèches : bouteille, étiquette, bouchon…), date de mise à disposition, volumes, prix et pièces jointes. " +
    "Pour l'avancement de la validation, utiliser plutôt etat_validation_dossier.",
  parameters: {
    type: "object",
    properties: {
      numero: {
        type: "string",
        description:
          "Numéro complet du dossier (forme TYPE/POSTE/AAMMJJss/NNNNN), tel que renvoyé par un outil ou donné par l'utilisateur.",
      },
    },
    required: ["numero"],
    additionalProperties: false,
  },
  schema: z.object({ numero: numeroSchema }),
  async run({ numero }, { user }) {
    const folder = await loadFolder(numero, user);
    if (!folder) return notFound(numero);

    const ent = folder.FSAENT;
    const cli = folder.FSACLIENT ?? {};
    const pro = folder.FSAPRODUITS ?? {};
    const ven = folder.FSAVENTES ?? {};
    const noms = pro.NOMENCLATURES ?? [];

    return compact({
      trouve: true,
      numero: ent.NUMDOS,
      nom: ent.NOMDOS,
      type: ent.TYPE?.TYDOSN,
      ...folderStatus(folder),
      innovation: ent.INNO || null,
      dossier_d_origine: ent.NUMDOSBAS,
      notes: ent.NOTDOS,
      gestionnaire: ent.GEST?.GESNAM,
      demandeur: ent.DEMA?.GESNAM,
      cree_le: frDate(ent.CREDAT),
      envoye_en_validation_le: frDate(ent.EAVDAT),
      client: compact({
        raison_sociale: cli.BPCNAM,
        code_client: cli.BPCNUM,
        client_saisi_librement: cli.CLIEXI === false ? true : null,
        pays: cli.CLIPAY?.CLIPAYN,
        activite: cli.NOMACT,
        contact: cli.CLINAM,
        note: cli.CLINOT,
      }),
      vin: compact({
        marque: pro.DESMAR,
        gamme: pro.DESGAM,
        appellation: pro.DESAPP,
        couleur: pro.DESCOU,
        cepage: pro.DESCEP,
        qualite: pro.DESQUA,
        typologie: pro.DESTYP,
        spec_typologie: pro.DESSPT,
        millesime: pro.ITMMIL,
        chateau_domaine: pro.CHADOM,
        desalcoolisation_partielle: pro.CODDESALC || null,
        copeaux_de_chene: pro.CODBOIS || null,
        medaille: pro.MEDAIL || null,
        note: pro.ITMNOT,
      }),
      conditionnement: compact({
        categorie: pro.CATNOM,
        format: pro.DESFMT,
        coefficient_us_uc: noms[0]?.BASQTY,
      }),
      matieres_seches: noms.slice(0, 40).map((n) =>
        compact({
          categorie: n.DESCAT ?? n.ITMCAT,
          article: n.CPNITMDES,
          code: n.CPNITMREF === n.CPNITMDES ? null : n.CPNITMREF,
          article_personnalise:
            n.CPNITMREF && n.CPNITMREF === n.CPNITMDES ? true : null,
          note: n.NOTLINC,
        }),
      ),
      ventes: compact({
        date_mise_a_disposition: frDate(ven.DATMAD),
        volumes_cols: compact({
          annee_n: ven.VOLANN,
          annee_n1: ven.VOLANN1,
          annee_n2: ven.VOLANN2,
          par_tirage: ven.VOLTIR,
        }),
        prix_euros: compact({
          annee_n: ven.PRIANN,
          annee_n1: ven.PRIANN1,
          annee_n2: ven.PRIANN2,
        }),
        tarifs_revises: compact({
          annee_n: ven.PRIREV,
          annee_n1: ven.PRIREV1,
          annee_n2: ven.PRIREV2,
        }),
        prix_vente_consommateur: ven.PVC,
        franco: ven.FRANCO || null,
        frais_de_cliche: ven.FDC || null,
        autres_frais_administratifs: ven.AFA ? ven.AFANOT || true : null,
        note: ven.VENNOT,
      }),
      pieces_jointes: compact({
        fichiers: (folder.FSAPJS ?? []).length,
        liens: (folder.FSALIENS ?? []).length,
      }),
    });
  },
};

const etatValidationDossier = {
  name: "etat_validation_dossier",
  description:
    "Donne l'état de validation d'un dossier FSA à partir de son numéro exact : pour chaque service, si son avis est requis, sa décision (Validé, Refusé, Validation partielle), l'auteur, la date, le commentaire, l'alerte éventuelle et le retard ; puis la liste des services encore en attente. " +
    "À utiliser pour « où en est la validation », « qui a refusé et pourquoi », « qui reste à valider ».",
  parameters: {
    type: "object",
    properties: {
      numero: {
        type: "string",
        description:
          "Numéro complet du dossier (forme TYPE/POSTE/AAMMJJss/NNNNN), tel que renvoyé par un outil ou donné par l'utilisateur.",
      },
    },
    required: ["numero"],
    additionalProperties: false,
  },
  schema: z.object({ numero: numeroSchema }),
  async run({ numero }, { user }) {
    const folder = await loadFolder(numero, user);
    if (!folder) return notFound(numero);

    const ent = folder.FSAENT;
    const base = {
      trouve: true,
      numero: ent.NUMDOS,
      nom: ent.NOMDOS,
      ...folderStatus(folder),
      envoye_en_validation_le: frDate(ent.EAVDAT),
    };

    if (ent.CURETADOS?.CODETA === "BRO") {
      return {
        ...base,
        message:
          "Le dossier est encore en brouillon : il n'a pas été envoyé pour validation.",
      };
    }

    const required = new Map(
      (ent.SRVMSTVAL ?? []).map((s) => [s.SERVGES, s]),
    );
    const latest = latestValidationsByService(folder);
    const allServices = [...new Set([...required.keys(), ...latest.keys()])];

    const servicesDetail = allServices.map((srv) => {
      const v = latest.get(srv);
      const code = v?.VALTYP?.VALTYPCOD;
      return compact({
        service: serviceLabel(srv),
        avis_requis: required.has(srv),
        etat: v ? (DECISION_LABELS[code] ?? v.VALTYP?.VALTYPNOM) : "En attente",
        en_retard:
          required.get(srv)?.LATE && !["VAL", "REF"].includes(code)
            ? true
            : null,
        par: v ? v.CREUSR || v.GEST?.GESNAM : null,
        le: v ? frDate(v.CREDAT) : null,
        commentaire: v?.VALNOT,
        en_alerte: v?.VALALERT
          ? `oui, pour ${
              v.VALALERTTGT === "SERV"
                ? `le service ${serviceLabel(v.VALALERTSRV)}`
                : (ALERT_TARGET_LABELS[v.VALALERTTGT] ?? "tout le monde")
            }`
          : null,
      });
    });

    const pending = [...required.keys()].filter(
      (srv) => !["VAL", "REF"].includes(latest.get(srv)?.VALTYP?.VALTYPCOD),
    );

    return compact({
      ...base,
      services: servicesDetail,
      services_en_attente: pending.map(serviceLabel),
      services_ayant_refuse: allServices
        .filter((srv) => latest.get(srv)?.VALTYP?.VALTYPCOD === "REF")
        .map(serviceLabel),
    });
  },
};

const dossiersEnAttenteService = {
  name: "dossiers_en_attente_service",
  description:
    "Liste les dossiers FSA en attente de validation qui attendent encore l'avis d'un service donné (ex. QUALITE, OENOLOGIE, DEVELOPPEMENT, FINANCIER / Contrôle de gestion, DIRECTION, MARKETING), avec l'indication de retard. " +
    `Renvoie au plus ${MAX_ROWS} dossiers, les plus récents d'abord. Si le service est inconnu, la liste des services valideurs est renvoyée.`,
  parameters: {
    type: "object",
    properties: {
      service: {
        type: "string",
        description:
          "Nom ou code du service valideur, ex. OENOLOGIE ou Contrôle de gestion.",
      },
    },
    required: ["service"],
    additionalProperties: false,
  },
  schema: z.object({ service: z.string().trim().min(2).max(50) }),
  async run({ service }, { user }) {
    const rows = await services.getServices();
    const codes = [...new Set(rows.map((r) => r.SERVGES).filter(Boolean))];

    const wanted = normalize(service);
    const candidates = codes.map((code) => ({
      code,
      keys: [normalize(code), normalize(serviceLabel(code))],
    }));
    const exact = candidates.filter((c) => c.keys.includes(wanted));
    const partial = candidates.filter((c) =>
      c.keys.some((k) => k.startsWith(wanted) || wanted.startsWith(k)),
    );
    const match = exact.length === 1 ? exact : partial;

    if (match.length !== 1) {
      return {
        trouve: false,
        message: `Service « ${service} » inconnu ou ambigu.`,
        services_valideurs: codes.map(serviceLabel),
      };
    }

    const SERVGES = match[0].code;
    const gests = utils.formatGestsMustValidate(
      await services.getGestsMustValidate(),
    );
    const { rows: folders, total } = await services.getAssistantFsas(
      user.USRID ?? null,
      "default",
      { page: 1, limit: MAX_ROWS, status: ["EAV"] },
      { ...(await listScope(user)), pendingService: SERVGES },
    );

    // Résultat volontairement léger (un modèle 8B doit relire puis
    // reformuler toute la liste) : pas le détail des autres services.
    const items = utils.formatFsasJsonList(folders, gests).slice(0, MAX_ROWS);
    return compact({
      service: serviceLabel(SERVGES),
      total,
      affiches: items.length,
      remarque:
        total > items.length
          ? `Seuls les ${items.length} plus récents sont affichés.`
          : null,
      dossiers: items.map((item) =>
        compact({
          numero: item.NUMDOS,
          nom: item.NOMDOS,
          client: item.BPCNAM,
          gestionnaire: item.GES_GESNAM,
          envoye_le: frDate(item.EAVDAT),
          en_retard: item.SRVMSTVAL?.find((s) => s.SERVGES === SERVGES)?.LATE
            ? true
            : null,
        }),
      ),
    });
  },
};

/**
 * Onglet du front où s'ouvre un dossier — même ordre que
 * FsaFolder.getRootNavigate() côté front (archivé, puis corbeille).
 */
function folderTab(folder) {
  const ent = folder.FSAENT;
  if (ent.CURETADOS?.CODETA === "ARC") return "archives";
  if (ent.DELETED) return "deletes";
  return "folders";
}

/**
 * Numéros de dossier cités dans la dernière réponse de l'assistant, dans
 * l'ordre d'apparition (sans doublon). Sert à résoudre « le premier », « le
 * 2e »… de façon déterministe : un modèle 8B se trompe souvent de ligne
 * quand il doit recopier lui-même le bon numéro.
 */
const NUMDOS_IN_TEXT = /[A-Za-z0-9_-]+\/[A-Za-z0-9_-]*\/\d{6,8}\/\d{3,6}/g;

export function numbersInLastReply(messages = []) {
  const last = [...messages].reverse().find((m) => m.role === "assistant");
  return [...new Set(String(last?.content ?? "").match(NUMDOS_IN_TEXT) ?? [])];
}

const ORDINAL_WORDS = {
  premier: 1, premiere: 1, second: 2, seconde: 2, deuxieme: 2,
  troisieme: 3, quatrieme: 4, cinquieme: 5, sixieme: 6, septieme: 7,
  huitieme: 8, neuvieme: 9, dixieme: 10,
};

/**
 * Place désignée dans le DERNIER message de l'utilisateur (« ouvre le
 * premier », « le 2e », « la dernière »…) : 1, 2… ou -1 pour le dernier ;
 * null si aucune, ou si le message cite lui-même un numéro de dossier.
 * Ne vise que l'ouverture d'un dossier d'une liste : un modèle 8B recopie
 * souvent le mauvais numéro, alors que l'utilisateur, lui, est sans
 * ambiguïté.
 */
export function ordinalInLastUserMessage(messages = []) {
  const last = [...messages].reverse().find((m) => m.role === "user");
  const text = normalize(last?.content).toLowerCase();
  if (!text || NUMDOS_IN_TEXT.test(text)) {
    NUMDOS_IN_TEXT.lastIndex = 0;
    return null;
  }
  NUMDOS_IN_TEXT.lastIndex = 0;

  // Texte déjà sans accents (normalize) ; bornes de mot explicites.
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
 * Action d'interface (cf. core/services/ai.agent.js) : demande au front
 * d'afficher la fiche d'un dossier. Aucune écriture : le numéro est vérifié
 * ici avec les droits de l'utilisateur avant d'être renvoyé, et le front
 * recharge ensuite le dossier par ses propres appels, comme un clic.
 */
const ouvrirDossier = {
  name: "ouvrir_dossier",
  description:
    "Ouvre à l'écran la fiche d'un dossier FSA, quand l'utilisateur demande de l'ouvrir, l'afficher ou y aller. " +
    "Si l'utilisateur désigne un dossier par sa place dans ta dernière liste (« le premier », « le 2e », « le dernier »), passe seulement `position` (1 = premier, -1 = dernier) : le numéro est retrouvé automatiquement. " +
    "Sinon passe `numero`, un numéro exact renvoyé par un outil ou donné par l'utilisateur ; si tu ne l'as pas, cherche-le d'abord avec rechercher_dossiers. " +
    "N'ouvre qu'un seul dossier par réponse.",
  parameters: {
    type: "object",
    properties: {
      numero: {
        type: "string",
        description:
          "Numéro complet du dossier (forme TYPE/POSTE/AAMMJJss/NNNNN).",
      },
      position: {
        type: "integer",
        description:
          "Place du dossier dans ta dernière liste : 1 = premier, 2 = deuxième, -1 = dernier.",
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
  async run({ numero, position }, { user, addAction, messages }) {
    // Désignation par la place dans la liste : celle écrite par
    // l'utilisateur prime sur celle (ou le numéro) choisie par le modèle,
    // mais seulement s'il choisit lui-même dans cette liste (sinon, ex.
    // « ouvre le dernier dossier de Sandrine » après une nouvelle
    // recherche, on garde le numéro trouvé).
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
          ouvert: false,
          message: listed.length
            ? `Ta dernière réponse ne cite que ${listed.length} dossier(s) : demande à l'utilisateur lequel ouvrir.`
            : "Ta dernière réponse ne cite aucun numéro de dossier : retrouve-le avec rechercher_dossiers.",
        };
      }
      numero = listed[index];
    }

    const folder = await loadFolder(numero, user);
    if (!folder) return notFound(numero);

    const NUMDOS = folder.FSAENT.NUMDOS;
    addAction({ type: "OPEN_FOLDER", NUMDOS, TAB: folderTab(folder) });

    return {
      ouvert: true,
      numero: NUMDOS,
      nom: folder.FSAENT.NOMDOS,
      message:
        (position
          ? "C'est bien le dossier demandé par l'utilisateur dans ta dernière liste. "
          : "") +
        "Sa fiche s'ouvre à l'écran. Confirme-le en une phrase courte avec ce numéro et ce nom, sans autre commentaire.",
    };
  },
};

export const tools = [
  rechercherDossiers,
  lireDossier,
  etatValidationDossier,
  dossiersEnAttenteService,
  ouvrirDossier,
];
