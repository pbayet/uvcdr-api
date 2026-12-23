import { z } from "zod";
import * as services from "../services.js";
import * as utils from "../utils.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — outils Procédures (lecture seule)

   Droits : ceux de l'application. Chaque lecture passe par les services
   du module avec `user.ctx` (utils.getUserContext) : un lecteur ne trouve
   que les procédures publiées, une procédure non visible est présentée
   comme introuvable. La corbeille n'est jamais consultée.

   Le texte lu par l'assistant n'est pas tracé dans PROCCONSULTS, comme
   GET /procedures/:prcid/text : seule l'ouverture du document l'est.
═══════════════════════════════════════════════════════════════ */

const MAX_ROWS = 15;
/** Texte de document transmis au modèle par appel : le résultat complet doit
 *  tenir sous MAX_TOOL_RESULT_CHARS (8000, core/services/ai.agent.js). */
export const MAX_TEXT_CHARS = 5500;
/** Taille d'un passage cherché dans un document plus long. */
const PASSAGE_CHARS = 1100;
/** Mots cherchés séparément quand aucun document ne les contient tous. */
const MAX_FALLBACK_TERMS = 4;

const STATUS_LABELS = {
  DRAFT: "Brouillon",
  PUBLISHED: "Publiée",
  ARCHIVED: "Archivée",
};

/* ─────────────────────────────────────────────
   Helpers
───────────────────────────────────────────── */

/** Minuscules sans accents. */
const fold = (text) =>
  String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

/** Supprime les clés vides : null, undefined, "", tableaux vides. */
function compact(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(
      ([, v]) =>
        v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length),
    ),
  );
}

/** Date (Date ou ISO) → "JJ/MM/AAAA", à l'heure de Paris. */
function frDate(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris" }).format(date);
}

/** Mots sans intérêt pour la recherche (déjà sans accents). */
const STOP_WORDS = new Set(
  (
    "a au aux avec ce ces cet cette comment dans de des du elle en est et faire faut il ils je la le les leur lui " +
    "ma mais me mes moi mon ne nos notre nous on ou par pas pour quand que quel quelle quelles quels qui quoi sa se " +
    "ses si son sont sur ta te tes toi ton tu un une vos votre vous fait doit dois peut peux procedure procedures " +
    "document documents mode modes operatoire operatoires"
  ).split(" "),
);

/**
 * Mots utiles d'une question : « Comment nettoyer les cuves ? » →
 * ["nettoyer", "cuve"]. Le pluriel est retiré (la recherche se fait par
 * morceau de mot : « cuve » trouve aussi « cuves ») ; les expressions entre
 * guillemets et les références sont gardées telles quelles.
 */
export function searchTerms(text) {
  const terms = [];
  const re = /"([^"]+)"|([\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*)/gu;
  for (const [, quoted, word] of String(text ?? "").matchAll(re)) {
    if (quoted) {
      if (quoted.trim().length >= 2) terms.push(quoted.trim());
      continue;
    }
    if (word.length < 2 || STOP_WORDS.has(fold(word))) continue;
    terms.push(/^\p{L}{4,}[sx]$/u.test(word) ? word.slice(0, -1) : word);
  }
  return [...new Map(terms.map((t) => [fold(t), t])).values()].slice(0, 8);
}

const toSearch = (terms) =>
  terms.map((t) => (/\s/.test(t) ? `"${t}"` : t)).join(" ");

/** Référence affichée : REFCODE, ou « #12 » pour une fiche sans référence. */
export const referenceOf = (proc) => proc.REFCODE || `#${proc.PRCID}`;

const REFERENCE_IN_TEXT = /\bPROC-[A-Z]{1,3}-\d{3,}\b|#\d+\b/gi;

/** Références citées dans la dernière réponse de l'assistant, dans l'ordre. */
export function referencesInLastReply(messages = []) {
  const last = [...messages].reverse().find((m) => m.role === "assistant");
  const found = String(last?.content ?? "").match(REFERENCE_IN_TEXT) ?? [];
  return [...new Set(found.map((r) => r.toUpperCase()))];
}

