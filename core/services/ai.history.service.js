import sql from "mssql";

import { logger } from "../../config/logger.config.js";
import { runQuery } from "../utils/db.utils.js";
import { getAiHistoryRetentionDays } from "../config/aiHistory.config.js";

/* ═══════════════════════════════════════════════════════════════
   Historique des conversations de l'assistant IA (tables AICONV / AIMSG)

   Base commune à toutes les applications (connexion "aiassistant",
   config/db/aiassistant.db.config.js ; schéma : core/sql/
   AIASSISTANT.tables.sql). Chaque application crée son instance avec
   createAiHistory({ appcode }) (FSA : modules/fsa/assistant/history.js) :
   ses conversations sont distinguées par AICONV.APPCOD.

   Isolation : TOUTES les requêtes de lecture, d'écriture et de suppression
   filtrent sur USRID + APPCOD, valeurs issues du JWT (jamais du front). Une
   conversation d'un autre utilisateur est traitée comme introuvable.

   Conservation : une conversation sans échange depuis plus de
   `retentionDays` jours (AI_HISTORY_RETENTION_DAYS) n'est plus ni listée ni
   chargeable, même avant son passage dans la purge quotidienne
   (purgeExpired).

   Dates : SYSUTCDATETIME() côté SQL, relues en UTC par mssql (useUTC).
═══════════════════════════════════════════════════════════════ */

/** Longueur max du titre (première question). */
export const TITLE_MAX_LENGTH = 80;
/** Longueur max de l'aperçu (début de la dernière réponse). */
export const PREVIEW_MAX_LENGTH = 160;
/** Nombre max de conversations renvoyées par la liste. */
const LIST_LIMIT = 200;
/** Conversations supprimées par lot lors de la purge (messages en cascade). */
const PURGE_BATCH_SIZE = 500;
/** Garde-fou contre une boucle infinie lors de la purge. */
const PURGE_MAX_BATCHES = 1000;

