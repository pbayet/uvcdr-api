import { z } from "zod";

/**
 * Schémas zod pour le module fsa (Fiche de Suivi d'Articles — dossiers,
 * gestionnaires, validations). V1.0.0 ne validait quasiment aucune entrée
 * (les params étaient déstructurés puis passés tels quels aux requêtes SQL/
 * procédures stockées), cf. audit dette technique 4.4 — déjà corrigé de la
 * même façon dans modules/declcav/validators.js et modules/ticketing/validators.js.
 */

/* ─────────────────────────────────────────────
   Helpers
───────────────────────────────────────────── */

/** Accepte un tableau/objet déjà parsé OU une chaîne JSON (le front V1.0.0
 * envoyait FSACLIENT_STRINGIFY / FSAPRODUITS_STRINGIFY / FSAVENTES_STRINGIFY /
 * FSAPJS_STRINGIFY / GESTS en JSON.stringify()). */
function toParsed(val) {
  if (val == null || val === "") return undefined;
  if (typeof val === "object") return val;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return val; // laisse zod rejeter proprement (pas un objet/tableau)
    }
  }
  return val;
}

function jsonArray(itemSchema) {
  return z.preprocess(toParsed, z.array(itemSchema)).optional();
}

function jsonObject(objSchema) {
  return z.preprocess(toParsed, objSchema).optional();
}

/** Booléen strict : contrairement à z.coerce.boolean(), "false" / "0" -> false. */
const bool = z.preprocess(
  (val) =>
    typeof val === "string"
      ? ["true", "1"].includes(val.trim().toLowerCase())
      : typeof val === "number"
        ? val === 1
        : val,
  z.boolean(),
);

/* ─────────────────────────────────────────────
   GETS
───────────────────────────────────────────── */

// Liste de valeurs passée en query string : tableau JSON (`["EAV","BRO"]`),
// CSV (`EAV,BRO`) ou paramètre répété — normalisée en tableau de chaînes.
const queryList = z.preprocess(
  (value) => {
    if (value == null || value === "") return undefined;
    if (Array.isArray(value)) return value;
    const text = String(value).trim();
    if (text.startsWith("[")) {
      try {
        return JSON.parse(text);
      } catch {
        return undefined;
      }
    }
    return text.split(",");
  },
  z.array(z.coerce.string().trim().min(1).max(255)).max(500).optional(),
);

const folderTypeSchema = z
  .enum(["default", "archive", "delete", "all"])
  .optional()
  .default("default");

export const foldersQuerySchema = z.object({
  numdos: z.string().trim().min(1).nullish(),
  numges: z.string().trim().min(1).nullish(),
  permlvl: z.coerce.number().int().nullish(),
  type: folderTypeSchema,
  // Pagination / recherche / filtres côté serveur : réponse paginée
  // { ROWS, TOTAL, TOTAL_ALL } dès que `page` est fourni
  page: z.coerce.number().int().min(1).nullish(),
  limit: z.coerce.number().int().min(1).max(200).nullish(),
  search: z.string().trim().max(200).nullish(),
  status: queryList,
  clients: queryList,
  dems: queryList,
  myval: queryList,
  myserv: z.string().trim().max(50).nullish(),
  // "1" / "true" : seulement les dossiers ayant une validation en alerte
  alert: z.preprocess(
    (value) => value === true || value === "1" || value === "true",
    z.boolean(),
  ),
});

export const folderFiltersQuerySchema = z.object({
  type: folderTypeSchema,
  myserv: z.string().trim().max(50).nullish(),
});

export const statusGestQuerySchema = z.object({
  usrid: z.coerce.number().int("usrid est obligatoire."),
});

export const gestsMustValidateByNumDosSchema = z.object({
  numdos: z.string().trim().min(1, "numdos est obligatoire."),
});

export const relaunchTestQuerySchema = z.object({
  numges: z.string().trim().min(1, "numges est obligatoire.").max(15),
});

/* ─────────────────────────────────────────────
   FSA — POST / DUPLICATE
───────────────────────────────────────────── */

const nomenclatureIgnoreCodeSchema = z.array(z.string());

export const fsaCreateSchema = z.object({
  PFICOD: z.string().trim().nullish(),
  NUMDOSBAS: z.string().trim().nullish(),
  NOMDOS: z.string().trim().min(1, "NOMDOS est obligatoire.").max(255),
  TYPDOS: z.string().trim().min(1, "TYPDOS est obligatoire.").max(15),
  NUMGES: z.string().trim().min(1, "NUMGES est obligatoire.").max(15),
  NUMDEM: z.string().trim().nullish(),
  INNO: z.coerce.boolean().optional().default(false),
  NOTDOS: z.string().trim().nullish(),
  IGNNOMCOD: nomenclatureIgnoreCodeSchema.default([]),
});

