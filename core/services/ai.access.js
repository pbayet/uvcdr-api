import { getImpersonation } from "../middlewares/auth.middleware.js";
import * as usersServices from "../../modules/usersmanager/services.js";
import { formatUsers } from "../../modules/usersmanager/utils.js";
import { logger } from "../../config/logger.config.js";

/* ═══════════════════════════════════════════════════════════════
   Droit d'accès à l'assistant IA Unisson, toutes applications

   Unisson est déclaré dans USERSMANAGER comme une application de type
   SERVICE (APPLICATIONS.APPCOD = 'UNS', APPTYP = 'SERVICE', cf.
   modules/usersmanager/sql/APPLICATIONS_APPTYP_UNISSON.sql) : le niveau
   d'accès (DEV, ADMIN, USER…) se règle dans users-manager comme pour
   n'importe quelle application, directement ou par groupe.

   - Pas de permission sur UNS, ou application UNS désactivée → pas d'accès.
   - Le niveau renvoyé ({ PRMNAM, PRMLVL }) est le plus privilégié
     (PRMLVL le plus bas), comme à la connexion (checkPermissions).
   - Simulation d'utilisateur (GET /auth/dev) : c'est l'accès du vrai
     utilisateur (le développeur) qui compte, comme pour les applications
     de l'accueil ; les outils de l'assistant gardent, eux, les droits du
     compte simulé.

   Lu à chaque requête de l'assistant, avec un cache court pour ne pas
   relancer sp_GetUsers_JSON à chaque message : un changement de droit
   s'applique en moins de ACCESS_CACHE_TTL_MS.
═══════════════════════════════════════════════════════════════ */

export const UNISSON_APPCODE = "UNS";
export const ACCESS_CACHE_TTL_MS = 60_000;

/** clé (USRID ou email) → { access, expiresAt } */
const cache = new Map();

/** Vide le cache (tests, ou après une modification de droits). */
export function clearAssistantAccessCache() {
  cache.clear();
}

/**
 * Niveau d'accès Unisson dans une liste de permissions formatée
 * (formatUsers → PERMISSIONS), ou null.
 *
 * @returns {{ PRMNAM: string, PRMLVL: number } | null}
 */
export function pickAssistantAccess(permissions) {
  const best = (Array.isArray(permissions) ? permissions : [])
    .filter(
      (p) =>
        p?.APPCOD === UNISSON_APPCODE &&
        p.ACTIVE !== false &&
        Number.isFinite(Number(p.PERMISSION?.PRMLVL)) &&
        Number(p.PERMISSION.PRMLVL) > 0,
    )
    .sort((a, b) => a.PERMISSION.PRMLVL - b.PERMISSION.PRMLVL)[0];

  if (!best) return null;
  return {
    PRMNAM: String(best.PERMISSION.PRMNAM ?? "").toUpperCase(),
    PRMLVL: Number(best.PERMISSION.PRMLVL),
  };
}

async function loadAccess({ USRID, email }) {
  try {
    const rows = email
      ? await usersServices.getUserByEmail(email)
      : await usersServices.getUserById(USRID);
    const [user] = await formatUsers(rows);
    if (!user?.USRACTV) return null;
    return pickAssistantAccess(user.PERMISSIONS);
  } catch (err) {
    if (err?.message === "USER_NOT_FOUND") return null;
    throw err;
  }
}

/**
 * Accès Unisson de l'utilisateur du JWT (cf. en-tête).
 *
 * @returns {Promise<{ PRMNAM: string, PRMLVL: number } | null>}
 */
export async function getAssistantAccess(payload) {
  const impersonation = getImpersonation(payload);
  const USRID = Number(payload?.data?.id);
  const owner = impersonation?.devEmail
    ? { email: impersonation.devEmail }
    : Number.isInteger(USRID) && USRID > 0
      ? { USRID }
      : null;
  if (!owner) return null;

  const key = owner.email ? `email:${owner.email.toLowerCase()}` : `id:${owner.USRID}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.access;

  const access = await loadAccess(owner);
  cache.set(key, { access, expiresAt: Date.now() + ACCESS_CACHE_TTL_MS });
  if (!access) {
    logger.debug?.(`[AI] Pas d'accès Unisson pour ${key}.`);
  }
  return access;
}

/**
 * Vérifie l'accès à l'assistant d'une application hôte : jeton émis pour
 * cette application (authVerifyMiddleware ne contrôle pas l'application)
 * et droit Unisson. Lève ACCESS_DENIED_WO_LOGOUT sinon.
 *
 * @returns {Promise<{ PRMNAM: string, PRMLVL: number }>} niveau d'accès.
 */
export async function assertAssistantAccess(req, appcode) {
  if (req?.payload?.application !== appcode) {
    throw new Error("ACCESS_DENIED_WO_LOGOUT");
  }
  const access = await getAssistantAccess(req.payload);
  if (!access) throw new Error("ACCESS_DENIED_WO_LOGOUT");
  return access;
}

/**
 * GET /<app>/assistant/access : accès Unisson de l'utilisateur, pour que
 * l'application hôte affiche (ou non) l'assistant. Ne lève pas d'erreur
 * en l'absence d'accès : { ACCESS: null }.
 */
export async function getAssistantAccessForApp(req, appcode) {
  if (req?.payload?.application !== appcode) return { ACCESS: null };
  return { ACCESS: await getAssistantAccess(req.payload) };
}
