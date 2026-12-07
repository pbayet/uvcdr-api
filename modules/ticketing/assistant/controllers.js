import { logger } from "../../../config/logger.config.js";
import * as requestUtils from "../../../core/utils/request.utils.js";
import { runAssistant } from "../../../core/services/ai.agent.js";
import * as v from "../validators.js";
import { ticketingAssistant, buildTicketingUser } from "./index.js";
import { ticketingHistory, getHistoryOwner } from "./history.js";
import * as aiAccess from "../../../core/services/ai.access.js";

/* ─────────────────────────────────────────────
   Assistant IA Unisson — Controllers (POST /ticketing/assistant/chat,
   GET / DELETE /ticketing/assistant/conversations[/:id])

   Même fonctionnement que l'assistant FSA (modules/fsa/controllers.js) :
   boucle générique core/services/ai.agent.js + module Ticketing
   (./index.js, ./tools.js), avec les droits de l'utilisateur du JWT.
   Réservé aux utilisateurs ayant un droit sur l'application Unisson (UNS)
   dans users-manager (core/services/ai.access.js), comme côté front
   (TicketingAssistant.tsx), et aux jetons émis pour l'application
   Ticketing.

   Fichier séparé de ../controllers.js : les outils (./tools.js) importent
   createTicketAs / updateTicketAs de ../controllers.js ; garder la partie
   assistant ici évite un import circulaire.
───────────────────────────────────────────── */
const ASSISTANT_APPCODE = "TCK";

/** GET /ticketing/assistant/access — l'application affiche-t-elle l'assistant ? */
export async function getAssistantAccess(req) {
  return aiAccess.getAssistantAccessForApp(req, ASSISTANT_APPCODE);
}

/**
 * POST /ticketing/assistant/chat — `onEvent` : streaming de la réponse
 * (cf. runAssistant), quand le client l'a demandé.
 */
export async function postAssistantChat(req, signal, onEvent) {
  const access = await aiAccess.assertAssistantAccess(req, ASSISTANT_APPCODE);

  const { conversationId, message, history, instructions, pageContext } =
    v.assistantChatSchema.parse(
      (await requestUtils.getRequestParams(req)).params,
    );
  const askedAt = new Date();

  const { content, actions, rejected } = await runAssistant({
    module: ticketingAssistant,
    user: { ...buildTicketingUser(req.payload), assistantAccess: access },
    messages: [...history, { role: "user", content: message }],
    pageContext,
    instructions,
    signal,
    onEvent,
  });

  // Historique : un échec d'enregistrement est journalisé sans faire
  // perdre la réponse à l'utilisateur.
  const USRID = getHistoryOwner(req.payload);
  if (USRID && !signal?.aborted) {
    try {
      await ticketingHistory.saveExchange({
        conversationId,
        USRID,
        question: message,
        reply: content,
        askedAt,
        // Réponses écartées par le garde-fou (table AIGUARD).
        rejected,
      });
    } catch (err) {
      logger.error(
        `[AI][ticketing] Échange non enregistré dans l'historique (${conversationId}) : ${err?.message ?? err}`,
      );
    }
  }

  // ACTIONS : actions d'interface vérifiées par les outils (ex.
  // { type: "OPEN_TICKET", TCKCOD, CLOSED }), exécutées par
  // TicketingAssistant.tsx.
  return { REPLY: content, ACTIONS: actions };
}

/* ─────────────────────────────────────────────
   Historique (format attendu par l'adaptateur `history` d'AiChat).
   Pendant une simulation d'utilisateur, l'historique est désactivé.
───────────────────────────────────────────── */
async function getConversationParams(req) {
  return v.assistantConversationParamsSchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );
}

export async function getAssistantConversations(req) {
  await aiAccess.assertAssistantAccess(req, ASSISTANT_APPCODE);
  const USRID = getHistoryOwner(req.payload);
  if (!USRID) return [];
  return ticketingHistory.listConversations(USRID);
}

export async function getAssistantConversation(req) {
  await aiAccess.assertAssistantAccess(req, ASSISTANT_APPCODE);
  const { id } = await getConversationParams(req);
  const USRID = getHistoryOwner(req.payload);
  if (!USRID) throw new Error("AI_CONVERSATION_NOT_FOUND");
  return ticketingHistory.getConversation(USRID, id);
}

export async function deleteAssistantConversation(req) {
  await aiAccess.assertAssistantAccess(req, ASSISTANT_APPCODE);
  const { id } = await getConversationParams(req);
  const USRID = getHistoryOwner(req.payload);
  if (!USRID) throw new Error("AI_CONVERSATION_NOT_FOUND");
  return ticketingHistory.deleteConversation(USRID, id);
}

/** Purge quotidienne des conversations expirées (planifiée par routes.js). */
export async function purgeAssistantHistory() {
  return ticketingHistory.purgeExpired();
}
