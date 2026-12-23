import { z } from "zod";

/**
 * Schémas zod du module procs (Procédures UVCDR). Même convention que les
 * autres modules (cf. modules/faq/validators.js) : toute entrée client passe
 * par un schéma avant d'atteindre les services SQL.
 */

export const STATUSES = ["DRAFT", "PUBLISHED", "ARCHIVED"];

const id = z.coerce.number().int().positive();

/** Booléen transmis en query string / multipart ("true"/"1") ou en JSON. */
const bool = z.preprocess((value) => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  return ["true", "1", "yes", "on"].includes(String(value).toLowerCase());
}, z.boolean().optional());

/** Valeur facultative : "" / "null" → null (remise à zéro). */
const emptyToNull = (value) =>
  value === "" || value === "null" || value === "undefined" ? null : value;

const nullableId = z.preprocess(emptyToNull, id.nullish());

const nullableText = (max) =>
  z.preprocess(
    emptyToNull,
    z
      .string()
      .trim()
      .max(max)
      .nullish()
      // Absent → undefined (champ inchangé) ; vide → null (champ effacé).
      .transform((v) => (v === undefined ? undefined : v || null)),
  );

const text = (max) => z.string().trim().min(1).max(max);

/** Date "AAAA-MM-JJ" facultative. */
const nullableDate = z.preprocess(
  emptyToNull,
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}/, "Date attendue au format AAAA-MM-JJ.")
    .transform((v) => v.slice(0, 10))
    .nullish(),
);

/** Tableau transmis en JSON (multipart / query) ou déjà parsé. */
function jsonArray(itemSchema) {
  return z.preprocess((value) => {
    if (value == null || value === "") return [];
    if (Array.isArray(value)) return value;
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [value];
      } catch {
        return value.split(",");
      }
    }
    return value;
  }, z.array(itemSchema));
}

const keywords = jsonArray(z.coerce.string().trim().min(1).max(50)).pipe(
  z.array(z.string()).max(30, "30 mots-clés maximum."),
);

/* ─────────────────────────────────────────────
   Paramètres de route
───────────────────────────────────────────── */

export const prcidParamSchema = z.object({ prcid: id });
export const veridParamSchema = z.object({ verid: id });
export const catidParamSchema = z.object({ catid: id });

/* ─────────────────────────────────────────────
   Procédures
───────────────────────────────────────────── */

export const procedureListQuerySchema = z.object({
  SEARCH: z.string().trim().max(200).optional(),
  /** Catégorie : inclut ses sous-catégories (jusqu'à 2 niveaux sous elle). */
  CATID: id.optional(),
  /** true : uniquement les procédures rangées directement dans CATID. */
  DIRECT: bool,
  /** Filtre de statut (rédacteurs uniquement ; lecteurs : PUBLISHED forcé). */
  STATUS: z.enum(STATUSES).optional(),
  /** Révision dépassée (REVIEWDAT < aujourd'hui) — rédacteurs. */
  OVERDUE: bool,
  /** Document en vigueur sans texte cherchable (scan, échec) — rédacteurs. */
  NOTINDEXED: bool,
  /** Version déposée en brouillon, à valider — rédacteurs. */
  TOVALIDATE: bool,
  /** Fiches supprimées (corbeille) — rédacteurs. */
  DLTD: bool,
});

/**
 * Texte du document saisi à la main (recherche plein texte) : remplace le
 * texte extrait de la version en vigueur. Absent : inchangé / extraction
 * automatique ; chaîne vide : aucun texte.
 */
export const MAX_CONTENT_TEXT = 500_000;
const contentText = z
  .string()
  .max(MAX_CONTENT_TEXT, `Le texte du document est limité à ${MAX_CONTENT_TEXT.toLocaleString("fr-FR")} caractères.`)
  .transform((s) => s.replace(/\r\n/g, "\n").trim())
  .optional();

// REFCODE : générée par l'API à la création (PROC-QUA-001), jamais saisie ;
// une valeur envoyée est ignorée (clé retirée par z.object).
export const procedureCreateSchema = z.object({
  TITLE: text(255),
  SUMMARY: nullableText(2000),
  /**
   * Catégorie (n'importe quel niveau de l'arborescence) : facultative si la
   * fiche est affiliée à une application (cf. utils.assertClassified).
   */
  CATID: nullableId,
  /** Application UNIS affiliée (facultative). */
  APPID: nullableId,
  /** Fiche réservée aux utilisateurs de l'application (défaut : oui, s'il y en a une). */
  APPRESTRICT: bool,
  OWNER: nullableText(150),
  REVIEWDAT: nullableDate,
  KEYWORDS: keywords.optional(),
  /** Publier immédiatement (sinon : brouillon). */
  PUBLISH: bool.default(false),
  /** Motif / commentaire de la première version. */
  COMMENT: nullableText(1000),
  /** Texte saisi : remplace l'extraction automatique (vide → extraction). */
  CONTENTTEXT: contentText,
});

