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
      (SELECT COUNT(*) FROM dbo.AIMSG m WHERE m.CONVID = c.CONVID) AS MSGCNT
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
  }));
}

/**
 * Messages d'une conversation de l'utilisateur, dans l'ordre.
 * Lève AI_CONVERSATION_NOT_FOUND si elle n'existe pas ou appartient à un
 * autre utilisateur.
 */
export async function getUserConversation(USRID, conversationId) {
  const result = await query(
    `
    SELECT m.MSGID, m.ROLE, m.CONTENT, m.CREDAT
    FROM dbo.AIMSG m
    INNER JOIN dbo.AICONV c ON c.CONVID = m.CONVID
    WHERE c.CONVID = @CONVID AND c.USRID = @USRID
    ORDER BY m.MSGID`,
    {
      USRID: { type: sql.Int, value: USRID },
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
