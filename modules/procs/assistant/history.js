import { createAiHistory } from "../../../core/services/ai.history.service.js";
import { APP_CODE } from "../utils.js";

/* ═══════════════════════════════════════════════════════════════
   Historique des conversations de l'assistant Procédures

   Tables AICONV / AIMSG de la base commune AIASSISTANT, via le service
   générique core/services/ai.history.service.js, sous APPCOD = 'PROCS'.
   Propriétaire d'une conversation : cf. core/services/ai.historyOwner.js.
═══════════════════════════════════════════════════════════════ */

export const procsHistory = createAiHistory({ appcode: APP_CODE });