export const procedureUpdateSchema = z.object({
  TITLE: text(255).optional(),
  SUMMARY: nullableText(2000),
  /** Catégorie : vide → aucune, seulement avec une application affiliée. */
  CATID: nullableId,
  /** Application UNIS affiliée : vide → aucune. */
  APPID: nullableId,
  APPRESTRICT: bool,
  OWNER: nullableText(150),
  REVIEWDAT: nullableDate,
  KEYWORDS: keywords.optional(),
  /** Texte de la version en vigueur (remplace le texte extrait). */
  CONTENTTEXT: contentText,
});

export const procedureStatusSchema = z.object({
  STATUS: z.enum(STATUSES),
  COMMENT: nullableText(1000),
});

export const procedureDeleteSchema = z.object({
  /** false = restaurer une fiche supprimée. */
  DLTD: bool.default(true),
});

export const versionCreateSchema = z.object({
  COMMENT: nullableText(1000),
  /** Publier la fiche avec cette nouvelle version. */
  PUBLISH: bool.default(false),
  /** Brouillon : la version en vigueur ne change pas avant validation. */
  DRAFT: bool.default(false),
});

/** Refus d'un brouillon : motif obligatoire (traçabilité). */
export const versionRejectSchema = z.object({
  COMMENT: text(1000),
});

/** Remplacement du fichier d'une version : motif obligatoire (traçabilité). */
export const versionFileReplaceSchema = z.object({
  COMMENT: text(1000),
});

export const versionRestoreSchema = z.object({
  COMMENT: nullableText(1000),
});

export const versionReindexSchema = z.object({
  /** Faire aussi porter la recherche sur ce texte si la version n'est pas en vigueur. */
  APPLY: bool.default(false),
});

export const textQuerySchema = z.object({
  prcid: id,
  /** Version (rédacteurs) ; version courante par défaut. */
  VERID: id.optional(),
});

export const fileQuerySchema = z.object({
  /** inline = consultation dans le navigateur, attachment = téléchargement. */
  DISPOSITION: z.enum(["inline", "attachment"]).default("inline"),
  /** original = document déposé, preview = aperçu PDF généré. */
  KIND: z.enum(["original", "preview"]).default("original"),
});

/** Lien direct (module files) : document visé, version en vigueur si VERNUM absent. */
export const fileLinkTargetSchema = z.object({
  PRCID: id,
  VERNUM: id.optional(),
  KIND: z.enum(["original", "preview"]).default("original"),
});

/* ─────────────────────────────────────────────
   Journal / consultations
───────────────────────────────────────────── */

export const historyQuerySchema = z.object({
  PRCID: id.optional(),
  USRID: id.optional(),
  ACTION: z.string().trim().max(30).optional(),
  FROM: nullableDate,
  TO: nullableDate,
  LIMIT: z.coerce.number().int().min(1).max(5000).default(500),
});

/* ─────────────────────────────────────────────
   Catégories
───────────────────────────────────────────── */

const color = z.preprocess(
  emptyToNull,
  z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{3,8}$/, "Couleur attendue au format #RRGGBB.")
    .nullish(),
);

const icon = z.preprocess(
  emptyToNull,
  z
    .string()
    .trim()
    .max(50)
    .regex(/^[a-z0-9-]+$/, "Nom d'icône Font Awesome attendu (ex: truck).")
    .nullish(),
);

export const categoryListQuerySchema = z.object({
  /** Inclure les catégories désactivées (rédacteurs). */
  ALL: bool,
});

export const categoryCreateSchema = z.object({
  NAME: text(100),
  DESCR: nullableText(500),
  PARENTID: nullableId,
  COLOR: color,
  ICON: icon,
  SORTORD: z.coerce.number().int().min(0).max(100000).optional(),
});

export const categoryUpdateSchema = z.object({
  NAME: text(100).optional(),
  DESCR: nullableText(500),
  PARENTID: nullableId,
  COLOR: color,
  ICON: icon,
  SORTORD: z.coerce.number().int().min(0).max(100000).optional(),
  ACTIVE: bool,
});

/* ─────────────────────────────────────────────
   Assistant IA Unisson (POST /procs/assistant/chat)
   Mêmes limites que les autres applications (cf. modules/fsa/validators.js).
───────────────────────────────────────────── */
export const ASSISTANT_MESSAGE_MAX = 8000;
export const ASSISTANT_HISTORY_MAX = 40;
export const ASSISTANT_INSTRUCTIONS_MAX = 4000;

/** Identifiant d'une conversation (UUID, cf. crypto.randomUUID du chat). */
const assistantConversationId = z
  .string()
  .trim()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    "Identifiant de conversation invalide (UUID attendu).",
  )
  .transform((value) => value.toLowerCase());

export const assistantChatSchema = z.object({
  conversationId: assistantConversationId,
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
  // Consignes de format (@uvcdr/unisson), ajoutées après le prompt métier.
  instructions: z
    .string()
    .trim()
    .max(ASSISTANT_INSTRUCTIONS_MAX)
    .nullish()
    .transform((value) => value || ""),
  // Procédure ouverte : seul son identifiant est accepté, elle est rechargée
  // avec les droits de l'utilisateur.
  pageContext: z
    .object({ prcid: id.nullish().transform((value) => value ?? undefined) })
    .nullish()
    .transform((value) => value ?? {}),
});

/** GET / DELETE /procs/assistant/conversations/:id */
export const assistantConversationParamsSchema = z.object({
  id: assistantConversationId,
});
