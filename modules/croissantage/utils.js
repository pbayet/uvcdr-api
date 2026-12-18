import { reverse } from "node:dns/promises";
import { timingSafeEqual, createHash } from "node:crypto";
import { ldapServiceSearch, escapeLdapFilterValue } from "../../core/services/ldap.service.js";
import { getCachedResult } from "../../core/utils/request.utils.js";
import { logger } from "../../config/logger.config.js";

/* ─────────────────────────────────────────────
   CROISSANTAGE — Utilitaires (sans accès base)
───────────────────────────────────────────── */

function toList(value) {
  return String(value || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Adresse IP du poste. L'API est derrière le reverse proxy IIS (ARR) : la
 * socket vient de 127.0.0.1 et l'IP réelle est dans X-Forwarded-For. ARR
 * AJOUTE l'IP du client en fin d'en-tête : on prend donc la DERNIÈRE valeur
 * (les précédentes peuvent être envoyées par le navigateur lui-même).
 */
export function clientIp(req) {
  const forwarded = String(req.headers?.["x-forwarded-for"] || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

  let ip = forwarded.at(-1) || req.socket?.remoteAddress || req.ip || "";
  ip = String(ip).replace(/^::ffff:/, "");
  // "192.168.1.10:54321" (IPv4 + port, ajouté par certaines versions d'ARR)
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.split(":")[0];
  // "[fe80::1]:54321" (IPv6 + port)
  ip = ip.replace(/^\[([^\]]+)\](:\d+)?$/, "$1");
  return ip.slice(0, 45) || null;
}

function isLoopback(ip) {
  return !ip || ip === "::1" || ip.startsWith("127.");
}

/**
 * Nom du poste par DNS inverse (enregistrements PTR, normalement tenus à jour
 * par le DHCP). Renvoie { POSTE, DNSNAM }, à null si introuvable.
 */
export async function resolvePoste(ip, timeoutMs = 2000) {
  if (isLoopback(ip)) return { POSTE: null, DNSNAM: null };

  let timer;
  try {
    const names = await Promise.race([
      reverse(ip),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS_TIMEOUT")), timeoutMs);
      }),
    ]);
    const DNSNAM = (names?.[0] || "").slice(0, 255) || null;
    const POSTE = DNSNAM ? DNSNAM.split(".")[0].toUpperCase().slice(0, 64) : null;
    return { POSTE, DNSNAM };
  } catch {
    return { POSTE: null, DNSNAM: null };
  } finally {
    clearTimeout(timer);
  }
}

/** Consultation du journal : profils gestionnaires (PRMNAM ∈ CROISSANTAGE_PERMS, défaut MODIFY_PERMS). */
export function isJournalReader(payload, env = process.env) {
  const allowed = toList(env.CROISSANTAGE_PERMS || env.MODIFY_PERMS).map((p) => p.toUpperCase());
  return allowed.includes(String(payload?.permission || "").toUpperCase());
}

/* -------------------------------------------------------------------------- */
/*                         RELAIS IIS (compte Windows)                        */
/* -------------------------------------------------------------------------- */

/**
 * Vrai si la requête porte la clé partagée avec le relais IIS
 * (en-tête X-Croissantage-Key = CROISSANTAGE_RELAY_KEY). Sans clé configurée
 * côté API, le relais est refusé. Comparaison à temps constant (empreintes).
 */
export function isTrustedRelay(req, env = process.env) {
  const expected = String(env.CROISSANTAGE_RELAY_KEY || "");
  const received = String(req.headers?.["x-croissantage-key"] || "");
  if (expected.length < 16 || !received) return false;
  const h = (v) => createHash("sha256").update(v).digest();
  return timingSafeEqual(h(expected), h(received));
}

/** "UVCDR\\p.bayet" ou "p.bayet@uvcdr.fr" → "p.bayet" (sAMAccountName). */
export function samAccountName(windowsUser) {
  const v = String(windowsUser || "").trim();
  if (!v) return null;
  if (v.includes("\\")) return v.split("\\").pop() || null;
  if (v.includes("@")) return v.split("@")[0] || null;
  return v;
}

/**
 * Email et nom complet du compte Windows dans l'AD (compte de service LDAP,
 * base SEARCH_BASE). Mis en cache 1 h. Renvoie { USREMAIL, USRNAM }, à null
 * si introuvable ou si l'annuaire ne répond pas (l'enregistrement se fait quand même).
 */
export async function lookupAdUser(windowsUser) {
  const sam = samAccountName(windowsUser);
  if (!sam) return { USREMAIL: null, USRNAM: null };

  try {
    return await getCachedResult(
      `croissantage.ad.${sam.toLowerCase()}`,
      async () => {
        const entries = await ldapServiceSearch(process.env.SEARCH_BASE, {
          scope: "sub",
          filter: `(&(objectClass=user)(sAMAccountName=${escapeLdapFilterValue(sam)}))`,
          attributes: ["mail", "displayName", "givenName", "sn"],
          sizeLimit: 1,
          paged: false,
        });
        const e = entries?.[0];
        if (!e) return { USREMAIL: null, USRNAM: null };
        const first = (v) => (Array.isArray(v) ? v[0] : v) || "";
        const nom =
          first(e.displayName) || `${first(e.givenName)} ${first(e.sn)}`.trim();
        return {
          USREMAIL: first(e.mail).slice(0, 254) || null,
          USRNAM: nom.slice(0, 128) || null,
        };
      },
      60 * 60 * 1000,
    );
  } catch (err) {
    logger.warn(`[CROISSANTAGE] Recherche AD impossible pour ${sam} : ${err.message}`);
    return { USREMAIL: null, USRNAM: null };
  }
}