/** Espaces et retours à la ligne ramenés à un seul espace. */
function collapseWhitespace(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Tronque un texte à `max` caractères (points de suspension compris), de
 * préférence sur une fin de mot.
 */
export function truncateText(text, max) {
  const value = collapseWhitespace(text);
  if (value.length <= max) return value;

  const cut = value.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace >= max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base.replace(/[\s.,;:!?-]+$/, "")}…`;
}

/** Titre d'une conversation : sa première question, tronquée. */
export function buildTitle(question) {
  return truncateText(question, TITLE_MAX_LENGTH) || "Conversation";
}

/**
 * Retire la mise en forme Markdown d'une réponse (gras, liens, listes,
 * code…) pour l'aperçu affiché dans la liste de l'historique.
 */
export function stripMarkdown(text) {
  return collapseWhitespace(
    String(text ?? "")
      // Délimiteurs de blocs de code (le code lui-même est gardé)
      .replace(/^\s*(```|~~~)[^\n]*$/gm, "")
      // Images et liens : on garde le texte
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      // Code en ligne
      .replace(/`([^`]*)`/g, "$1")
      // Lignes de séparation et de tableau
      .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, "")
      .replace(/^\s*([-*_]\s*){3,}$/gm, "")
      // Titres, citations, puces et numéros de liste en début de ligne
      .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
      // Gras puis italique (sans toucher aux mots_avec_soulignés)
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/gm, "$1$2")
      // Barres de tableau
      .replace(/\|/g, " "),
  );
}

/** Aperçu d'une réponse : début du texte, sans Markdown. */
export function buildPreview(reply) {
  return truncateText(stripMarkdown(reply), PREVIEW_MAX_LENGTH) || null;
}

/** Actions du garde-fou acceptées par AIGUARD.ACTION. */
const GUARD_ACTIONS = new Set(["retry", "replace", "call", "fallback"]);

/**
 * Réponses écartées par le garde-fou (cf. runAssistant), au format JSON lu
 * par OPENJSON ; null s'il n'y en a pas.
 */
export function serializeRejected(rejected) {
  const rows = (Array.isArray(rejected) ? rejected : [])
    .filter((r) => GUARD_ACTIONS.has(r?.action) && String(r.content ?? "").trim())
    .map((r) => ({
      action: r.action,
      content: String(r.content),
      detail: r.detail == null ? null : String(r.detail),
      // Heure UTC sans « Z », comme SYSUTCDATETIME() (datetime2).
      at: (r.at instanceof Date ? r.at : new Date()).toISOString().replace(/Z$/, ""),
    }));
  return rows.length ? JSON.stringify(rows) : null;
}

/** Identifiant SQL (uniqueidentifier, renvoyé en majuscules) → UUID minuscule. */
function toConversationId(value) {
  return String(value ?? "").toLowerCase();
}

/**
 * Crée le service d'historique d'une application.
 *
 * @param {object} options
 * @param {string} [options.dbConnectionName] Connexion qui porte AICONV / AIMSG
 *   (défaut : "aiassistant", base commune).
 * @param {string} options.appcode Application (ex. "FSA"), stockée dans AICONV.APPCOD.
 * @param {() => number} [options.getRetentionDays] Durée de conservation en jours.
 */
export const AI_HISTORY_DB = "aiassistant";

export function createAiHistory({
  dbConnectionName = AI_HISTORY_DB,
  appcode,
  getRetentionDays = getAiHistoryRetentionDays,
}) {
  if (!dbConnectionName || !appcode) {
    throw new Error("createAiHistory : dbConnectionName et appcode sont obligatoires.");
  }

  const query = (text, inputs) =>
    runQuery({ dbConnectionName, query: text, inputs });

  const ownerInputs = (USRID) => ({
    USRID: { type: sql.Int, value: USRID },
    APPCOD: { type: sql.VarChar(20), value: appcode },
    DAYS: { type: sql.Int, value: getRetentionDays() },
  });

  /** Conversation encore conservée (cf. en-tête). */
  const NOT_EXPIRED = "c.UPDDAT >= DATEADD(DAY, -@DAYS, SYSUTCDATETIME())";

  /**
   * Enregistre un échange (question + réponse) sous `conversationId`, en
   * créant la conversation si elle n'existe pas, dans une transaction.
   *
   * Si l'identifiant appartient déjà à un autre utilisateur ou à une autre
   * application, rien n'est écrit : renvoie false.
   *
   * @param {object} exchange
   * @param {string} exchange.conversationId UUID (validé par l'appelant).
   * @param {number} exchange.USRID Propriétaire (issu du JWT).
   * @param {string} exchange.question Message de l'utilisateur.
   * @param {string} exchange.reply Réponse de l'assistant.
   * @param {Date} [exchange.askedAt] Date de la question (défaut : maintenant).
   * @param {{ action: string, content: string, detail?: string|null, at?: Date }[]} [exchange.rejected]
   *   Réponses du modèle écartées par le garde-fou (table AIGUARD), rattachées
   *   à la réponse enregistrée. Écrites après l'échange : un échec est
   *   journalisé sans annuler l'échange.
   * @returns {Promise<boolean>} true si l'échange a été enregistré.
   */
  async function saveExchange({ conversationId, USRID, question, reply, askedAt, rejected }) {
    const result = await query(
      `
      SET XACT_ABORT ON;
      BEGIN TRANSACTION;

      DECLARE @OWNER int, @OWNER_APPCOD varchar(20);
      SELECT @OWNER = USRID, @OWNER_APPCOD = APPCOD
      FROM dbo.AICONV WITH (UPDLOCK, HOLDLOCK)
      WHERE CONVID = @CONVID;

      IF @OWNER IS NOT NULL AND (@OWNER <> @USRID OR @OWNER_APPCOD <> @APPCOD)
      BEGIN
          ROLLBACK TRANSACTION;
          SELECT CAST(0 AS bit) AS SAVED;
      END
      ELSE
      BEGIN
          IF @OWNER IS NULL
              INSERT INTO dbo.AICONV (CONVID, APPCOD, USRID, TITLE, PREVIEW, CREDAT, UPDDAT)
              VALUES (@CONVID, @APPCOD, @USRID, @TITLE, @PREVIEW, @ASKDAT, SYSUTCDATETIME());
          ELSE
              UPDATE dbo.AICONV
              SET PREVIEW = @PREVIEW, UPDDAT = SYSUTCDATETIME()
              WHERE CONVID = @CONVID AND USRID = @USRID AND APPCOD = @APPCOD;

          INSERT INTO dbo.AIMSG (CONVID, ROLE, CONTENT, CREDAT)
          VALUES (@CONVID, 'user', @QUESTION, @ASKDAT);
          INSERT INTO dbo.AIMSG (CONVID, ROLE, CONTENT, CREDAT)
          VALUES (@CONVID, 'assistant', @REPLY, SYSUTCDATETIME());
          DECLARE @REPLY_MSGID bigint = SCOPE_IDENTITY();

          COMMIT TRANSACTION;
          SELECT CAST(1 AS bit) AS SAVED, @REPLY_MSGID AS REPLY_MSGID;
      END`,
      {
        CONVID: { type: sql.UniqueIdentifier, value: conversationId },
        USRID: { type: sql.Int, value: USRID },
        APPCOD: { type: sql.VarChar(20), value: appcode },
        TITLE: { type: sql.NVarChar(120), value: buildTitle(question) },
        PREVIEW: { type: sql.NVarChar(200), value: buildPreview(reply) },
        QUESTION: { type: sql.NVarChar(sql.MAX), value: question },
        REPLY: { type: sql.NVarChar(sql.MAX), value: reply },
        ASKDAT: { type: sql.DateTime2(3), value: askedAt ?? new Date() },
      },
    );

    const saved = Boolean(result?.recordset?.[0]?.SAVED);
    if (!saved) {
      logger.warn(
        `[AI][${appcode}] Conversation ${conversationId} appartenant à un autre utilisateur : échange non enregistré (USRID ${USRID}).`,
      );
      return saved;
    }

    const guard = serializeRejected(rejected);
    const replyMsgId = result?.recordset?.[0]?.REPLY_MSGID;
    if (guard && replyMsgId != null) {
      try {
        await saveRejected(replyMsgId, guard);
      } catch (err) {
        logger.error(
          `[AI][${appcode}] Réponses écartées par le garde-fou non enregistrées (${conversationId}) : ${err?.message ?? err}`,
        );
      }
    }
    return saved;
  }

  /** Enregistre dans AIGUARD les réponses écartées d'un message (JSON, cf. serializeRejected). */
  async function saveRejected(MSGID, guardJson) {
    await query(
      `
      INSERT INTO dbo.AIGUARD (MSGID, ACTION, CONTENT, DETAIL, CREDAT)
      SELECT @MSGID, j.ACTION, j.CONTENT, j.DETAIL, j.CREDAT
      FROM OPENJSON(@GUARD) WITH (
          ACTION  varchar(10)   '$.action',
          CONTENT nvarchar(max) '$.content',
          DETAIL  nvarchar(max) '$.detail',
          CREDAT  datetime2(3)  '$.at'
      ) j`,
      {
        MSGID: { type: sql.BigInt, value: MSGID },
        GUARD: { type: sql.NVarChar(sql.MAX), value: guardJson },
      },
    );
  }

  /**
   * Conversations non expirées de l'utilisateur, de la plus récente à la
   * plus ancienne.
   * @returns {Promise<{ id: string, title: string, updatedAt: Date, preview?: string }[]>}
   */
  async function listConversations(USRID) {
    const result = await query(
      `
      SELECT TOP (${LIST_LIMIT}) c.CONVID, c.TITLE, c.PREVIEW, c.UPDDAT
      FROM dbo.AICONV c
      WHERE c.USRID = @USRID AND c.APPCOD = @APPCOD AND ${NOT_EXPIRED}
      ORDER BY c.UPDDAT DESC`,
      ownerInputs(USRID),
    );

    return (result?.recordset ?? []).map((row) => ({
      id: toConversationId(row.CONVID),
      title: row.TITLE,
      updatedAt: row.UPDDAT,
      ...(row.PREVIEW ? { preview: row.PREVIEW } : {}),
    }));
  }

  /**
   * Messages d'une conversation de l'utilisateur, dans l'ordre.
   * Lève AI_CONVERSATION_NOT_FOUND si elle n'existe pas, a expiré ou
   * appartient à un autre utilisateur.
   * @returns {Promise<{ id: string, role: "user" | "assistant", content: string, createdAt: Date }[]>}
   */
  async function getConversation(USRID, conversationId) {
    const result = await query(
      `
      SELECT m.MSGID, m.ROLE, m.CONTENT, m.CREDAT
      FROM dbo.AIMSG m
      INNER JOIN dbo.AICONV c ON c.CONVID = m.CONVID
      WHERE c.CONVID = @CONVID
        AND c.USRID = @USRID AND c.APPCOD = @APPCOD AND ${NOT_EXPIRED}
      ORDER BY m.MSGID`,
      {
        ...ownerInputs(USRID),
        CONVID: { type: sql.UniqueIdentifier, value: conversationId },
      },
    );

    const rows = result?.recordset ?? [];
    if (!rows.length) throw new Error("AI_CONVERSATION_NOT_FOUND");

    return rows.map((row) => ({
      id: String(row.MSGID),
      role: row.ROLE,
      content: row.CONTENT,
      createdAt: row.CREDAT,
    }));
  }

  /**
   * Supprime une conversation de l'utilisateur (messages en cascade).
   * Lève AI_CONVERSATION_NOT_FOUND si elle n'existe pas ou appartient à un
   * autre utilisateur.
   */
  async function deleteConversation(USRID, conversationId) {
    const result = await query(
      `
      DELETE FROM dbo.AICONV
      WHERE CONVID = @CONVID AND USRID = @USRID AND APPCOD = @APPCOD`,
      {
        USRID: { type: sql.Int, value: USRID },
        APPCOD: { type: sql.VarChar(20), value: appcode },
        CONVID: { type: sql.UniqueIdentifier, value: conversationId },
      },
    );

    if (!result?.rowsAffected?.[0]) throw new Error("AI_CONVERSATION_NOT_FOUND");
    return true;
  }

  /**
   * Supprime les conversations inactives depuis plus de `retentionDays`
   * jours, par lots (messages supprimés en cascade).
   * @returns {Promise<number>} Nombre de conversations supprimées.
   */
  async function purgeExpired({
    retentionDays = getRetentionDays(),
    batchSize = PURGE_BATCH_SIZE,
  } = {}) {
    let total = 0;
    for (let i = 0; i < PURGE_MAX_BATCHES; i++) {
      const result = await query(
        `
        DELETE TOP (@BATCH) FROM dbo.AICONV
        WHERE APPCOD = @APPCOD
          AND UPDDAT < DATEADD(DAY, -@DAYS, SYSUTCDATETIME())`,
        {
          APPCOD: { type: sql.VarChar(20), value: appcode },
          DAYS: { type: sql.Int, value: retentionDays },
          BATCH: { type: sql.Int, value: batchSize },
        },
      );
      const deleted = result?.rowsAffected?.[0] ?? 0;
      total += deleted;
      if (deleted < batchSize) break;
    }

    if (total > 0) {
      logger.info(
        `[AI][${appcode}] Purge de l'historique : ${total} conversation(s) supprimée(s) (> ${retentionDays} j).`,
      );
    }
    return total;
  }

  return {
    appcode,
    saveExchange,
    listConversations,
    getConversation,
    deleteConversation,
    purgeExpired,
  };
}
