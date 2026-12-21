import { reverse } from "node:dns/promises";
import { timingSafeEqual, createHash } from "node:crypto";
import { ldapServiceSearch, escapeLdapFilterValue } from "../../core/services/ldap.service.js";
import { graphRequest } from "../../core/services/outlook.service.js";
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

/* -------------------------------------------------------------------------- */
/*                 ANNUAIRE (destinataires de l'email croissants)             */
/* -------------------------------------------------------------------------- */

// Utilisateurs actifs (bit 2 de userAccountControl = compte désactivé) et
// groupes, les uns comme les autres avec une adresse email.
const AD_USER_FILTER =
  "(&(objectCategory=person)(objectClass=user)(mail=*)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))";
const AD_GROUP_FILTER = "(&(objectClass=group)(mail=*))";
const AD_ATTRIBUTES = ["mail", "displayName", "cn", "objectClass", "department", "title", "description"];

/** Bases LDAP parcourues : CROISSANTAGE_AD_BASES (liste « ; »), sinon SEARCH_BASE. */
export function adBases(env = process.env) {
  const list = String(env.CROISSANTAGE_AD_BASES || "")
    .split(";")
    .map((v) => v.trim())
    .filter(Boolean);
  return list.length ? list : [env.SEARCH_BASE].filter(Boolean);
}

function first(v) {
  return String((Array.isArray(v) ? v[0] : v) || "");
}

/** Entrée LDAP → { TYPE: "user" | "group", NAME, EMAIL, INFO }. */
export function toDirectoryEntry(e) {
  const classes = [].concat(e.objectClass || []).map((c) => String(c).toLowerCase());
  const TYPE = classes.includes("group") ? "group" : "user";
  const EMAIL = first(e.mail).trim().toLowerCase();
  const NAME = first(e.displayName) || first(e.cn) || EMAIL;
  const INFO =
    TYPE === "group"
      ? first(e.description) || "Groupe"
      : [first(e.title), first(e.department)].filter(Boolean).join(" · ");
  return { TYPE, NAME: NAME.slice(0, 128), EMAIL, INFO: INFO.slice(0, 128) };
}

async function searchBases(filter, limit) {
  const results = await Promise.all(
    adBases().map((base) =>
      ldapServiceSearch(base, {
        scope: "sub",
        filter,
        attributes: AD_ATTRIBUTES,
        paged: { pageSize: 200 },
      }),
    ),
  );
  const byMail = new Map();
  for (const e of results.flat().map(toDirectoryEntry)) {
    if (e.EMAIL && !byMail.has(e.EMAIL)) byMail.set(e.EMAIL, e);
  }
  return [...byMail.values()].slice(0, limit);
}

/* ── Microsoft 365 (Graph) ──────────────────────────────────────────────────
   Boîtes partagées, groupes Microsoft 365 et listes de distribution créés
   directement dans le cloud n'existent pas dans l'AD local : on les cherche
   dans Entra ID via Graph (App Registration AZURE_*, permissions APPLICATION
   User.Read.All et Group.Read.All). Utilisateurs : seulement ceux créés dans le
   cloud (les comptes synchronisés viennent de l'AD, avec son filtre « actif ») ;
   les boîtes partagées ont un compte désactivé, on ne filtre donc pas
   accountEnabled. Invités exclus. Groupes : seulement ceux avec email.
   Graph indisponible ou non configuré : on garde les seuls résultats AD.
   CROISSANTAGE_GRAPH="false" désactive cette recherche. */

const GRAPH_USER_SELECT = "displayName,mail,jobTitle,department,onPremisesSyncEnabled,userType";
const GRAPH_GROUP_SELECT = "displayName,mail,description,mailEnabled";

function graphEnabled(env = process.env) {
  return String(env.CROISSANTAGE_GRAPH || "true").toLowerCase() !== "false";
}

/** Objet Graph (user/group) → entrée d'annuaire, ou null s'il est hors périmètre. */
export function fromGraph(o, TYPE) {
  const EMAIL = String(o?.mail || "").trim().toLowerCase();
  if (!EMAIL) return null;
  if (TYPE === "user" && (o.onPremisesSyncEnabled === true || o.userType === "Guest")) return null;
  if (TYPE === "group" && o.mailEnabled === false) return null;
  const NAME = String(o.displayName || EMAIL);
  const INFO =
    TYPE === "group"
      ? String(o.description || "Groupe")
      : [o.jobTitle, o.department].filter(Boolean).join(" · ");
  return { TYPE, NAME: NAME.slice(0, 128), EMAIL, INFO: INFO.slice(0, 128) };
}

