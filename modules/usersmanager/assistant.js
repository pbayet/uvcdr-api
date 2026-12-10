import sql from "mssql";

import { runQuery } from "../../core/utils/db.utils.js";
import { AI_HISTORY_DB } from "../../core/services/ai.history.service.js";

/* ═══════════════════════════════════════════════════════════════
   Conversations Unisson d'un utilisateur, vues par un gestionnaire

   Lecture seule des tables AICONV / AIMSG de la base commune AIASSISTANT
   (core/sql/AIASSISTANT.tables.sql), TOUTES applications confondues
   (AICONV.APPCOD : FSA, TCK…), pour l'onglet « Unisson » de la fiche
   utilisateur de users-manager.

   Contrairement à core/services/ai.history.service.js (accès réservé au
   propriétaire, USRID du JWT), l'USRID vient ici de la requête : les
   contrôleurs n'appellent ces fonctions qu'après assertManager (DEV,
   SUPERADMIN, ADMIN). Aucun filtre de conservation : on affiche ce qui
   n'a pas encore été purgé.
═══════════════════════════════════════════════════════════════ */

/** Nombre max de conversations renvoyées. */
const LIST_LIMIT = 500;

const query = (text, inputs) =>
  runQuery({ dbConnectionName: AI_HISTORY_DB, query: text, inputs });