export const fsaDuplicateSchema = z.object({
  NUMDOS: z.string().trim().min(1, "NUMDOS est obligatoire."),
  NOMDOS: z.string().trim().nullish(),
  PFICOD: z.string().trim().nullish(),
  NOTDOS: z.string().trim().nullish(),
});

/* ─────────────────────────────────────────────
   VALIDATIONS
───────────────────────────────────────────── */

// Lien externe (Drive, SharePoint...) ou fichier local / réseau
// (K:\..., \\serveur\partage\..., envoyé par le front en URL file://) —
// cf. sql/03_FSALIENS.table.sql.
// Seuls http(s) et file:// sont acceptés : le lien est ouvert tel quel côté
// front (un file:// est affiché dans la visionneuse avec son chemin à copier).
const lienUrlBase = z
  .string()
  .trim()
  .max(2000, "Le lien est trop long (2000 caractères max).")
  .url("Le lien n'est pas une URL valide.");

const lienLineSchema = z.object({
  LIENURL: lienUrlBase.refine((url) => /^(https?|file):\/\//i.test(url), {
    message:
      "Le lien doit commencer par http://, https:// ou file:// (chemin de fichier).",
  }),
  LIENNOM: z.string().trim().max(255).nullish(),
});

/* Destinataire d'une alerte (sql/08_FSAVALID_VALALERT_TARGET.alter.sql) :
   tout le monde, le gestionnaire du dossier, un service, ou soi-même. */
export const ALERT_TARGETS = ["ALL", "GES", "SERV", "SELF"];

const alertTargetFields = {
  VALALERTTGT: z.enum(ALERT_TARGETS).optional().default("ALL"),
  VALALERTSRV: z.string().trim().max(50).nullish(),
};

const alertServiceRequired = (data) =>
  !data.VALALERT || data.VALALERTTGT !== "SERV" || !!data.VALALERTSRV;

const ALERT_SERVICE_REQUIRED_ERROR = {
  message: "Choisissez le service destinataire de l'alerte.",
  path: ["VALALERTSRV"],
};

export const validationCreateSchema = z
  .object({
    NUMDOS: z.string().trim().min(1, "NUMDOS est obligatoire."),
    VALTYPCOD: z.string().trim().min(1, "VALTYPCOD est obligatoire.").max(15),
    VALNOT: z.string().trim().nullish(),
    /** Validation en alerte (commentaire important à lire). */
    VALALERT: bool.optional().default(false),
    ...alertTargetFields,
    /** Liste COMPLÈTE des liens de cette pré-validation (remplace l'existant). */
    LIENS_STRINGIFY: jsonArray(lienLineSchema),
  })
  // Une validation en alerte doit comporter un commentaire (c'est lui qui
  // doit être lu et pris en compte).
  .refine((data) => !data.VALALERT || !!data.VALNOT, {
    message: "Une validation en alerte doit comporter un commentaire.",
    path: ["VALNOT"],
  })
  .refine(alertServiceRequired, ALERT_SERVICE_REQUIRED_ERROR);

export const validationAlertPatchSchema = z
  .object({
    NUMDOS: z.string().trim().min(1, "NUMDOS est obligatoire."),
    VALIDID: z.coerce.number().int().positive("VALIDID est obligatoire."),
    VALALERT: bool,
    ...alertTargetFields,
  })
  .refine(alertServiceRequired, ALERT_SERVICE_REQUIRED_ERROR);

export const validationDeleteSchema = z.object({
  NUMDOS: z.string().trim().min(1, "NUMDOS est obligatoire."),
});

/* ─────────────────────────────────────────────
   GESTIONNAIRES
───────────────────────────────────────────── */

export const gestionnaireCreateSchema = z.object({
  NUMGES: z.string().trim().min(1, "NUMGES est obligatoire.").max(15),
  NOMGES: z.string().trim().min(1, "NOMGES est obligatoire.").max(50),
  VALGES: z.coerce.boolean().optional().default(false),
  CREGES: z.coerce.boolean().optional().default(false),
  SERVGES: z.string().trim().max(50).nullish(),
  ENBUSRS: z.string().trim().max(250).nullish(),
});

