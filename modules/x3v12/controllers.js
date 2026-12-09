import * as services from "./services.js";
import * as requestUtils from "../../core/utils/request.utils.js";

// ============================================================================
// Contrôleurs
// ============================================================================

/**
 * MRV X3 (cache 5 min). FRESH=true ignore le cache : utilisé par le bouton
 * "Actualiser depuis l'ERP" de declaration-ingredients, qui doit relire les
 * données à jour avant de les pousser sur le serveur DMZ (PATCH /declcav).
 */
export async function getIngresMrv(req) {
  const { MRVCOD, FRESH } = (await requestUtils.getRequestParams(req)).params;
  const cacheKey = `x3v12_mrv_${MRVCOD}`;

  if (FRESH === true || FRESH === "true" || FRESH === "1") {
    requestUtils.invalidateCache(cacheKey);
  }

  return requestUtils.getCachedResult(cacheKey, async () => {
    const raw = await services.getIngresMrv(MRVCOD);
    return raw?.[0];
  });
}
