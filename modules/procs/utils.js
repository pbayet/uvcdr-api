import { getImpersonation } from "../../core/middlewares/auth.middleware.js";

/* ─────────────────────────────────────────────
   Droits
───────────────────────────────────────────── */

/** Code de l'application (JWT `application`, USERSMANAGER.APPLICATIONS.APPCOD). */
export const APP_CODE = "PROCS";

/**
 * Profils "rédacteurs" : ajout, modification, publication, archivage des
 * procédures et gestion des catégories. PROCS_EDITOR_PERMS (liste PRMNAM
 * séparée par des virgules) si défini, sinon MODIFY_PERMS (DEV,
 * SUPERADMIN, ADMIN) — même convention que modules/faq/utils.js.
 */
export function isEditorPermission(permission) {
  const editors = (process.env.PROCS_EDITOR_PERMS || process.env.MODIFY_PERMS || "")
    .split(",")
    .map((p) => p.trim().toUpperCase())
    .filter(Boolean);

  return editors.includes(String(permission || "").toUpperCase());
}

/**
 * Contexte de l'utilisateur courant. Le jeton doit avoir été émis pour
 * l'application PROCS : la permission (donc le rôle de rédacteur) portée par
 * un jeton d'une autre application UNIS ne vaut pas ici.
 */
export function getUserContext(req) {
  const payload = req?.payload;
  const USRID = Number(payload?.data?.id);
  if (!USRID) throw new Error("INVALID_TOKEN");
  if (payload?.application !== APP_CODE) throw new Error("ACCESS_DENIED_WO_LOGOUT");

  let DEVEMAIL = null;
  try {
    DEVEMAIL = getImpersonation(payload)?.devEmail ?? null;
  } catch {
    DEVEMAIL = null;
  }

  return {
    USRID,
    ISEDITOR: isEditorPermission(payload?.permission),
    USRNAM:
      `${payload?.data?.FirstName ?? ""} ${payload?.data?.LastName ?? ""}`.trim() ||
      `Utilisateur #${USRID}`,
    DEVEMAIL,
  };
}

export function assertEditor(ctx) {
  if (!ctx.ISEDITOR) throw new Error("ACCESS_DENIED_WO_LOGOUT");
}

/** Erreur "ad hoc" avec statut HTTP (cf. error.middleware.js, branche err.status). */
export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/* ─────────────────────────────────────────────
   Formatage (cf. entities/procedures côté front)
───────────────────────────────────────────── */

const splitKeywords = (value) =>
  value ? String(value).split("|").filter(Boolean).sort((a, b) => a.localeCompare(b, "fr")) : [];

const toIsoDate = (value) => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  // Colonne DATE : renvoyée à minuit UTC par mssql.
  return d.toISOString().slice(0, 10);
};

