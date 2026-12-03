import { createAiHistory } from "../../../core/services/ai.history.service.js";
import { getImpersonation } from "../../../core/middlewares/auth.middleware.js";

/* ═══════════════════════════════════════════════════════════════
   Historique des conversations de l'assistant FSA

   Tables AICONV / AIMSG de la base commune AIASSISTANT (core/sql/
   AIASSISTANT.tables.sql), via le service générique
   core/services/ai.history.service.js, sous APPCOD = 'FSA'.

   Propriétaire d'une conversation : l'utilisateur du JWT (data.id). Pendant
   une simulation d'un AUTRE utilisateur (« Se connecter en tant que », GET
   /auth/dev), l'historique est désactivé : rien n'est enregistré et la liste
   est vide, pour qu'un développeur ne lise pas les conversations de
   l'utilisateur simulé et n'en crée pas sous son nom. Un développeur qui se
   simule lui-même (même e-mail, même identifiant) garde son historique.
═══════════════════════════════════════════════════════════════ */

export const fsaHistory = createAiHistory({ appcode: "FSA" });

/** Simulation de son propre compte : même e-mail et même identifiant. */
function isSelfImpersonation(payload, impersonation) {
  const email = String(payload?.data?.email ?? "").trim().toLowerCase();
  const devEmail = String(impersonation?.devEmail ?? "").trim().toLowerCase();
  return (
    Boolean(email) &&
    email === devEmail &&
    impersonation?.simulatedUserId === payload?.data?.id
  );
}

/**
 * USRID propriétaire de l'historique pour ce JWT, ou null si l'historique
 * est désactivé (simulation d'un autre utilisateur, identifiant absent).
 */
export function getHistoryOwner(payload) {
  if (!payload) return null;
  const impersonation = getImpersonation(payload);
  if (impersonation && !isSelfImpersonation(payload, impersonation)) return null;
  const id = payload?.data?.id;
  return Number.isInteger(id) && id > 0 ? id : null;
}
