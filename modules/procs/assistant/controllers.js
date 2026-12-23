import { logger } from "../../../config/logger.config.js";
import { runAssistant } from "../../../core/services/ai.agent.js";
import * as aiAccess from "../../../core/services/ai.access.js";
import { getAiHistoryOwner } from "../../../core/services/ai.historyOwner.js";
import * as requestUtils from "../../../core/utils/request.utils.js";
import { APP_CODE } from "../utils.js";
import * as v from "../validators.js";
import { procsHistory } from "./history.js";
import { procsAssistant, buildProcsUser } from "./index.js";

/* ─────────────────────────────────────────────
   Assistant IA Unisson (/procs/assistant/…), même fonctionnement que FSA.

   Réservé aux utilisateurs ayant un droit sur l'application Unisson (UNS)
   dans users-manager (core/services/ai.access.js) et aux jetons émis pour
   PROCS. L'assistant lit les procédures avec les droits de l'utilisateur
   du JWT. Pendant une simulation d'un autre utilisateur, l'historique est
   désactivé (core/services/ai.historyOwner.js).
───────────────────────────────────────────── */

async function parse(req, schema) {
  return schema.parse((await requestUtils.getRequestParams(req)).params);
}

/** GET /procs/assistant/access — l'application affiche-t-elle l'assistant ? */
export async function getAssistantAccess(req) {
  return aiAccess.getAssistantAccessForApp(req, APP_CODE);
}

/**
 * POST /procs/assistant/chat — `onEvent` : streaming de la réponse
 * (cf. runAssistant), quand le client l'a demandé.
 */
export async function postAssistantChat(req, signal, onEvent) {
  await aiAccess.assertAssistantAccess(req, APP_CODE);

  const { conversationId, message, history, instructions, pageContext } =
    await parse(req, v.assistantChatSchema);
  const askedAt = new Date();

  const { content, actions } = await runAssistant({
    module: procsAssistant,
    user: buildProcsUser(req),
    messages: [...history, { role: "user", content: message }],
    pageContext,
    instructions,
    signal,
    onEvent,
  });

  // Un échec d'enregistrement ne fait pas perdre la réponse.
  const USRID = getAiHistoryOwner(req.payload);
  if (USRID && !signal?.aborted) {
    try {
      await procsHistory.saveExchange({
        conversationId,
        USRID,
        question: message,
        reply: content,
        askedAt,
      });
    } catch (err) {
      logger.error(
        `[AI][procs] Échange non enregistré dans l'historique (${conversationId}) : ${err?.message ?? err}`,
      );
    }
  }

  // ACTIONS : { type: "OPEN_PROCEDURE", PRCID }, exécutée par
  // ProceduresAssistant.tsx.
  return { REPLY: content, ACTIONS: actions };
}

/* ── Historique ───────────────────────────── */

export async function getAssistantConversations(req) {
  await aiAccess.assertAssistantAccess(req, APP_CODE);
  const USRID = getAiHistoryOwner(req.payload);
  return USRID ? procsHistory.listConversations(USRID) : [];
}

/** Propriétaire et identifiant d'une conversation demandée. */
async function conversationTarget(req) {
  await aiAccess.assertAssistantAccess(req, APP_CODE);
  const { id } = await parse(req, v.assistantConversationParamsSchema);
  const USRID = getAiHistoryOwner(req.payload);
  if (!USRID) throw new Error("AI_CONVERSATION_NOT_FOUND");
  return [USRID, id];
}

export async function getAssistantConversation(req) {
  return procsHistory.getConversation(...(await conversationTarget(req)));
}

export async function deleteAssistantConversation(req) {
  return procsHistory.deleteConversation(...(await conversationTarget(req)));
}

/** Purge quotidienne des conversations expirées (planifiée par routes.js). */
export async function purgeAssistantHistory() {
  return procsHistory.purgeExpired();
}
