import jwt from "jsonwebtoken";
import crypto from "node:crypto";

/**
 * Lien de changement du mot de passe d'un utilisateur externe
 * (/login/password/:token, bouton du mail et redirection après connexion avec
 * le mot de passe temporaire).
 *
 * Le jeton est un JWT signé (HS256) qui porte :
 *   - sub : USRID de l'utilisateur concerné ;
 *   - pwh : empreinte du hash du mot de passe EN COURS (USERS.PSWHSH) ;
 *   - mod : origine du lien —
 *       "mail"  : bouton du mail ; la page demande AUSSI le mot de passe
 *                 temporaire (le lien seul ne suffit pas) ;
 *       "login" : émis par la connexion après vérification du mot de passe
 *                 temporaire ; il n'est pas redemandé. Durée courte ;
 *   - exp : expiration.
 *
 * L'empreinte rend le lien à usage unique et seul valable : dès que le mot
 * de passe change (choisi par l'utilisateur, ou réinitialisé par un
 * gestionnaire), PSWHSH change et tous les liens émis avant ne correspondent
 * plus. Aucune colonne supplémentaire n'est nécessaire.
 *
 * Clé dédiée, dérivée de JWT_SECRET (ou PASSWORD_LINK_SECRET si renseigné) +
 * audience propre : un jeton de session ne peut pas servir de lien, ni
 * l'inverse.
 */

const AUDIENCE = "uvcdr-external-password";
const ALGORITHM = "HS256";

function getSigningKey() {
  const base = process.env.PASSWORD_LINK_SECRET || process.env.JWT_SECRET;
  if (!base) throw new Error("JWT_CONFIGURATION_ERROR");
  return crypto
    .createHmac("sha256", base)
    .update("external-password-link")
    .digest();
}

/** Empreinte courte (non réversible) d'un hash de mot de passe. */
export function passwordHashFingerprint(PSWHSH) {
  return crypto
    .createHash("sha256")
    .update(String(PSWHSH))
    .digest("base64url")
    .slice(0, 22);
}

export const PASSWORD_LINK_MODES = ["mail", "login"];

/**
 * @param {object} options
 * @param {number} options.USRID
 * @param {string} options.PSWHSH - hash du mot de passe en cours
 * @param {Date} options.expiresAt
 * @param {"mail"|"login"} [options.mode] - défaut "mail"
 */
export function createPasswordLinkToken({
  USRID,
  PSWHSH,
  expiresAt,
  mode = "mail",
}) {
  if (
    !USRID ||
    !PSWHSH ||
    !(expiresAt instanceof Date) ||
    !PASSWORD_LINK_MODES.includes(mode)
  ) {
    throw new Error("PASSWORD_LINK_INVALID_ARGS");
  }

  return jwt.sign(
    {
      sub: String(USRID),
      pwh: passwordHashFingerprint(PSWHSH),
      mod: mode,
      exp: Math.floor(expiresAt.getTime() / 1000),
    },
    getSigningKey(),
    { algorithm: ALGORITHM, audience: AUDIENCE },
  );
}

/**
 * Vérifie signature, audience et expiration. Retourne
 * { USRID, pwh, mode, expiresAt } — mode "mail" par défaut (le plus strict)
 * ou lève INVALID_PASSWORD_LINK. La correspondance avec le mot de passe en
 * cours (pwh) est vérifiée par l'appelant, qui relit PSWHSH en base.
 */
export function verifyPasswordLinkToken(token) {
  try {
    const decoded = jwt.verify(String(token ?? ""), getSigningKey(), {
      algorithms: [ALGORITHM],
      audience: AUDIENCE,
    });
    const USRID = Number(decoded.sub);
    if (!Number.isInteger(USRID) || USRID <= 0 || !decoded.pwh) {
      throw new Error("bad payload");
    }
    return {
      USRID,
      pwh: decoded.pwh,
      mode: decoded.mod === "login" ? "login" : "mail",
      expiresAt: new Date(decoded.exp * 1000),
    };
  } catch {
    throw new Error("INVALID_PASSWORD_LINK");
  }
}

/** Le jeton correspond-il encore au mot de passe en cours ? */
export function matchesCurrentPassword(link, PSWHSH) {
  if (!PSWHSH || !link?.pwh) return false;
  const expected = Buffer.from(passwordHashFingerprint(PSWHSH));
  const actual = Buffer.from(String(link.pwh));
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual)
  );
}