async function graphCall(path, headers) {
  if (!graphEnabled()) return [];
  try {
    const res = await graphRequest("GET", path, undefined, headers);
    return res?.value || [];
  } catch (err) {
    logger.warn(`[CROISSANTAGE] Recherche Microsoft 365 impossible : ${err.message}`);
    return [];
  }
}

async function searchGraph(q) {
  // Mots de recherche Graph entre guillemets : on retire " et \ de la saisie.
  const v = String(q).replace(/["\\]/g, "").trim();
  if (v.length < 2) return [];
  const eventual = { ConsistencyLevel: "eventual" };
  const userSearch = encodeURIComponent(`"displayName:${v}" OR "mail:${v}"`);
  const groupSearch = encodeURIComponent(`"displayName:${v}"`);
  const [users, groups] = await Promise.all([
    graphCall(`/users?$search=${userSearch}&$select=${GRAPH_USER_SELECT}&$top=50&$count=true`, eventual),
    graphCall(`/groups?$search=${groupSearch}&$select=${GRAPH_GROUP_SELECT}&$top=50&$count=true`, eventual),
  ]);
  return [
    ...users.map((u) => fromGraph(u, "user")),
    ...groups.map((g) => fromGraph(g, "group")),
  ].filter(Boolean);
}

async function graphByMail(emails) {
  if (!emails.length) return [];
  const list = emails.map((m) => `'${m.replace(/'/g, "''")}'`).join(",");
  const filter = encodeURIComponent(`mail in (${list})`);
  const [users, groups] = await Promise.all([
    graphCall(`/users?$filter=${filter}&$select=${GRAPH_USER_SELECT}`),
    graphCall(`/groups?$filter=${filter}&$select=${GRAPH_GROUP_SELECT}`),
  ]);
  return [
    ...users.map((u) => fromGraph(u, "user")),
    ...groups.map((g) => fromGraph(g, "group")),
  ].filter(Boolean);
}

/** Fusionne par email, la première source gagne (AD avant Microsoft 365). */
function mergeByMail(...lists) {
  const byMail = new Map();
  for (const e of lists.flat()) if (e?.EMAIL && !byMail.has(e.EMAIL)) byMail.set(e.EMAIL, e);
  return [...byMail.values()];
}

/**
 * Recherche d'utilisateurs actifs et de groupes avec email dont le nom, le
 * prénom, l'email ou l'identifiant commence par `q` (ou dont le nom affiché
 * le contient), dans l'AD local puis Microsoft 365.
 * Résultats triés : utilisateurs puis groupes, par nom.
 */
export async function searchDirectory(q, limit = 15) {
  const raw = String(q || "").trim();
  const v = escapeLdapFilterValue(raw);
  if (v.length < 2) return [];
  const match =
    `(|(displayName=*${v}*)(givenName=${v}*)(sn=${v}*)(mail=${v}*)(sAMAccountName=${v}*)(cn=${v}*))`;
  const [ad, cloud] = await Promise.all([
    searchBases(`(&(|${AD_USER_FILTER}${AD_GROUP_FILTER})${match})`, 200),
    searchGraph(raw),
  ]);
  return mergeByMail(ad, cloud)
    .sort((a, b) => (a.TYPE === b.TYPE ? a.NAME.localeCompare(b.NAME, "fr") : a.TYPE === "user" ? -1 : 1))
    .slice(0, limit);
}

/**
 * Vérifie que chaque adresse est celle d'un utilisateur actif ou d'un groupe
 * de l'annuaire (AD local, sinon Microsoft 365 — jamais une adresse libre
 * saisie dans la page). Renvoie les entrées trouvées ; lève
 * CRS_MAIL_RECIPIENT_INVALID s'il en manque une.
 */
export async function resolveRecipients(emails) {
  const wanted = [...new Set(emails.map((m) => String(m).trim().toLowerCase()))];
  const or = wanted.map((m) => `(mail=${escapeLdapFilterValue(m)})`).join("");
  const ad = await searchBases(`(&(|${AD_USER_FILTER}${AD_GROUP_FILTER})(|${or}))`, wanted.length);
  const missing = wanted.filter((m) => !ad.some((e) => e.EMAIL === m));
  const known = new Map(mergeByMail(ad, await graphByMail(missing)).map((e) => [e.EMAIL, e]));
  if (wanted.some((m) => !known.has(m))) throw new Error("CRS_MAIL_RECIPIENT_INVALID");
  return wanted.map((m) => known.get(m));
}
