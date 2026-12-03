import { createAiHistory } from "../../../core/services/ai.history.service.js";
import { getAiHistoryOwner } from "../../../core/services/ai.historyOwner.js";

/* ═══════════════════════════════════════════════════════════════
   Historique des conversations de l'assistant FSA

   Tables AICONV / AIMSG de la base commune AIASSISTANT (core/sql/
   AIASSISTANT.tables.sql), via le service générique
   core/services/ai.history.service.js, sous APPCOD = 'FSA'.

   Propriétaire d'une conversation : l'utilisateur du JWT, historique
   désactivé pendant la simulation d'un autre utilisateur (règle commune,
   cf. core/services/ai.historyOwner.js).
═══════════════════════════════════════════════════════════════ */

export const fsaHistory = createAiHistory({ appcode: "FSA" });

/**
 * USRID propriétaire de l'historique pour ce JWT, ou null si l'historique
 * est désactivé (simulation d'un autre utilisateur, identifiant absent).
 */
export const getHistoryOwner = getAiHistoryOwner;