/** Échappe %, _ et [ pour une recherche LIKE littérale. */
export function escapeLike(value) {
  return String(value ?? "").replace(/[[%_]/g, (c) => `[${c}]`);
}

/**
 * Conversations de l'utilisateur, de la plus récente à la plus ancienne.
 * `search` filtre sur le titre ou le contenu d'un des messages ; `appcode`
 * sur l'application.
 *
 * @returns {Promise<{ id: string, appcode: string, title: string, preview: string | null, createdAt: Date, updatedAt: Date, messageCount: number }[]>}
 */
export async function listUserConversations(USRID, { search, appcode } = {}) {
  const term = String(search ?? "").trim();
  const conditions = ["c.USRID = @USRID"];
  const inputs = { USRID: { type: sql.Int, value: USRID } };

  if (appcode) {
    conditions.push("c.APPCOD = @APPCOD");
    inputs.APPCOD = { type: sql.VarChar(20), value: appcode };
  }
  if (term) {
    conditions.push(`(
        c.TITLE LIKE @SEARCH
        OR EXISTS (SELECT 1 FROM dbo.AIMSG s WHERE s.CONVID = c.CONVID AND s.CONTENT LIKE @SEARCH)
      )`);
    inputs.SEARCH = {
      type: sql.NVarChar(sql.MAX),
      value: `%${escapeLike(term)}%`,
    };
  }

  const result = await query(
    `
    SELECT TOP (${LIST_LIMIT})
      c.CONVID, c.APPCOD, c.TITLE, c.PREVIEW, c.CREDAT, c.UPDDAT,
      (SELECT COUNT(*) FROM dbo.AIMSG m WHERE m.CONVID = c.CONVID) AS MSGCNT,
      (SELECT COUNT(*) FROM dbo.AIMSG q WHERE q.CONVID = c.CONVID AND q.ROLE = 'user') AS QSTCNT
    FROM dbo.AICONV c
    WHERE ${conditions.join(" AND ")}
    ORDER BY c.UPDDAT DESC`,
    inputs,
  );

  return (result?.recordset ?? []).map((row) => ({
    id: String(row.CONVID ?? "").toLowerCase(),
    appcode: row.APPCOD,
    title: row.TITLE,
    preview: row.PREVIEW ?? null,
    createdAt: row.CREDAT,
    updatedAt: row.UPDDAT,
    messageCount: Number(row.MSGCNT ?? 0),
    questionCount: Number(row.QSTCNT ?? 0),
  }));
}

/**
 * Messages d'une conversation de l'utilisateur, dans l'ordre, avec pour
 * chaque réponse les interventions du garde-fou (AIGUARD : réponses du
 * modèle écartées, relances, appels d'outil, repli).
 * Lève AI_CONVERSATION_NOT_FOUND si elle n'existe pas ou appartient à un
 * autre utilisateur.
 */
export async function getUserConversation(USRID, conversationId) {
  const inputs = {
    USRID: { type: sql.Int, value: USRID },
    CONVID: { type: sql.UniqueIdentifier, value: conversationId },
  };
  const result = await query(
    `
    SELECT m.MSGID, m.ROLE, m.CONTENT, m.CREDAT
    FROM dbo.AIMSG m
    INNER JOIN dbo.AICONV c ON c.CONVID = m.CONVID
    WHERE c.CONVID = @CONVID AND c.USRID = @USRID
    ORDER BY m.MSGID`,
    inputs,
  );

  const rows = result?.recordset ?? [];
  if (!rows.length) throw new Error("AI_CONVERSATION_NOT_FOUND");

  // Garde-fou : facultatif (table absente ou illisible → conversation seule).
  const guardsByMessage = new Map();
  try {
    const guards = await query(
      `
      SELECT g.GRDID, g.MSGID, g.ACTION, g.CONTENT, g.DETAIL, g.CREDAT
      FROM dbo.AIGUARD g
      INNER JOIN dbo.AIMSG m ON m.MSGID = g.MSGID
      INNER JOIN dbo.AICONV c ON c.CONVID = m.CONVID
      WHERE c.CONVID = @CONVID AND c.USRID = @USRID
      ORDER BY g.MSGID, g.GRDID`,
      inputs,
    );
    for (const g of guards?.recordset ?? []) {
      const key = String(g.MSGID);
      if (!guardsByMessage.has(key)) guardsByMessage.set(key, []);
      guardsByMessage.get(key).push({
        id: String(g.GRDID),
        action: g.ACTION,
        content: g.CONTENT ?? null,
        detail: g.DETAIL ?? null,
        createdAt: g.CREDAT,
      });
    }
  } catch {
    guardsByMessage.clear();
  }

  return rows.map((row) => ({
    id: String(row.MSGID),
    role: row.ROLE,
    content: row.CONTENT,
    createdAt: row.CREDAT,
    guards: guardsByMessage.get(String(row.MSGID)) ?? [],
  }));
}

/* ═══════════════════════════════════════════════════════════════
   Statistiques d'usage d'Unisson (onglet « Unisson » de la page
   Statistiques de users-manager), toutes applications confondues.

   Portée : tout ce qui est encore en base, soit les conversations actives
   sur la durée de conservation (AI_HISTORY_RETENTION_DAYS). Dates stockées
   en UTC (SYSUTCDATETIME) : jours et heures calculés en heure de Paris.
═══════════════════════════════════════════════════════════════ */

/** Nombre de dernières conversations renvoyées. */
const STATS_RECENT_LIMIT = 10;
/**
 * Délai de réponse au-delà duquel le couple question / réponse est ignoré
 * (date de question incohérente, échange interrompu…).
 */
const STATS_MAX_RESPONSE_SECONDS = 600;

/** Colonne datetime2 UTC → heure murale de Paris. */
const PARIS = (col) =>
  `CAST(${col} AT TIME ZONE 'UTC' AT TIME ZONE 'Romance Standard Time' AS datetime2(0))`;

/**
 * M  : messages avec le suivant de la même conversation (LEAD) ;
 * R  : délais question → réponse ;
 * CS : résumé par conversation (questions, cumul des délais de réponse).
 */
const CONV_SUMMARY_CTE = `
  WITH M AS (
    SELECT m.CONVID, m.ROLE, m.CREDAT,
      LEAD(m.ROLE)   OVER (PARTITION BY m.CONVID ORDER BY m.MSGID) AS NEXT_ROLE,
      LEAD(m.CREDAT) OVER (PARTITION BY m.CONVID ORDER BY m.MSGID) AS NEXT_DAT
    FROM dbo.AIMSG m
  ),
  R AS (
    SELECT CONVID, CAST(DATEDIFF(millisecond, CREDAT, NEXT_DAT) AS float) AS MS
    FROM M
    WHERE ROLE = 'user' AND NEXT_ROLE = 'assistant'
      AND NEXT_DAT >= CREDAT
      AND NEXT_DAT < DATEADD(second, ${STATS_MAX_RESPONSE_SECONDS}, CREDAT)
  ),
  CS AS (
    SELECT c.CONVID, c.APPCOD, c.USRID, c.TITLE, c.CREDAT, c.UPDDAT,
      (SELECT COUNT(*) FROM dbo.AIMSG q WHERE q.CONVID = c.CONVID AND q.ROLE = 'user') AS QUESTIONS,
      (SELECT SUM(r.MS) FROM R r WHERE r.CONVID = c.CONVID) AS RT_SUM,
      (SELECT COUNT(*) FROM R r WHERE r.CONVID = c.CONVID) AS RT_COUNT
    FROM dbo.AICONV c
  )`;

const toNumberOrNull = (v) =>
  v === null || v === undefined ? null : Number(v);

/**
 * Indicateurs agrégés d'usage de l'assistant (aucun contenu de message, à
 * part le titre des dernières conversations).
 */
export async function getAssistantStats() {
  const rows = (text) => query(text).then((r) => r?.recordset ?? []);

  const [totals, response, byApp, daily, byWeekdayHour, lengths, users, recent] =
    await Promise.all([
      rows(`
        SELECT
          (SELECT COUNT(*) FROM dbo.AICONV) AS CONVERSATIONS,
          (SELECT COUNT(DISTINCT USRID) FROM dbo.AICONV) AS USERS,
          (SELECT COUNT(DISTINCT USRID) FROM dbo.AICONV
             WHERE UPDDAT >= DATEADD(day, -7, SYSUTCDATETIME())) AS USERS_7D,
          (SELECT COUNT(*) FROM dbo.AIMSG WHERE ROLE = 'user') AS QUESTIONS,
          (SELECT COUNT(*) FROM dbo.AIMSG WHERE ROLE = 'assistant') AS ANSWERS,
          (SELECT AVG(CAST(LEN(CONTENT) AS float)) FROM dbo.AIMSG WHERE ROLE = 'user') AS AVG_QUESTION_LENGTH,
          (SELECT AVG(CAST(LEN(CONTENT) AS float)) FROM dbo.AIMSG WHERE ROLE = 'assistant') AS AVG_ANSWER_LENGTH,
          (SELECT MIN(CREDAT) FROM dbo.AIMSG) AS FIRST_MESSAGE`),

      rows(`${CONV_SUMMARY_CTE}
        SELECT TOP (1)
          AVG(MS) OVER () AS AVG_RESPONSE_MS,
          PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY MS) OVER () AS MEDIAN_RESPONSE_MS
        FROM R`),

      rows(`${CONV_SUMMARY_CTE}
        SELECT APPCOD,
          COUNT(*) AS CONVERSATIONS,
          COUNT(DISTINCT USRID) AS USERS,
          SUM(QUESTIONS) AS QUESTIONS,
          SUM(RT_SUM) / NULLIF(SUM(RT_COUNT), 0) AS AVG_RESPONSE_MS
        FROM CS
        GROUP BY APPCOD
        ORDER BY SUM(QUESTIONS) DESC`),

      rows(`
        SELECT CAST(${PARIS("m.CREDAT")} AS date) AS DAY,
          COUNT(*) AS QUESTIONS,
          COUNT(DISTINCT c.USRID) AS USERS,
          COUNT(DISTINCT c.CONVID) AS CONVERSATIONS
        FROM dbo.AIMSG m
        INNER JOIN dbo.AICONV c ON c.CONVID = m.CONVID
        WHERE m.ROLE = 'user'
        GROUP BY CAST(${PARIS("m.CREDAT")} AS date)
        ORDER BY DAY`),

      // WEEKDAY : 0 = lundi … 6 = dimanche, quel que soit @@DATEFIRST.
      rows(`
        SELECT (DATEPART(weekday, D) + @@DATEFIRST + 5) % 7 AS WEEKDAY,
          DATEPART(hour, D) AS HOUR,
          COUNT(*) AS QUESTIONS
        FROM (SELECT ${PARIS("CREDAT")} AS D FROM dbo.AIMSG WHERE ROLE = 'user') t
        GROUP BY (DATEPART(weekday, D) + @@DATEFIRST + 5) % 7, DATEPART(hour, D)`),

      rows(`${CONV_SUMMARY_CTE}
        SELECT QUESTIONS, COUNT(*) AS COUNT
        FROM CS
        GROUP BY QUESTIONS
        ORDER BY QUESTIONS`),

      rows(`${CONV_SUMMARY_CTE}
        SELECT USRID,
          COUNT(*) AS CONVERSATIONS,
          SUM(QUESTIONS) AS QUESTIONS,
          MAX(UPDDAT) AS LAST_ACTIVITY,
          (SELECT STRING_AGG(a.APPCOD, ',') FROM (
             SELECT DISTINCT x.APPCOD FROM dbo.AICONV x WHERE x.USRID = CS.USRID
           ) a) AS APPS
        FROM CS
        GROUP BY USRID
        ORDER BY SUM(QUESTIONS) DESC`),

      rows(`${CONV_SUMMARY_CTE}
        SELECT TOP (${STATS_RECENT_LIMIT}) CONVID, USRID, APPCOD, TITLE, QUESTIONS, UPDDAT
        FROM CS
        ORDER BY UPDDAT DESC`),
    ]);

  const t = totals[0] ?? {};
  const r = response[0] ?? {};

  return {
    totals: {
      CONVERSATIONS: Number(t.CONVERSATIONS ?? 0),
      USERS: Number(t.USERS ?? 0),
      USERS_7D: Number(t.USERS_7D ?? 0),
      QUESTIONS: Number(t.QUESTIONS ?? 0),
      ANSWERS: Number(t.ANSWERS ?? 0),
      AVG_QUESTION_LENGTH: toNumberOrNull(t.AVG_QUESTION_LENGTH),
      AVG_ANSWER_LENGTH: toNumberOrNull(t.AVG_ANSWER_LENGTH),
      AVG_RESPONSE_MS: toNumberOrNull(r.AVG_RESPONSE_MS),
      MEDIAN_RESPONSE_MS: toNumberOrNull(r.MEDIAN_RESPONSE_MS),
      FIRST_MESSAGE: t.FIRST_MESSAGE ?? null,
    },
    byApp: byApp.map((a) => ({
      APPCOD: a.APPCOD,
      CONVERSATIONS: Number(a.CONVERSATIONS ?? 0),
      USERS: Number(a.USERS ?? 0),
      QUESTIONS: Number(a.QUESTIONS ?? 0),
      AVG_RESPONSE_MS: toNumberOrNull(a.AVG_RESPONSE_MS),
    })),
    daily: daily.map((d) => ({
      DAY: d.DAY,
      QUESTIONS: Number(d.QUESTIONS ?? 0),
      USERS: Number(d.USERS ?? 0),
      CONVERSATIONS: Number(d.CONVERSATIONS ?? 0),
    })),
    byWeekdayHour: byWeekdayHour.map((h) => ({
      WEEKDAY: Number(h.WEEKDAY),
      HOUR: Number(h.HOUR),
      QUESTIONS: Number(h.QUESTIONS ?? 0),
    })),
    conversationLengths: lengths.map((l) => ({
      QUESTIONS: Number(l.QUESTIONS ?? 0),
      COUNT: Number(l.COUNT ?? 0),
    })),
    users: users.map((u) => ({
      USRID: Number(u.USRID),
      CONVERSATIONS: Number(u.CONVERSATIONS ?? 0),
      QUESTIONS: Number(u.QUESTIONS ?? 0),
      APPS: u.APPS ? String(u.APPS).split(",") : [],
      LAST_ACTIVITY: u.LAST_ACTIVITY ?? null,
    })),
    recent: recent.map((c) => ({
      id: String(c.CONVID ?? "").toLowerCase(),
      USRID: Number(c.USRID),
      APPCOD: c.APPCOD,
      TITLE: c.TITLE,
      QUESTIONS: Number(c.QUESTIONS ?? 0),
      UPDDAT: c.UPDDAT,
    })),
  };
}

/* ═══════════════════════════════════════════════════════════════
   Export des conversations (module « Enrichir Unisson » de l'onglet
   Unisson de la page Statistiques de users-manager)

   Messages (AIMSG) d'une période, avec leur conversation (AICONV), et les
   réponses écartées par le garde-fou (AIGUARD) rattachées à ces messages.
   Le front en fait un CSV joint à un prompt destiné à un LLM, qui en tire
   les connaissances à ajouter à la table AIKNOW.

   Période : messages dont CREDAT ∈ [from, to[ (UTC). Seul l'historique non
   purgé est disponible (AI_HISTORY_RETENTION_DAYS).
═══════════════════════════════════════════════════════════════ */

/** Nombre max de messages exportés (au-delà : `truncated: true`). */
export const EXPORT_MAX_MESSAGES = 20000;

/**
 * @param {{ from: Date, to: Date, appcodes?: string[] }} options
 * @returns {Promise<{ messages: object[], guards: object[], knowledge: object[], truncated: boolean }>}
 */
export async function exportAssistantConversations({ from, to, appcodes = [] }) {
  const inputs = {
    FROM: { type: sql.DateTime2(3), value: from },
    TO: { type: sql.DateTime2(3), value: to },
  };
  const conditions = ["m.CREDAT >= @FROM", "m.CREDAT < @TO"];
  if (appcodes.length) {
    const names = appcodes.map((code, i) => {
      inputs[`APP${i}`] = { type: sql.VarChar(20), value: code };
      return `@APP${i}`;
    });
    conditions.push(`c.APPCOD IN (${names.join(", ")})`);
  }
  const where = conditions.join(" AND ");

  const [messagesResult, guardsResult, knowledgeResult] = await Promise.all([
    query(
      `
      SELECT TOP (${EXPORT_MAX_MESSAGES + 1})
        m.MSGID, m.CONVID, m.ROLE, m.CONTENT, m.CREDAT,
        c.APPCOD, c.USRID, c.TITLE
      FROM dbo.AIMSG m
      INNER JOIN dbo.AICONV c ON c.CONVID = m.CONVID
      WHERE ${where}
      ORDER BY c.CREDAT, m.CONVID, m.MSGID`,
      inputs,
    ),
    query(
      `
      SELECT g.GRDID, g.MSGID, g.ACTION, g.CONTENT, g.DETAIL, g.CREDAT
      FROM dbo.AIGUARD g
      INNER JOIN dbo.AIMSG m ON m.MSGID = g.MSGID
      INNER JOIN dbo.AICONV c ON c.CONVID = m.CONVID
      WHERE ${where}
      ORDER BY g.MSGID, g.GRDID`,
      inputs,
    ),
    // Connaissances déjà en base (pour éviter les doublons), si la table
    // AIKNOW a été créée.
    query(
      `
      IF OBJECT_ID(N'dbo.AIKNOW', N'U') IS NOT NULL
        SELECT KNWID, APPCOD, CATEGORY, SUBJECT, CONTENT
        FROM dbo.AIKNOW
        WHERE ACTIVE = 1
        ORDER BY APPCOD, CATEGORY, SUBJECT
      ELSE
        SELECT TOP (0) CAST(NULL AS int) AS KNWID`,
    ),
  ]);

  const rows = messagesResult?.recordset ?? [];
  const truncated = rows.length > EXPORT_MAX_MESSAGES;
  const messages = (truncated ? rows.slice(0, EXPORT_MAX_MESSAGES) : rows).map(
    (row) => ({
      MSGID: String(row.MSGID),
      CONVID: String(row.CONVID ?? "").toLowerCase(),
      APPCOD: row.APPCOD,
      USRID: Number(row.USRID),
      TITLE: row.TITLE,
      ROLE: row.ROLE,
      CONTENT: row.CONTENT,
      CREDAT: row.CREDAT,
    }),
  );

  const exported = new Set(messages.map((m) => m.MSGID));
  const guards = (guardsResult?.recordset ?? [])
    .map((row) => ({
      GRDID: String(row.GRDID),
      MSGID: String(row.MSGID),
      ACTION: row.ACTION,
      CONTENT: row.CONTENT,
      DETAIL: row.DETAIL ?? null,
      CREDAT: row.CREDAT,
    }))
    .filter((g) => exported.has(g.MSGID));

  const knowledge = (knowledgeResult?.recordset ?? [])
    .filter((row) => row.KNWID != null)
    .map((row) => ({
      KNWID: Number(row.KNWID),
      APPCOD: row.APPCOD ?? null,
      CATEGORY: row.CATEGORY,
      SUBJECT: row.SUBJECT,
      CONTENT: row.CONTENT,
    }));

  return { messages, guards, knowledge, truncated };
}
