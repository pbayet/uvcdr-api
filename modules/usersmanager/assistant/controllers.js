import { logger } from "../../../config/logger.config.js";
import * as requestUtils from "../../../core/utils/request.utils.js";
import { runAssistant } from "../../../core/services/ai.agent.js";
import * as aiAccess from "../../../core/services/ai.access.js";
import * as v from "../validators.js";
import { MANAGER_APPCOD } from "../utils.js";
import { usersManagerAssistant, buildUsersManagerUser } from "./index.js";
import { usersManagerHistory, getHistoryOwner } from "./history.js";

/* ─────────────────────────────────────────────
   Assistant IA Unisson — Controllers (POST /usersmanager/assistant/chat,
   GET /usersmanager/assistant/access,
   GET / DELETE /usersmanager/assistant/conversations[/:id])

   Même fonctionnement que l'assistant Ticketing
   (modules/ticketing/assistant/controllers.js) : boucle générique
   core/services/ai.agent.js + module users-manager (./index.js,
   ./tools.js), avec les droits de l'utilisateur du JWT, mais en LECTURE
   SEULE (aucun outil d'écriture). Réservé aux utilisateurs ayant un droit
   sur l'application Unisson (UNS) dans users-manager
   (core/services/ai.access.js), et aux jetons émis pour users-manager
   (USRMAN).
───────────────────────────────────────────── */
const ASSISTANT_APPCODE = MANAGER_APPCOD;

/** GET /usersmanager/assistant/access — l'application affiche-t-elle l'assistant ? */
export async function getAssistantAccess(req) {
  return aiAccess.getAssistantAccessForApp(req, ASSISTANT_APPCODE);
}

/**
 * POST /usersmanager/assistant/chat — `onEvent` : streaming de la réponse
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
    module: usersManagerAssistant,
    user: { ...buildUsersManagerUser(req.payload), assistantAccess: access },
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
      await usersManagerHistory.saveExchange({
        conversationId,
        USRID,
        question: message,
        reply: content,
        askedAt,
        rejected,
      });
    } catch (err) {
      logger.error(
        `[AI][usersmanager] Échange non enregistré dans l'historique (${conversationId}) : ${err?.message ?? err}`,
      );
    }
  }

  // ACTIONS : actions d'interface vérifiées par les outils
  // ({ type: "OPEN_PAGE", PAGE, ID }), exécutées par UsersManagerAssistant.tsx.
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
  return usersManagerHistory.listConversations(USRID);
}

export async function getAssistantConversation(req) {
  await aiAccess.assertAssistantAccess(req, ASSISTANT_APPCODE);
  const { id } = await getConversationParams(req);
  const USRID = getHistoryOwner(req.payload);
  if (!USRID) throw new Error("AI_CONVERSATION_NOT_FOUND");
  return usersManagerHistory.getConversation(USRID, id);
}

export async function deleteAssistantConversation(req) {
  await aiAccess.assertAssistantAccess(req, ASSISTANT_APPCODE);
  const { id } = await getConversationParams(req);
  const USRID = getHistoryOwner(req.payload);
  if (!USRID) throw new Error("AI_CONVERSATION_NOT_FOUND");
  return usersManagerHistory.deleteConversation(USRID, id);
}

/** Purge quotidienne des conversations expirées (planifiée par routes.js). */
export async function purgeAssistantHistory() {
  return usersManagerHistory.purgeExpired();
}
