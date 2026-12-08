import { createAiHistory } from "../../../core/services/ai.history.service.js";
import { getAiHistoryOwner } from "../../../core/services/ai.historyOwner.js";
import { MANAGER_APPCOD } from "../utils.js";

/* ═══════════════════════════════════════════════════════════════
   Historique des conversations de l'assistant users-manager

   Tables AICONV / AIMSG de la base commune AIASSISTANT, via le service
   générique core/services/ai.history.service.js, sous APPCOD = 'USRMAN'
   (code de users-manager, cf. VITE_APP_CODE du front).

   Propriétaire d'une conversation : l'utilisateur du JWT, historique
   désactivé pendant la simulation d'un autre utilisateur (règle commune,
   cf. core/services/ai.historyOwner.js).
═══════════════════════════════════════════════════════════════ */

export const usersManagerHistory = createAiHistory({ appcode: MANAGER_APPCOD });

export const getHistoryOwner = getAiHistoryOwner;