/**
 * Charge une procédure par sa référence, avec les droits de l'utilisateur.
 * @returns {Promise<object|null>} fiche formatée, ou null si introuvable.
 */
export async function loadProcedure(reference, user) {
  const ref = String(reference ?? "").trim().toUpperCase();
  const byId = /^#(\d{1,9})$/.exec(ref);
  if (byId) {
    const row = await services.getProcedure(user.ctx, Number(byId[1]));
    return row ? utils.formatProcedure(row) : null;
  }
  const rows = await services.listProcedures(user.ctx, { SEARCH: ref });
  const row = rows.find((r) => String(r.REFCODE ?? "").toUpperCase() === ref);
  return row ? utils.formatProcedure(row) : null;
}

const REFERENCE_FORMAT = /^(PROC-[A-Z]{1,3}-\d{3,}|#\d{1,9})$/i;

/**
 * Procédure désignée par le modèle : référence exacte ou, comme il passe
 * souvent le titre à la place, un titre qui désigne une seule procédure
 * visible. Sinon `error`, le résultat à renvoyer au modèle.
 */
async function resolveProcedure(designation, user) {
  const proc = await loadProcedure(designation, user);
  if (proc) return { proc };

  const terms = REFERENCE_FORMAT.test(designation) ? [] : searchTerms(designation);
  const found = terms.length
    ? (await services.listProcedures(user.ctx, { SEARCH: toSearch(terms) })).map(utils.formatProcedure)
    : [];
  const sameTitle = found.filter((p) => fold(p.TITLE) === fold(designation));
  const matches = sameTitle.length ? sameTitle : found;
  if (matches.length === 1) return { proc: matches[0] };

  return {
    error: matches.length
      ? {
          trouve: false,
          message: `Plusieurs procédures correspondent à « ${designation} » : demande à l'utilisateur laquelle.`,
          procedures: matches.slice(0, MAX_ROWS).map((p) => mapListItem(p, user)),
        }
      : {
          trouve: false,
          message: `Aucune procédure accessible pour « ${designation} ». Ne devine jamais une référence : utilise rechercher_procedures pour retrouver la bonne.`,
        },
  };
}

const categoryPath = (proc) =>
  (proc.CAT?.PATH ?? []).map((c) => c.NAME).join(" › ");

/** Ligne de liste pour le modèle. */
function mapListItem(proc, user) {
  return compact({
    reference: referenceOf(proc),
    titre: proc.TITLE,
    categorie: categoryPath(proc),
    resume: proc.SUMMARY ? proc.SUMMARY.slice(0, 200) : null,
    extrait: proc.MATCHINCONTENT ? proc.SNIPPET : null,
    statut: user.ctx.ISEDITOR ? STATUS_LABELS[proc.STATUS] : null,
    revision_depassee: user.ctx.ISEDITOR && proc.OVERDUE ? true : null,
  });
}

/** Catégorie désignée par son nom (exact, sinon partiel s'il est unique). */
async function findCategory(name, user) {
  const rows = await services.getCategories(user.ctx);
  const wanted = fold(name).trim();
  const exact = rows.filter((c) => fold(c.NAME) === wanted);
  const matches = exact.length ? exact : rows.filter((c) => fold(c.NAME).includes(wanted));
  return { category: matches.length === 1 ? matches[0] : null, matches, rows };
}

/**
 * Procédures contenant tous les mots ; à défaut, celles qui en contiennent
 * le plus (`partial`) : une question en langage courant contient souvent un
 * mot absent du document.
 */
async function searchProcedures(terms, filters, user) {
  const rows = await services.listProcedures(user.ctx, {
    ...filters,
    ...(terms.length ? { SEARCH: toSearch(terms) } : {}),
  });
  if (rows.length || terms.length < 2) return { rows, partial: false };

  const lists = await Promise.all(
    terms
      .slice(0, MAX_FALLBACK_TERMS)
      .map((t) => services.listProcedures(user.ctx, { ...filters, SEARCH: toSearch([t]) })),
  );
  const found = new Map();
  for (const row of lists.flat()) {
    const entry = found.get(row.PRCID) ?? { row, hits: 0, score: 0 };
    entry.hits += 1;
    entry.score += row.SCORE ?? 0;
    found.set(row.PRCID, entry);
  }
  return {
    rows: [...found.values()]
      .sort((a, b) => b.hits - a.hits || b.score - a.score)
      .map((e) => e.row),
    partial: found.size > 0,
  };
}

/** Texte de document allégé : espaces et lignes vides en trop retirés. */
const cleanText = (text) =>
  String(text ?? "")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();

/**
 * Partie d'un document à transmettre au modèle : le texte entier s'il est
 * court ; sinon les passages qui contiennent le plus de mots cherchés, dans
 * l'ordre du document ; à défaut, le début.
 *
 * @returns {{ text: string, scope: "complet" | "passages" | "debut" }}
 */
export function selectText(raw, terms = [], maxChars = MAX_TEXT_CHARS) {
  const text = cleanText(raw);
  if (text.length <= maxChars) return { text, scope: "complet" };

  const wanted = terms.map(fold).filter(Boolean);
  if (wanted.length) {
    // Passages qui se chevauchent d'un quart, pour ne pas couper une réponse.
    const step = Math.round(PASSAGE_CHARS * 0.75);
    const passages = [];
    for (let start = 0; start < text.length; start += step) {
      const content = text.slice(start, start + PASSAGE_CHARS);
      const folded = fold(content);
      const hits = wanted.filter((t) => folded.includes(t)).length;
      const count = wanted.reduce((n, t) => n + folded.split(t).length - 1, 0);
      if (hits) passages.push({ start, hits, count });
    }
    const kept = passages
      .sort((a, b) => b.hits - a.hits || b.count - a.count || a.start - b.start)
      .slice(0, Math.floor(maxChars / (PASSAGE_CHARS + 10)))
      .sort((a, b) => a.start - b.start);

    if (kept.length) {
      let result = "";
      let end = 0;
      for (const { start } of kept) {
        const from = Math.max(start, end);
        const joined = result !== "" && from === end;
        if (!joined && from > 0) result += result ? "\n[…]\n" : "[…] ";
        end = Math.min(start + PASSAGE_CHARS, text.length);
        result += text.slice(from, end);
      }
      if (end < text.length) result += " […]";
      return { text: result, scope: "passages" };
    }
  }
  return { text: `${text.slice(0, maxChars)} […]`, scope: "debut" };
}

const ORDINAL_WORDS = {
  premier: 1, premiere: 1, second: 2, seconde: 2, deuxieme: 2,
  troisieme: 3, quatrieme: 4, cinquieme: 5, sixieme: 6, septieme: 7,
  huitieme: 8, neuvieme: 9, dixieme: 10,
};

/**
 * Place désignée dans le dernier message de l'utilisateur (« ouvre la 2e »,
 * « la dernière ») : 1, 2… ou -1 pour la dernière ; null si aucune, ou si le
 * message cite une référence. Même rôle que dans modules/fsa/assistant :
 * un petit modèle se trompe souvent de ligne.
 */
export function ordinalInLastUserMessage(messages = []) {
  const last = [...messages].reverse().find((m) => m.role === "user");
  const text = fold(last?.content);
  if (!text || text.search(REFERENCE_IN_TEXT) >= 0) return null;
  if (/\bderni(er|ere)\b/.test(text)) return -1;
  for (const [word, rank] of Object.entries(ORDINAL_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(text)) return rank;
  }
  const digits = /(?:^|\D)(\d{1,2}) ?(?:er|ere|re|e|eme|ieme|°)(?![a-z])/.exec(text);
  return digits ? Number(digits[1]) : null;
}

/* ─────────────────────────────────────────────
   Outils
───────────────────────────────────────────── */

const referenceSchema = z.string().trim().min(1).max(200);

const REFERENCE_PARAMETER = {
  type: "string",
  description:
    "Référence de la procédure (ex. PROC-QUA-001), telle que renvoyée par un outil ou donnée par l'utilisateur. À défaut, son titre.",
};

const rechercherProcedures = {
  name: "rechercher_procedures",
  description:
    "Recherche des procédures par mots-clés, y compris dans le texte des documents, et/ou par catégorie. " +
    "À utiliser pour toute question sur la façon de faire quelque chose dans l'entreprise, pour retrouver une procédure ou pour lister celles d'une catégorie. " +
    "Passe 1 à 3 mots importants, pas une phrase. " +
    `Renvoie au plus ${MAX_ROWS} procédures, les plus pertinentes d'abord, avec le nombre total trouvé.`,
  parameters: {
    type: "object",
    properties: {
      texte: {
        type: "string",
        description: "Mots importants (ex. « nettoyage cuve »). Facultatif.",
      },
      categorie: {
        type: "string",
        description:
          "Nom d'une catégorie, seulement si l'utilisateur en cite une. Facultatif.",
      },
    },
    additionalProperties: false,
  },
  schema: z.object({
    texte: z.string().trim().max(200).optional(),
    categorie: z.string().trim().max(150).optional(),
  }),
  async run({ texte, categorie }, { user }) {
    const filters = {};
    if (categorie) {
      const { category, matches, rows } = await findCategory(categorie, user);
      if (!category) {
        return {
          trouve: false,
          message: matches.length
            ? `Plusieurs catégories correspondent à « ${categorie} » : demande laquelle.`
            : `Catégorie « ${categorie} » inconnue.`,
          categories: (matches.length ? matches : rows).slice(0, 40).map((c) => c.NAME),
        };
      }
      filters.CATID = category.CATID;
    }

    const { rows, partial } = await searchProcedures(searchTerms(texte), filters, user);
    const procedures = rows
      .slice(0, MAX_ROWS)
      .map((r) => mapListItem(utils.formatProcedure(r), user));
    return {
      total: rows.length,
      affichees: procedures.length,
      ...(partial
        ? { remarque: "Aucune procédure ne contient tous les mots : celles-ci n'en contiennent qu'une partie. Dis-le à l'utilisateur." }
        : {}),
      procedures,
    };
  },
};

const lireProcedure = {
  name: "lire_procedure",
  description:
    "Lit une procédure à partir de sa référence : fiche (catégorie, responsable, version, dates) et texte du document en vigueur. " +
    "À utiliser avant de répondre sur le contenu d'une procédure ou de la résumer. " +
    "Pour une question précise, passe `recherche` : dans un long document, seuls les passages utiles sont renvoyés.",
  parameters: {
    type: "object",
    properties: {
      reference: REFERENCE_PARAMETER,
      recherche: {
        type: "string",
        description:
          "Mots importants de la question posée sur ce document (ex. « température rinçage »). Facultatif.",
      },
    },
    required: ["reference"],
    additionalProperties: false,
  },
  schema: z.object({
    reference: referenceSchema,
    recherche: z.string().trim().max(200).optional(),
  }),
  async run({ reference, recherche }, { user }) {
    const { proc, error } = await resolveProcedure(reference, user);
    if (!proc) return error;

    const row = proc.CURRENT ? await services.getVersionText(proc.CURRENT.VERID) : null;
    const { text, scope } = selectText(row?.CONTENTTEXT, searchTerms(recherche));

    let remarque = null;
    if (!text) {
      remarque =
        "Le texte de ce document n'est pas disponible (document scanné ou pas encore analysé) : invite l'utilisateur à ouvrir le document, sans deviner son contenu.";
    } else if (scope !== "complet") {
      remarque =
        scope === "passages"
          ? "Document long : seuls les passages qui contiennent les mots cherchés sont donnés."
          : "Document long : seul le début est donné. Pour une question précise, rappelle cet outil avec `recherche` ; pour un résumé, précise qu'il ne porte que sur le début.";
    }

    return compact({
      reference: referenceOf(proc),
      titre: proc.TITLE,
      resume: proc.SUMMARY,
      categorie: categoryPath(proc),
      application: proc.APP?.APPNAM,
      responsable: proc.OWNER,
      statut: STATUS_LABELS[proc.STATUS],
      version: proc.CURRENT?.VERNUM,
      date_version: frDate(proc.CURRENT?.CREDAT),
      publiee_le: frDate(proc.PUBDAT),
      prochaine_revision: frDate(proc.REVIEWDAT),
      revision_depassee: proc.OVERDUE || null,
      lecture_confirmee_par_utilisateur: proc.ACKED ? "oui" : "non",
      remarque,
      texte_du_document: text,
    });
  },
};

const listerCategories = {
  name: "lister_categories",
  description:
    "Liste les catégories de procédures avec leur nombre de procédures. À utiliser quand l'utilisateur demande quelles catégories ou quels sujets existent.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  schema: z.object({}),
  async run(_args, { user }) {
    const rows = await services.getCategories(user.ctx);
    const byId = new Map(rows.map((c) => [c.CATID, c]));
    const path = (c) => {
      const names = [];
      for (let cur = c; cur && names.length < utils.MAX_CATEGORY_DEPTH; cur = byId.get(cur.PARENTID)) {
        names.unshift(cur.NAME);
      }
      return names.join(" › ");
    };
    return {
      total: rows.length,
      categories: rows
        .map((c) => ({ categorie: path(c), procedures: (c.PROCCOUNT ?? 0) + (c.LINKEDCOUNT ?? 0) }))
        .sort((a, b) => a.categorie.localeCompare(b.categorie, "fr"))
        .slice(0, 80),
    };
  },
};

/**
 * Action d'interface (cf. core/services/ai.agent.js) : la procédure est
 * vérifiée ici avec les droits de l'utilisateur, puis rechargée par le front.
 */
const ouvrirProcedure = {
  name: "ouvrir_procedure",
  description:
    "Ouvre à l'écran la fiche d'une procédure, quand l'utilisateur demande de l'ouvrir, l'afficher ou y aller. " +
    "S'il la désigne par sa place dans ta dernière liste (« la première », « la 2e », « la dernière »), passe seulement `position` (1 = première, -1 = dernière). " +
    "Sinon passe `reference`, ou le titre donné par l'utilisateur. " +
    "N'ouvre qu'une seule procédure par réponse.",
  parameters: {
    type: "object",
    properties: {
      reference: REFERENCE_PARAMETER,
      position: {
        type: "integer",
        description:
          "Place dans ta dernière liste : 1 = première, 2 = deuxième, -1 = dernière.",
      },
    },
    additionalProperties: false,
  },
  schema: z
    .object({
      reference: referenceSchema.optional(),
      position: z.coerce.number().int().min(-1).max(50).optional(),
    })
    .refine((a) => a.reference || (a.position != null && a.position !== 0), {
      message: "reference ou position est obligatoire.",
      path: ["reference"],
    }),
  async run({ reference, position }, { user, addAction, messages }) {
    // La place écrite par l'utilisateur prime sur le choix du modèle, mais
    // seulement s'il choisit dans la dernière liste (cf. ouvrir_dossier, FSA).
    const listed = referencesInLastReply(messages);
    if (position != null || (reference && listed.includes(reference.toUpperCase()))) {
      position = ordinalInLastUserMessage(messages) ?? position;
    }
    if (position) {
      const target = listed[position === -1 ? listed.length - 1 : position - 1];
      if (!target) {
        return {
          ouvert: false,
          message: listed.length
            ? `Ta dernière réponse ne cite que ${listed.length} procédure(s) : demande à l'utilisateur laquelle ouvrir.`
            : "Ta dernière réponse ne cite aucune référence : retrouve la procédure avec rechercher_procedures.",
        };
      }
      reference = target;
    }

    const { proc, error } = await resolveProcedure(reference, user);
    if (!proc) return error;

    addAction({ type: "OPEN_PROCEDURE", PRCID: proc.PRCID });
    return {
      ouvert: true,
      reference: referenceOf(proc),
      titre: proc.TITLE,
      message:
        "Sa fiche s'ouvre à l'écran. Confirme-le en une phrase courte avec cette référence et ce titre, sans autre commentaire.",
    };
  },
};

export const tools = [
  rechercherProcedures,
  lireProcedure,
  listerCategories,
  ouvrirProcedure,
];