const gestionnairePatchLineSchema = z.object({
  NUMGES: z.string().trim().min(1, "NUMGES est obligatoire.").max(15),
  VALGES: z.coerce.boolean().optional().default(false),
  CREGES: z.coerce.boolean().optional().default(false),
  ENBUSRS: z.string().trim().max(250).nullish(),
});

export const gestionnairesPatchSchema = z.object({
  GESTS: z
    .preprocess(toParsed, z.array(gestionnairePatchLineSchema))
    .refine((arr) => arr.length > 0, "GESTS est obligatoire."),
});

export const gestionnairePatchSchema = z.object({
  NUMGES: z.string().trim().min(1, "NUMGES est obligatoire.").max(15),
  VALGES: z.coerce.boolean().optional().default(false),
  CREGES: z.coerce.boolean().optional().default(false),
  ENBUSRS: z.string().trim().max(250).nullish(),
});

export const gestionnaireDeleteSchema = z.object({
  NUMGES: z.string().trim().min(1, "NUMGES est obligatoire.").max(15),
});

/* ─────────────────────────────────────────────
   CONDITIONS DE VALIDATION (FSAVALCNDSET)
   Une condition rend un gestionnaire « valideur requis » pour les dossiers
   où TABNAM.COLNAM <OPRT> VALTEST est vrai (cf. usp_UpdateFsaConditionResults
   et vw_FsaServicesMustValidate : un gestionnaire sans condition valide
   tous les dossiers, avec conditions seulement ceux qui en satisfont une).
   La cohérence table/colonne/opérateur avec la base est contrôlée dans
   controllers.assertValidCondition (dépend de données en base).
───────────────────────────────────────────── */

const conditionFieldsSchema = {
  TABNAM: z.string().trim().min(1, "La table est obligatoire.").max(50),
  COLNAM: z.string().trim().min(1, "La colonne est obligatoire.").max(50),
  OPRT: z.string().trim().min(1, "L'opérateur est obligatoire.").max(20),
  // Facultative pour IS NULL / IS NOT NULL (contrôlé dans le contrôleur).
  VALTEST: z
    .string()
    .trim()
    .max(255, "La valeur ne doit pas dépasser 255 caractères.")
    .nullish(),
  ACTIF: bool.optional(),
};

export const gestConditionCreateSchema = z.object({
  NUMGES: z.string().trim().min(1, "NUMGES est obligatoire.").max(15),
  ...conditionFieldsSchema,
});

export const gestConditionPatchSchema = z.object({
  CNDID: z.coerce.number().int().positive("CNDID est obligatoire."),
  ...conditionFieldsSchema,
});

export const gestConditionDeleteSchema = z.object({
  CNDID: z.coerce.number().int().positive("CNDID est obligatoire."),
});

/* ─────────────────────────────────────────────
   FSA — PATCH (dossier complet)
───────────────────────────────────────────── */

const nomenclatureLineSchema = z.object({
  ITMCAT: z.string().trim().nullish(),
  DESCAT: z.string().trim().nullish(),
  ITMREF: z.string().trim().nullish(),
  ITMDES: z.string().trim().nullish(),
  BASQTY: z.coerce.number().nullish(),
  CPNITMREF: z.string().trim().nullish(),
  CPNITMDES: z.string().trim().nullish(),
  BOMUOM: z.string().trim().nullish(),
  BOMSTUCOE: z.coerce.number().nullish(),
  BOMQTY: z.coerce.number().nullish(),
  LIKQTY: z.coerce.number().nullish(),
  STU: z.string().trim().nullish(),
  ITMMIL: z.coerce.number().int().nullish(),
  ITMMILN: z.coerce.number().int().nullish(),
  NOTLINC: z.string().trim().nullish(),
  NOTDOS: z.string().trim().nullish(),
});