export function formatProcedure(row) {
  const reviewDate = toIsoDate(row.REVIEWDAT);
  return {
    PRCID: row.PRCID,
    REFCODE: row.REFCODE ?? null,
    TITLE: row.TITLE,
    SUMMARY: row.SUMMARY ?? null,
    OWNER: row.OWNER ?? null,
    STATUS: row.STATUS,
    REVIEWDAT: reviewDate,
    OVERDUE: !!reviewDate && reviewDate < new Date().toISOString().slice(0, 10),
    PUBDAT: row.PUBDAT ?? null,
    DLTD: !!row.DLTD,
    CREDAT: row.CREDAT,
    UPDDAT: row.UPDDAT ?? null,
    CREUSR: row.CREUSR,
    CREUSRNAM: row.CREUSRNAM ?? (row.CREUSR ? `Utilisateur #${row.CREUSR}` : ""),
    UPDUSR: row.UPDUSR ?? null,
    UPDUSRNAM: row.UPDUSRNAM ?? (row.UPDUSR ? `Utilisateur #${row.UPDUSR}` : ""),
    CAT: row.CATID
      ? {
          CATID: row.CATID,
          NAME: row.CATNAME,
          COLOR: row.CATCOLOR ?? null,
          ICON: row.CATICON ?? null,
          PARENT: row.CATPARENTID
            ? { CATID: row.CATPARENTID, NAME: row.CATPARENTNAME }
            : null,
          // false si la catégorie ou un de ses parents est désactivé (fiche
          // alors masquée aux lecteurs) ; INACTIVENAME : la catégorie en cause.
          ACTIVE: row.CATACTIVE === undefined ? true : !!row.CATACTIVE,
          INACTIVENAME: row.CATINACTIVENAME ?? null,
          // Chemin complet, de la catégorie racine à la catégorie elle-même.
          PATH: [
            row.CATGPID ? { CATID: row.CATGPID, NAME: row.CATGPNAME } : null,
            row.CATPARENTID ? { CATID: row.CATPARENTID, NAME: row.CATPARENTNAME } : null,
            { CATID: row.CATID, NAME: row.CATNAME },
          ].filter(Boolean),
        }
      : null,
    // Application UNIS affiliée ; APPRESTRICT : fiche visible des seuls
    // lecteurs qui ont un droit sur elle (cf. services.APP_ACCESS).
    APP: row.APPID
      ? { APPID: row.APPID, APPCOD: row.APPCOD ?? null, APPNAM: row.APPNAM ?? row.APPCOD ?? `Application #${row.APPID}`, APPLOGO: row.APPLOGO?.trim() || null }
      : null,
    APPRESTRICT: !!row.APPID && !!row.APPRESTRICT,
    KEYWORDS: splitKeywords(row.KEYWORDS),
    VERSIONCOUNT: row.VERSIONCOUNT ?? 0,
    CURRENT: row.CURVERID
      ? {
          VERID: row.CURVERID,
          VERNUM: row.VERNUM,
          ORIGINALNAME: row.ORIGINALNAME,
          EXTENSION: row.EXTENSION,
          MIMETYPE: row.MIMETYPE,
          SIZEBYTES: row.SIZEBYTES != null ? Number(row.SIZEBYTES) : null,
          TEXTSTATUS: row.TEXTSTATUS,
          PAGES: row.PAGES ?? null,
          HASPREVIEW: !!row.HASPREVIEW,
          CREDAT: row.VERDAT,
          COMMENT: row.VERCOMMENT ?? null,
        }
      : null,
    /** Rédacteurs : numéro de la version en brouillon, à valider. */
    DRAFTVERNUM: row.DRAFTVERNUM ?? null,
    /** Mise à disposition du document en vigueur (dépôt, validation ou publication). */
    AVAILDAT: row.AVAILDAT ?? null,
    ACKED: !!row.ACKED,
    /** Dernière version dont l'utilisateur a confirmé la lecture. */
    MYACKVERNUM: row.MYACKVERNUM ?? null,
    MYLASTVIEW: row.MYLASTVIEW ?? null,
    // Recherche
    SCORE: row.SCORE ?? 0,
    SNIPPET: row.SNIPPET
      ? `${row.SNIPPETCUT ? "…" : ""}${String(row.SNIPPET).replace(/\s+/g, " ").trim()}…`
      : null,
    MATCHINCONTENT: !!row.MATCHINCONTENT,
  };
}

/** États d'une version : brouillon à valider, validée, refusée. */
export const VERSION_STATES = { DRAFT: "DRAFT", VALID: "VALID", REJECTED: "REJECTED" };

export const versionState = (row) => row.STATE ?? VERSION_STATES.VALID;

/** Version consultable par les lecteurs, partageable et rétablissable ? */
export const isValidVersion = (row) => versionState(row) === VERSION_STATES.VALID;

/**
 * Un brouillon est validé par un autre rédacteur que celui qui a déposé son
 * fichier actuel (dépôt initial ou dernier remplacement).
 */
export const canValidateVersion = (ctx, row) =>
  ctx.ISEDITOR && versionState(row) === VERSION_STATES.DRAFT && (row.FILEUSR ?? row.CREUSR) !== ctx.USRID;

