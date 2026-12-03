/**
 * Durée de conservation de l'historique de l'assistant IA (tables AICONV /
 * AIMSG, cf. core/services/ai.history.service.js) : une conversation sans
 * échange depuis plus de N jours n'est plus listée ni chargeable, puis est
 * supprimée par la purge quotidienne.
 *
 * Défaut : 30 jours. Surchargeable via AI_HISTORY_RETENTION_DAYS (entier > 0).
 * À garder aligné avec la mention affichée par le front
 * (fsa : src/features/assistant/assistantHistory.ts).
 */
export const DEFAULT_AI_HISTORY_RETENTION_DAYS = 30;

export function getAiHistoryRetentionDays(env = process.env) {
  const override = Number(env.AI_HISTORY_RETENTION_DAYS);
  if (Number.isInteger(override) && override > 0) return override;
  return DEFAULT_AI_HISTORY_RETENTION_DAYS;
}