const produitSchema = z.object({
  TCLCOD: z.string().trim().nullish(),
  CATNOM: z.string().trim().nullish(),
  ITMREF: z.string().trim().nullish(),
  ITMDES: z.string().trim().nullish(),
  ITMFMT: z.string().trim().nullish(),
  DESFMT: z.string().trim().nullish(),
  CENTFMT: z.coerce.number().nullish(),
  ITMMAR: z.string().trim().nullish(),
  DESMAR: z.string().trim().nullish(),
  ITMGAM: z.string().trim().nullish(),
  DESGAM: z.string().trim().nullish(),
  ITMAPP: z.string().trim().nullish(),
  DESAPP: z.string().trim().nullish(),
  ITMCEP: z.string().trim().nullish(),
  DESCEP: z.string().trim().nullish(),
  ITMCOU: z.string().trim().nullish(),
  DESCOU: z.string().trim().nullish(),
  ITMQUA: z.string().trim().nullish(),
  DESQUA: z.string().trim().nullish(),
  ITMTYP: z.string().trim().nullish(),
  DESTYP: z.string().trim().nullish(),
  ITMSPT: z.string().trim().nullish(),
  DESSPT: z.string().trim().nullish(),
  ITMMIL: z.coerce.number().int().nullish(),
  CODCHADOM: z.string().trim().nullish(),
  CHADOM: z.string().trim().nullish(),
  CODDESALC: z.coerce.boolean().nullish(),
  CODBOIS: z.coerce.boolean().nullish(),
  MEDAIL: z.coerce.boolean().nullish(),
  ITMCON: z.coerce.number().nullish(),
  ITMNOT: z.string().trim().nullish(),
  NOMENCLATURES: jsonArray(nomenclatureLineSchema),
});

const clientSchema = z.object({
  CLIEXI: z.coerce.boolean().optional().default(false),
  BPCNUM: z.string().trim().nullish(),
  BPCNAM: z.string().trim().nullish(),
  // V1.0.0 lit `FSACLIENT.CLIPAY.CLIPAY` (objet imbriqué) au moment de
  // l'upsert — on conserve cette forme pour ne pas casser le contrat front.
  CLIPAY: z.object({ CLIPAY: z.string().trim().nullish() }).nullish(),
  CLIACT: z.string().trim().nullish(),
  NOMACT: z.string().trim().nullish(),
  CLICCON: z.string().trim().nullish(),
  CLINAM: z.string().trim().nullish(),
  CLIMAIL: z.string().trim().nullish(),
  CLITEL: z.string().trim().nullish(),
  CLINOT: z.string().trim().nullish(),
});

const venteSchema = z.object({
  DATMAD: z.coerce.date().nullish(),
  ONESHO: z.coerce.boolean().optional().default(false),
  VOLANN: z.coerce.number().nullish(),
  VOLANN1: z.coerce.number().nullish(),
  VOLANN2: z.coerce.number().nullish(),
  PRIANN: z.coerce.number().nullish(),
  PRIANN1: z.coerce.number().nullish(),
  PRIANN2: z.coerce.number().nullish(),
  PVC: z.coerce.number().nullish(),
  VENNOT: z.string().trim().nullish(),
  FRANCO: z.coerce.boolean().optional().default(false),
  FDC: z.coerce.boolean().optional().default(false),
  AFA: z.coerce.boolean().optional().default(false),
  AFANOT: z.string().trim().nullish(),
  VOLTIR: z.coerce.number().nullish(),
});

const pjLineSchema = z.object({
  PJN: z.string().trim().nullish(),
  PJL: z.string().trim().nullish(),
});

export const fsaPatchSchema = z.object({
  NUMDOS: z.string().trim().min(1, "NUMDOS est obligatoire."),
  ENT_NOMDOS: z.string().trim().nullish(),
  ENT_NOTDOS: z.string().trim().nullish(),
  FSACLIENT_STRINGIFY: jsonObject(clientSchema),
  FSAPRODUITS_STRINGIFY: jsonObject(produitSchema),
  FSAVENTES_STRINGIFY: jsonObject(venteSchema),
  FSAPJS_STRINGIFY: jsonArray(pjLineSchema),
  /** Liste COMPLÈTE des liens du dossier (remplace l'existant) ; absente =
   * liens inchangés. */
  FSALIENS_STRINGIFY: jsonArray(lienLineSchema),
  EAV:z.coerce.boolean().optional().default(false),
});

// GET /fsa/liens/titre?url=... — http(s) uniquement : le serveur va chercher
// la page, il ne doit jamais lire un fichier local / réseau (file://).
export const lienTitreQuerySchema = z.object({
  url: lienUrlBase.refine((url) => /^https?:\/\//i.test(url), {
    message: "Le lien doit commencer par http:// ou https://.",
  }),
});

export const fsaNotesPatchSchema = z.object({
  NUMDOS: z.string().trim().min(1, "NUMDOS est obligatoire."),
  NOTDOS: z.string().trim().nullish(),
});