export function formatVersion(row, ctx = null) {
  return {
    VERID: row.VERID,
    PRCID: row.PRCID,
    VERNUM: row.VERNUM,
    COMMENT: row.COMMENT ?? null,
    ORIGINALNAME: row.ORIGINALNAME,
    EXTENSION: row.EXTENSION,
    MIMETYPE: row.MIMETYPE,
    SIZEBYTES: row.SIZEBYTES != null ? Number(row.SIZEBYTES) : null,
    CHECKSUM: row.CHECKSUM ?? null,
    TEXTSTATUS: row.TEXTSTATUS,
    PAGES: row.PAGES ?? null,
    HASFILE: !!row.FILECODE,
    HASPREVIEW: !!row.PREVIEWCODE,
    CREUSR: row.CREUSR,
    CREUSRNAM: row.CREUSRNAM ?? `Utilisateur #${row.CREUSR}`,
    CREDAT: row.CREDAT,
    ISCURRENT: !!row.ISCURRENT,
    STATE: versionState(row),
    /** Validation (ou refus) d'une version passée par un brouillon. */
    VALUSRNAM: row.VALUSR ? (row.VALUSRNAM ?? `Utilisateur #${row.VALUSR}`) : null,
    VALDAT: row.VALDAT ?? null,
    CANVALIDATE: !!ctx && canValidateVersion(ctx, row),
    ACKCOUNT: row.ACKCOUNT ?? 0,
  };
}

export function formatHistory(row) {
  let DETAILS = null;
  if (row.DETAILS) {
    try {
      DETAILS = JSON.parse(row.DETAILS);
    } catch {
      DETAILS = { raw: row.DETAILS };
    }
  }
  return {
    HISID: row.HISID,
    PRCID: row.PRCID,
    REFCODE: row.REFCODE ?? null,
    TITLE: row.TITLE,
    VERID: row.VERID ?? null,
    VERNUM: row.VERNUM ?? null,
    ACTION: row.ACTION,
    DETAILS,
    USRID: row.USRID,
    USRNAM: row.USRNAM ?? `Utilisateur #${row.USRID}`,
    DEVEMAIL: row.DEVEMAIL ?? null,
    CREDAT: row.CREDAT,
  };
}

export function formatReader(row) {
  return {
    USRID: row.USRID,
    USRNAM: row.USRNAM ?? `Utilisateur #${row.USRID}`,
    EMAIL: row.EMAIL ?? null,
    VIEWS: row.VIEWS ?? 0,
    DOWNLOADS: row.DOWNLOADS ?? 0,
    LASTVIEW: row.LASTVIEW ?? null,
    LASTVERNUM: row.LASTVERNUM ?? null,
    CURACKDAT: row.CURACKDAT ?? null,
    LASTACKVERNUM: row.LASTACKVERNUM ?? null,
    LASTACKDAT: row.LASTACKDAT ?? null,
  };
}

/* ─────────────────────────────────────────────
   Référence générée (PROC-QUA-001)
───────────────────────────────────────────── */

/**
 * Préfixe de la référence d'une procédure d'après le nom de sa catégorie
 * racine : 3 lettres majuscules sans accent (« Qualité » → « PROC-QUA- »,
 * « Ressources humaines » → « PROC-RES- »), complétées par les mots suivants
 * si le premier est trop court (« RH » → « PROC-RH- » faute de mieux).
 * Sans catégorie exploitable : « PROC-GEN- ».
 */
