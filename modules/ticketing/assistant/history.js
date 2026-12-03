import { createAiHistory } from "../../../core/services/ai.history.service.js";
import { getAiHistoryOwner } from "../../../core/services/ai.historyOwner.js";

/* ═══════════════════════════════════════════════════════════════
   Historique des conversations de l'assistant Ticketing

   Tables AICONV / AIMSG de la base commune AIASSISTANT (core/sql/
   AIASSISTANT.tables.sql), via le service générique
   core/services/ai.history.service.js, sous APPCOD = 'TCK' (code de
   l'application ticketing, cf. VITE_APP_CODE du front).

   Propriétaire d'une conversation : l'utilisateur du JWT, historique
   désactivé pendant la simulation d'un autre utilisateur (règle commune,
   cf. core/services/ai.historyOwner.js).
═══════════════════════════════════════════════════════════════ */

export const ticketingHistory = createAiHistory({ appcode: "TCK" });

export const getHistoryOwner = getAiHistoryOwner;