export const fsaPrixRevisePatchSchema = z.object({
  NUMDOS: z.string().trim().min(1, "NUMDOS est obligatoire."),
  ANNEE: z.coerce.number().int().min(0).max(2),
  // null / vide = suppression de la révision
  PRIREV: z.preprocess(
    (val) => (val === "" || val === undefined ? null : val),
    z.coerce.number().nonnegative("Le tarif cible doit être positif.").nullable(),
  ),
  REVNOT: z.string().trim().max(250).nullish(),
});

/* ─────────────────────────────────────────────
   SETTINGS — PATCH (paramètres globaux, table singleton FSASETTINGS)
───────────────────────────────────────────── */

/** Chaque délai est optionnel (mise à jour partielle : cf. services.patchSettings,
 * COALESCE côté SQL), mais au moins un doit être fourni. */
export const settingsPatchSchema = z
  .object({
    VALDELAY: z.coerce
      .number()
      .int("VALDELAY doit être un nombre entier.")
      .min(0, "VALDELAY doit être supérieur ou égal à 0.")
      .optional(),
    ARCDELAY: z.coerce
      .number()
      .int("ARCDELAY doit être un nombre entier.")
      .min(0, "ARCDELAY doit être supérieur ou égal à 0.")
      .optional(),
    DELDELAY: z.coerce
      .number()
      .int("DELDELAY doit être un nombre entier.")
      .min(0, "DELDELAY doit être supérieur ou égal à 0.")
      .optional(),
    PURDELAY: z.coerce
      .number()
      .int("PURDELAY doit être un nombre entier.")
      .min(0, "PURDELAY doit être supérieur ou égal à 0.")
      .optional(),
  })
  .refine(
    (data) =>
      data.VALDELAY !== undefined ||
      data.ARCDELAY !== undefined ||
      data.DELDELAY !== undefined ||
      data.PURDELAY !== undefined,
    "Au moins un paramètre doit être fourni.",
  );

/* ─────────────────────────────────────────────
   FSA — DELETE
───────────────────────────────────────────── */

export const fsaDeleteSchema = z.object({
  NUMDOS: z.string().trim().min(1, "NUMDOS est obligatoire."),
  DELETED: z.coerce.boolean().optional().default(true),
});

/* ─────────────────────────────────────────────
   Assistant IA (POST /fsa/assistant/chat)
   Envoyé par le chat Unisson du front (FsaAssistant.tsx) : le message, la
   conversation précédente, l'identifiant de la conversation (UUID généré
   par le chat, clé de l'historique) et les consignes de format des
   réponses (@uvcdr/unisson). On borne le nombre de messages et leur
   taille pour ne pas relayer n'importe quoi au modèle.
───────────────────────────────────────────── */
export const ASSISTANT_MESSAGE_MAX = 8000;
export const ASSISTANT_HISTORY_MAX = 40;
export const ASSISTANT_INSTRUCTIONS_MAX = 4000;

/** Identifiant d'une conversation (UUID, cf. crypto.randomUUID du chat). */
export const assistantConversationIdSchema = z
  .string()
  .trim()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    "Identifiant de conversation invalide (UUID attendu).",
  )
  .transform((value) => value.toLowerCase());

export const assistantChatSchema = z.object({
  conversationId: assistantConversationIdSchema,
  message: z
    .string()
    .trim()
    .min(1, "Le message est vide.")
    .max(ASSISTANT_MESSAGE_MAX, `Le message dépasse ${ASSISTANT_MESSAGE_MAX} caractères.`),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().trim().min(1).max(ASSISTANT_MESSAGE_MAX),
      }),
    )
    .max(ASSISTANT_HISTORY_MAX)
    .nullish()
    .transform((value) => value ?? []),
  // Consignes de format (AI_CHAT_RESPONSE_FORMAT) : ajoutées au message
  // system, après le prompt métier.
  instructions: z
    .string()
    .trim()
    .max(ASSISTANT_INSTRUCTIONS_MAX)
    .nullish()
    .transform((value) => value || ""),
  // Page ouverte côté front : seul le numéro du dossier est accepté, le
  // dossier est ensuite rechargé côté serveur avec les droits de
  // l'utilisateur (cf. modules/fsa/assistant/index.js).
  pageContext: z
    .object({
      ficheId: z
        .string()
        .trim()
        .max(50)
        .regex(/^[A-Za-z0-9/_-]+$/, "Numéro de dossier invalide.")
        .nullish()
        .transform((value) => value || undefined),
    })
    .nullish()
    .transform((value) => value ?? {}),
});

/** GET / DELETE /fsa/assistant/conversations/:id */
export const assistantConversationParamsSchema = z.object({
  id: assistantConversationIdSchema,
});