export function refcodePrefix(rootCategoryName) {
  const letters = String(rootCategoryName ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter(Boolean)
    .join("")
    .slice(0, 3);
  return `PROC-${letters || "GEN"}-`;
}

/**
 * Une fiche est rangée dans une catégorie ou affiliée à une application
 * UNIS (ou les deux) : sans l'une ni l'autre, elle serait introuvable en
 * naviguant.
 */
export function assertClassified({ CATID, APPID }) {
  if (!CATID && !APPID) {
    throw httpError(400, "La catégorie est obligatoire si aucune application UNIS n'est choisie.");
  }
}

/** Numéro sur 3 chiffres au moins (1 → « 001 », 1234 → « 1234 »). */
export function formatRefcode(prefix, num) {
  return `${prefix}${String(num).padStart(3, "0")}`;
}

/** Profondeur maximale de l'arborescence des catégories. */
export const MAX_CATEGORY_DEPTH = 3;

/**
 * Catégories système (PROCCATEGORIES.SYSCODE), gérées par l'API : la
 * catégorie « Applications UNIS » et, dessous, une catégorie par application.
 */
export const SYSCODES = { APPROOT: "APPROOT", APP: "APP" };

/**
 * Catégories à afficher parmi `rows` (services.getCategories). Seules celles
 * des applications UNIS, créées d'office, sont filtrées :
 *   - lecteur : retirées s'il n'a aucune procédure à y lire (sous-catégories
 *     comprises) — il ne voit donc pas les applications auxquelles il n'a
 *     pas accès ;
 *   - rédacteur : retirées si l'application n'est plus active et que sa
 *     catégorie n'a jamais servi.
 */
export function visibleCategories(rows, ISEDITOR) {
  if (ISEDITOR) {
    return rows.filter((r) => r.SYSCODE !== SYSCODES.APP || r.APPACTIVE || !r.CANDELETE || r.LINKEDCOUNT > 0);
  }
  const byId = new Map(rows.map((r) => [r.CATID, r]));
  const underApps = new Set();
  const readable = new Set();
  for (const row of rows) {
    // Chemin jusqu'à la racine (borné : 3 niveaux).
    const path = [];
    for (let r = row; r && path.length < MAX_CATEGORY_DEPTH; r = byId.get(r.PARENTID)) path.push(r);
    if (path.some((r) => r.SYSCODE)) underApps.add(row.CATID);
    if (row.PROCCOUNT > 0 || row.LINKEDCOUNT > 0) path.forEach((r) => readable.add(r.CATID));
  }
  return rows.filter((r) => !underApps.has(r.CATID) || readable.has(r.CATID));
}

/**
 * Modification refusée d'une catégorie système (null : acceptée) : son nom
 * et son rangement suivent l'application. Le reste est libre.
 */
export function systemCategoryError(category, data) {
  if (!category.SYSCODE) return null;
  const renamed = data.NAME !== undefined && data.NAME !== category.NAME;
  const moved = data.PARENTID !== undefined && (data.PARENTID ?? null) !== (category.PARENTID ?? null);
  return renamed || moved
    ? `« ${category.NAME} » est une catégorie créée automatiquement : elle ne peut être ni renommée ni déplacée.`
    : null;
}

/**
 * Contrôle le rangement de la catégorie CATID (null : nouvelle catégorie)
 * sous PARENTID, d'après les liens { CATID, PARENTID } de toutes les
 * catégories. Renvoie "NOT_FOUND" (parent inconnu), un message d'erreur,
 * ou null si le rangement est valide : pas de cycle (une catégorie ne peut
 * pas être rangée sous elle-même ni sous une de ses sous-catégories) et
 * MAX_CATEGORY_DEPTH niveaux au plus, en comptant les sous-catégories que
 * CATID emporte avec elle.
 */
export function checkCategoryPlacement(links, CATID, PARENTID) {
  if (!PARENTID) return null;
  const parentOf = new Map(links.map((l) => [l.CATID, l.PARENTID ?? null]));
  if (!parentOf.has(PARENTID)) return "NOT_FOUND";
  if (links.find((l) => l.CATID === PARENTID).SYSCODE === SYSCODES.APPROOT) {
    return "« Applications UNIS » ne contient que les applications : rangez la catégorie dans l'une d'elles.";
  }

  // Niveau du parent (1 = catégorie racine), en détectant un cycle.
  let level = 0;
  for (let id = PARENTID; id != null; id = parentOf.get(id) ?? null) {
    if (CATID && id === CATID) {
      return "Une catégorie ne peut pas être rangée dans elle-même ni dans une de ses sous-catégories.";
    }
    if (++level > MAX_CATEGORY_DEPTH) break;
  }

  // Nombre de niveaux sous CATID (0 : aucune sous-catégorie).
  const height = (id, depth = 0) => {
    if (depth > MAX_CATEGORY_DEPTH) return depth;
    const children = links.filter((l) => l.PARENTID === id);
    return children.length ? Math.max(...children.map((c) => height(c.CATID, depth + 1))) : depth;
  };
  const below = CATID ? height(CATID) : 0;

  if (level + 1 + below > MAX_CATEGORY_DEPTH) {
    return below
      ? `${MAX_CATEGORY_DEPTH} niveaux au plus : avec ses sous-catégories, cette catégorie ne peut pas être rangée ici.`
      : `${MAX_CATEGORY_DEPTH} niveaux au plus : la catégorie parente est déjà au dernier niveau.`;
  }
  return null;
}

/**
 * Raison pour laquelle une catégorie ne peut pas être supprimée (null :
 * supprimable), d'après son utilisation { PROCCOUNT, CHILDCOUNT }.
 */
export function categoryDeleteError({ PROCCOUNT = 0, CHILDCOUNT = 0 } = {}) {
  const reasons = [];
  if (CHILDCOUNT > 0) reasons.push(`${CHILDCOUNT} sous-catégorie${CHILDCOUNT > 1 ? "s" : ""}`);
  if (PROCCOUNT > 0) reasons.push(`${PROCCOUNT} procédure${PROCCOUNT > 1 ? "s" : ""} (corbeille comprise)`);
  if (!reasons.length) return null;
  return `elle contient encore ${reasons.join(" et ")}. Désactivez-la plutôt.`;
}

export function formatCategory(row) {
  return {
    CATID: row.CATID,
    PARENTID: row.PARENTID ?? null,
    NAME: row.NAME,
    DESCR: row.DESCR ?? null,
    COLOR: row.COLOR ?? null,
    ICON: row.ICON ?? null,
    SORTORD: row.SORTORD ?? 0,
    ACTIVE: !!row.ACTIVE,
    PROCCOUNT: row.PROCCOUNT ?? 0,
    /** Catégorie système : fiches affiliées à l'application mais rangées ailleurs. */
    LINKEDCOUNT: row.LINKEDCOUNT ?? 0,
    /** Fiches sans catégorie, toutes confondues (même valeur sur chaque catégorie). */
    UNFILEDCOUNT: row.UNFILEDCOUNT ?? 0,
    /** Catégorie système (SYSCODES) : ni supprimable, ni renommable, ni déplaçable. */
    SYSCODE: row.SYSCODE ?? null,
    APPID: row.APPID ?? null,
    /** Logo de l'application (users-manager) : icône Font Awesome ou URL d'image. */
    APPLOGO: row.APPLOGO?.trim() || null,
    CANDELETE: !!row.CANDELETE && !row.SYSCODE,
  };
}

/**
 * Différences entre la fiche avant/après modification, pour le journal :
 * { CHAMP: { from, to } } (champs réellement modifiés uniquement).
 */
export function diffFields(before, after, fields) {
  const changes = {};
  for (const f of fields) {
    if (after[f] === undefined) continue;
    let from = before[f] ?? null;
    let to = after[f] ?? null;
    if (f === "REVIEWDAT") {
      from = toIsoDate(from);
      to = toIsoDate(to);
    }
    if (Array.isArray(from) || Array.isArray(to)) {
      const a = [...(from ?? [])].sort().join("|");
      const b = [...(to ?? [])].sort().join("|");
      if (a !== b) changes[f] = { from: from ?? [], to: to ?? [] };
      continue;
    }
    if (String(from ?? "") !== String(to ?? "")) changes[f] = { from, to };
  }
  return changes;
}

/** Nom du fichier d'une version : nom d'origine, ou `<nom>.pdf` pour l'aperçu. */
export function versionFileName(version, KIND) {
  const name = String(version.ORIGINALNAME || "document");
  return KIND === "preview" ? `${name.replace(/\.[^.]+$/, "")}.pdf` : name;
}

/** Nom de fichier pour Content-Disposition (RFC 6266 / 5987). */
export function contentDisposition(disposition, filename) {
  const name = String(filename || "document").replace(/[\r\n"]/g, "");
  const ascii = name.normalize("NFKD").replace(/[^\x20-\x7e]/g, "_");
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
