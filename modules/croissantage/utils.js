import { reverse } from "node:dns/promises";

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
