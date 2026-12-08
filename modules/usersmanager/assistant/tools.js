import { z } from "zod";
import * as services from "../services.js";
import * as utils from "../utils.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — outils users-manager (LECTURE SEULE)

   Aucun outil n'écrit quoi que ce soit : ils relisent les données de
   USERSMANAGER avec les services existants (requêtes paramétrées, aucun
   SQL fourni par le modèle) et renvoient un résultat réduit aux champs
   utiles, limité à MAX_ROWS lignes pour les listes. Le seul effet possible
   est une action d'interface (ouvrir une fiche à l'écran), exécutée par le
   front comme un clic.

   Droits : les mêmes que l'application.
   - Gestionnaire (CAN_MODIFY : niveau 1 ou permission de MODIFY_PERMS) :
     utilisateurs (droits, groupes, subordonnés, copies mail), services,
     groupes et applications.
   - Autre utilisateur : l'annuaire de l'accueil (nom, service, poste,
     email, téléphone, responsable, collaborateurs) et SA propre fiche.
     Les outils d'administration ne lui sont pas proposés (canUse) et
     revérifient le droit à l'exécution.
═══════════════════════════════════════════════════════════════ */

const MAX_ROWS = 25;
const MAX_CANDIDATES = 8;

/* ─────────────────────────────────────────────
   Helpers
───────────────────────────────────────────── */

/** Majuscules sans accents ni espaces superflus, pour comparer. */
export function normalize(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Supprime les clés vides : null, undefined, "", tableaux et objets vides.
 */
export function compact(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([, value]) => {
      if (value === null || value === undefined) return false;
      if (typeof value === "string") return value.trim() !== "";
      if (Array.isArray(value)) return value.length > 0;
      if (typeof value === "object") return Object.keys(value).length > 0;
      return true;
    }),
  );
}

const truthy = (value) => value === true || value === 1 || value === "1";

/** Tableau, ou [] : formatUsers laisse `false` quand la colonne JSON est vide. */
const list = (value) => (Array.isArray(value) ? value : []);

/** Chargement mémorisé le temps de la requête (user.cache). */
function memo(user, key, loader) {
  if (!user.cache.has(key)) {
    user.cache.set(
      key,
      loader().catch((err) => {
        user.cache.delete(key);
        throw err;
      }),
    );
  }
  return user.cache.get(key);
}

/** Liste vide quand le service lève « rien trouvé ». */
async function orEmpty(promise) {
  try {
    return await promise;
  } catch (err) {
    if (["USER_NOT_FOUND", "DATA_NOT_FOUND"].includes(err?.message)) return [];
    throw err;
  }
}

export const loadUsers = (user) =>
  memo(user, "users", async () =>
    utils.formatUsers(await orEmpty(services.getUsers())),
  );

export const loadServices = (user) =>
  memo(user, "services", async () =>
    utils.formatServices(await orEmpty(services.getServicesAll())),
  );

export const loadGroups = (user) =>
  memo(user, "groups", async () =>
    utils.formatGroupsPermissions(await orEmpty(services.getGroups())),
  );

export const loadApplications = (user) =>
  memo(user, "applications", async () =>
    utils.formatApplications(await orEmpty(services.getApplications())),
  );

/* ─────────────────────────────────────────────
   Utilisateurs
───────────────────────────────────────────── */

export const fullName = (u) =>
  `${u?.FSTNAM ?? ""} ${u?.LSTNAM ?? ""}`.replace(/\s+/g, " ").trim();

const positionOf = (u) => u?.SERVICE?.POSITIONS?.[0]?.POSNAM ?? null;

const isRealUser = (u) => Number(u?.USRID) > 0;

/** Responsables directs (SUBLVL 1) d'un utilisateur. */
function superiorsOf(target, users) {
  return users.filter(
    (u) =>
      truthy(u.USRACTV) &&
      list(u.SUBORDINATES).some(
        (s) => Number(s.SUBID) === target.USRID && Number(s.SUBLVL) === 1,
      ),
  );
}

/** Collaborateurs directs (SUBLVL 1) d'un utilisateur. */
function directReportsOf(target, users) {
  const ids = new Set(
    list(target.SUBORDINATES)
      .filter((s) => Number(s.SUBLVL) === 1)
      .map((s) => Number(s.SUBID)),
  );
  return users.filter((u) => ids.has(u.USRID) && truthy(u.USRACTV));
}

/** Ligne d'annuaire (visible de tous, comme l'organigramme de l'accueil). */
function directoryEntry(u) {
  return compact({
    id: u.USRID,
    nom: fullName(u),
    service: u.SERVICE?.SRVNAM,
    poste: positionOf(u),
    email: u.EMAIL,
    telephone: u.PHNNUM,
  });
}

/** Ligne de liste pour un gestionnaire (statut en plus). */
function managerListEntry(u) {
  return compact({
    ...directoryEntry(u),
    actif: truthy(u.USRACTV),
    externe: truthy(u.ISEXT) || null,
  });
}

/** Droits effectifs d'un utilisateur, par application. */
function permissionsOf(u) {
  return list(u.PERMISSIONS)
    .filter((p) => Number(p?.PERMISSION?.PRMLVL) > 0)
    .map((p) =>
      compact({
        application: p.APPNAM,
        code: p.APPCOD,
        niveau: p.PERMISSION.PRMNAM,
        via: p.PERMISSION.BYGRP ? "groupe" : "permission directe",
        application_desactivee: p.ACTIVE === false ? true : null,
      }),
    )
    .sort((a, b) => String(a.application).localeCompare(String(b.application)));
}

/** Texte cherché dans un utilisateur : nom, prénom, email, poste, service. */
function userHaystack(u) {
  return normalize(
    [
      u.FSTNAM,
      u.LSTNAM,
      u.LSTNAM,
      u.FSTNAM,
      u.EMAIL,
      positionOf(u),
      u.SERVICE?.SRVNAM,
    ].join(" "),
  );
}

/** Mots cherchés (tous doivent être présents). */
function matchesAllWords(haystack, query) {
  const words = normalize(query).split(" ").filter(Boolean);
  return words.length > 0 && words.every((w) => haystack.includes(w));
}

/**
 * Retrouve UN utilisateur d'après un identifiant, un email ou un nom.
 * @returns {{ user: object } | { erreur: object }}
 */
export function resolveUser(query, users) {
  const raw = String(query ?? "").trim();
  if (!raw) {
    return { erreur: { trouve: false, message: "Précise le nom de la personne." } };
  }

  if (/^\d+$/.test(raw)) {
    const byId = users.find((u) => u.USRID === Number(raw));
    if (byId) return { user: byId };
  }

  const wanted = normalize(raw);
  const byEmail = users.filter((u) => normalize(u.EMAIL) === wanted);
  if (byEmail.length === 1) return { user: byEmail[0] };

  const exact = users.filter(
    (u) =>
      normalize(fullName(u)) === wanted ||
      normalize(`${u.LSTNAM} ${u.FSTNAM}`) === wanted,
  );
  if (exact.length === 1) return { user: exact[0] };

  const partial = users.filter((u) =>
    matchesAllWords(
      normalize(`${u.FSTNAM} ${u.LSTNAM} ${u.EMAIL}`),
      raw,
    ),
  );
  const candidates = exact.length > 1 ? exact : partial;
  if (candidates.length === 1) return { user: candidates[0] };

  if (!candidates.length) {
    return {
      erreur: {
        trouve: false,
        message: `Aucun utilisateur ne correspond à « ${raw} ». Ne devine pas : utilise rechercher_utilisateurs ou demande le nom exact.`,
      },
    };
  }
  return {
    erreur: {
      trouve: false,
      ambigu: true,
      candidats: candidates.slice(0, MAX_CANDIDATES).map(directoryEntry),
      message:
        "Plusieurs personnes correspondent : cite-les à l'utilisateur et demande laquelle il veut.",
    },
  };
}

/* ─────────────────────────────────────────────
   Services, groupes, applications
───────────────────────────────────────────── */

/**
 * Retrouve UN élément (service, groupe, application) d'après son
 * identifiant, son code ou son nom.
 */
function resolveNamed(query, items, { id, code, name, label, listTool }) {
  const raw = String(query ?? "").trim();
  if (/^\d+$/.test(raw)) {
    const byId = items.find((i) => Number(i[id]) === Number(raw));
    if (byId) return { item: byId };
  }
  const wanted = normalize(raw);
  const exact = items.filter(
    (i) => normalize(i[name]) === wanted || (code && normalize(i[code]) === wanted),
  );
  if (exact.length === 1) return { item: exact[0] };
  const partial = items.filter((i) =>
    matchesAllWords(normalize(`${i[name]} ${code ? i[code] : ""}`), raw),
  );
  if (partial.length === 1) return { item: partial[0] };

  return {
    erreur: compact({
      trouve: false,
      ambigu: partial.length > 1 || null,
      candidats: partial.slice(0, MAX_CANDIDATES).map((i) => i[name]),
      message: partial.length
        ? `Plusieurs ${label}s correspondent : demande à l'utilisateur lequel il veut.`
        : `Aucun ${label} ne correspond à « ${raw} ». Appelle ${listTool} sans paramètre pour la liste.`,
    }),
  };
}

const SERVICE_KEYS = {
  id: "SRVID",
  code: "SRVCOD",
  name: "SRVNAM",
  label: "service",
  listTool: "lire_service",
};
const GROUP_KEYS = {
  id: "GRPID",
  name: "GRPNAM",
  label: "groupe",
  listTool: "lire_groupe",
};
const APPLICATION_KEYS = {
  id: "APPID",
  code: "APPCOD",
  name: "APPNAM",
  label: "application",
  listTool: "lire_application",
};

const applicationType = (app) =>
  String(app?.APPTYP ?? "").toUpperCase() === "SERVICE" ? "service" : "application";

/* ─────────────────────────────────────────────
   Droits
───────────────────────────────────────────── */

const isManagerUser = (user) => Boolean(user?.isManager);

const MANAGER_ONLY = {
  autorise: false,
  message:
    "Cette information est réservée aux gestionnaires de users-manager. Dis-le simplement à l'utilisateur.",
};

/* ─────────────────────────────────────────────
   Outils
───────────────────────────────────────────── */

const textSchema = (max = 100) => z.string().trim().min(1).max(max);

/** rechercher_utilisateurs — annuaire, pour tout le monde. */
const searchUsers = {
  name: "rechercher_utilisateurs",
  description:
    "Recherche des personnes par nom, prénom, email, poste ou service, et/ou liste les membres d'un service. Renvoie au plus 25 personnes (nom, service, poste, email, téléphone).",
  parameters: {
    type: "object",
    properties: {
      recherche: {
        type: "string",
        description: "Mots cherchés (nom, prénom, email, poste, service). Facultatif si `service` est donné.",
      },
      service: {
        type: "string",
        description: "Nom ou code d'un service, pour n'en lister que les membres.",
      },
      inclure_inactifs: {
        type: "boolean",
        description: "Inclure les comptes désactivés (gestionnaires seulement).",
      },
    },
  },
  schema: z
    .object({
      recherche: textSchema().nullish(),
      service: textSchema().nullish(),
      inclure_inactifs: z.boolean().nullish(),
    })
    .refine((a) => a.recherche || a.service, {
      message: "recherche ou service est obligatoire.",
      path: ["recherche"],
    }),
  async run({ recherche, service, inclure_inactifs }, { user }) {
    const manager = isManagerUser(user);
    let users = (await loadUsers(user)).filter(isRealUser);
    if (!(manager && inclure_inactifs)) users = users.filter((u) => truthy(u.USRACTV));

    if (service) {
      const found = resolveNamed(service, await loadServices(user), SERVICE_KEYS);
      if (found.erreur) return found.erreur;
      users = users.filter((u) => Number(u.SERVICE?.SRVID) === Number(found.item.SRVID));
    }
    if (recherche) {
      users = users.filter((u) => matchesAllWords(userHaystack(u), recherche));
    }

    users.sort((a, b) => fullName(a).localeCompare(fullName(b), "fr"));
    return {
      total: users.length,
      personnes: users.slice(0, MAX_ROWS).map(manager ? managerListEntry : directoryEntry),
      ...(users.length > MAX_ROWS
        ? { message: `Seules les ${MAX_ROWS} premières sont listées : propose d'affiner la recherche.` }
        : {}),
    };
  },
};

/** lire_utilisateur — fiche d'une personne. */
const readUser = {
  name: "lire_utilisateur",
  description:
    "Fiche d'une personne : service, poste, responsable, collaborateurs. Pour un gestionnaire, ou pour l'utilisateur lui-même : aussi ses groupes, ses droits par application (niveau, direct ou par groupe), ses copies mail et le statut du compte. Sans `utilisateur`, renvoie la fiche de l'utilisateur connecté.",
  parameters: {
    type: "object",
    properties: {
      utilisateur: {
        type: "string",
        description: "Nom, email ou identifiant de la personne. Absent = l'utilisateur connecté.",
      },
    },
  },
  schema: z.object({ utilisateur: textSchema(150).nullish() }),
  async run({ utilisateur }, { user }) {
    const users = (await loadUsers(user)).filter(isRealUser);
    const found = utilisateur
      ? resolveUser(utilisateur, users)
      : { user: users.find((u) => u.USRID === user.USRID) };
    if (found.erreur) return found.erreur;
    const target = found.user;
    if (!target) return { trouve: false, message: "Ta fiche est introuvable." };

    const isSelf = target.USRID === user.USRID;
    const manager = isManagerUser(user);
    if (!manager && !isSelf && !truthy(target.USRACTV)) {
      return { trouve: false, message: `Aucun utilisateur actif ne correspond à « ${utilisateur} ».` };
    }

    const base = {
      ...directoryEntry(target),
      c_est_toi: isSelf || null,
      responsable: superiorsOf(target, users).map(fullName),
      collaborateurs_directs: directReportsOf(target, users).map(fullName),
    };
    if (!manager && !isSelf) return compact(base);

    return compact({
      ...base,
      actif: truthy(target.USRACTV),
      externe: truthy(target.ISEXT) || null,
      groupes: list(target.GROUPS).map((g) => g.GRPNAM).filter(Boolean),
      droits: permissionsOf(target),
      recoit_en_copie_les_mails_de: list(target.MAILCOPIES)
        .map((m) => m.SRCNAM || m.SRCEMAIL)
        .filter(Boolean),
    });
  },
};

/** utilisateurs_application — qui a accès à une application. */
const usersOfApplication = {
  name: "utilisateurs_application",
  description:
    "Liste les personnes qui ont un droit sur une application (niveau, direct ou par groupe), éventuellement filtrées par niveau (ex. ADMIN). Réservé aux gestionnaires.",
  parameters: {
    type: "object",
    properties: {
      application: { type: "string", description: "Nom ou code de l'application." },
      niveau: { type: "string", description: "Niveau de droit à filtrer (ex. DEV, ADMIN, USER)." },
    },
    required: ["application"],
  },
  schema: z.object({
    application: textSchema(),
    niveau: textSchema(30).nullish(),
  }),
  canUse: isManagerUser,
  async run({ application, niveau }, { user }) {
    if (!isManagerUser(user)) return MANAGER_ONLY;
    const found = resolveNamed(application, await loadApplications(user), APPLICATION_KEYS);
    if (found.erreur) return found.erreur;
    const app = found.item;

    const rows = (await loadUsers(user))
      .filter((u) => isRealUser(u) && truthy(u.USRACTV))
      .map((u) => ({
        u,
        p: list(u.PERMISSIONS).find(
          (p) => Number(p.APPID) === Number(app.APPID) && Number(p?.PERMISSION?.PRMLVL) > 0,
        ),
      }))
      .filter(({ p }) => p && (!niveau || normalize(p.PERMISSION.PRMNAM) === normalize(niveau)))
      .sort(
        (a, b) =>
          a.p.PERMISSION.PRMLVL - b.p.PERMISSION.PRMLVL ||
          fullName(a.u).localeCompare(fullName(b.u), "fr"),
      );

    return compact({
      application: app.APPNAM,
      code: app.APPCOD,
      total: rows.length,
      personnes: rows.slice(0, MAX_ROWS).map(({ u, p }) => ({
        nom: fullName(u),
        service: u.SERVICE?.SRVNAM ?? null,
        niveau: p.PERMISSION.PRMNAM,
        via: p.PERMISSION.BYGRP ? "groupe" : "permission directe",
      })),
      message:
        rows.length > MAX_ROWS
          ? `Seules les ${MAX_ROWS} premières sont listées : propose de filtrer par niveau.`
          : null,
    });
  },
};

/** lire_service — liste des services, ou détail d'un service. */
const readService = {
  name: "lire_service",
  description:
    "Sans paramètre : liste des services (nombre de postes et d'agents). Avec `service` : ses postes et les personnes de chaque poste. Réservé aux gestionnaires.",
  parameters: {
    type: "object",
    properties: {
      service: { type: "string", description: "Nom ou code du service." },
    },
  },
  schema: z.object({ service: textSchema().nullish() }),
  canUse: isManagerUser,
  async run({ service }, { user }) {
    if (!isManagerUser(user)) return MANAGER_ONLY;
    const [all, users] = await Promise.all([loadServices(user), loadUsers(user)]);
    const active = users.filter((u) => isRealUser(u) && truthy(u.USRACTV));
    const membersOf = (srv) =>
      active.filter((u) => Number(u.SERVICE?.SRVID) === Number(srv.SRVID));

    if (!service) {
      return {
        total: all.length,
        services: all
          .map((s) => ({
            nom: s.SRVNAM,
            code: s.SRVCOD,
            postes: list(s.POSITIONS).filter((p) => p.POSID != null).length,
            agents: membersOf(s).length,
          }))
          .sort((a, b) => String(a.nom).localeCompare(String(b.nom), "fr")),
      };
    }

    const found = resolveNamed(service, all, SERVICE_KEYS);
    if (found.erreur) return found.erreur;
    const srv = found.item;
    const members = membersOf(srv);
    const positions = list(srv.POSITIONS).filter((p) => p.POSID != null);

    return compact({
      nom: srv.SRVNAM,
      code: srv.SRVCOD,
      description: srv.SRVDES,
      postes: positions.map((p) =>
        compact({
          poste: p.POSNAM,
          code: p.POSCOD,
          personnes: members
            .filter((u) => list(u.SERVICE?.POSITIONS).some((up) => Number(up.POSID) === Number(p.POSID)))
            .map(fullName),
        }),
      ),
      agents: members.length,
    });
  },
};

/** lire_groupe — liste des groupes, ou détail d'un groupe. */
const readGroup = {
  name: "lire_groupe",
  description:
    "Sans paramètre : liste des groupes. Avec `groupe` : les droits qu'il donne par application et ses membres. Réservé aux gestionnaires.",
  parameters: {
    type: "object",
    properties: {
      groupe: { type: "string", description: "Nom du groupe." },
    },
  },
  schema: z.object({ groupe: textSchema().nullish() }),
  canUse: isManagerUser,
  async run({ groupe }, { user }) {
    if (!isManagerUser(user)) return MANAGER_ONLY;
    const [all, users] = await Promise.all([loadGroups(user), loadUsers(user)]);
    const membersOf = (g) =>
      users.filter(
        (u) =>
          isRealUser(u) &&
          truthy(u.USRACTV) &&
          list(u.GROUPS).some((ug) => Number(ug.GRPID) === Number(g.GRPID)),
      );

    if (!groupe) {
      return {
        total: all.length,
        groupes: all
          .map((g) =>
            compact({
              nom: g.GRPNAM,
              description: g.GRPDES,
              actif: g.ACTIVE,
              groupe_de_base: g.GRPBAS || null,
              membres: membersOf(g).length,
            }),
          )
          .sort((a, b) => String(a.nom).localeCompare(String(b.nom), "fr")),
      };
    }

    const found = resolveNamed(groupe, all, GROUP_KEYS);
    if (found.erreur) return found.erreur;
    const g = found.item;
    const members = membersOf(g).sort((a, b) => fullName(a).localeCompare(fullName(b), "fr"));

    return compact({
      nom: g.GRPNAM,
      description: g.GRPDES,
      actif: g.ACTIVE,
      groupe_de_base: g.GRPBAS || null,
      droits: list(g.PERMISSIONS)
        .filter((a) => a.PERMISSION)
        .map((a) => ({ application: a.APPNAM, niveau: a.PERMISSION.PRMNAM })),
      total_membres: members.length,
      membres: members.slice(0, MAX_ROWS * 2).map(fullName),
    });
  },
};

/** lire_application — liste des applications, ou détail d'une application. */
const readApplication = {
  name: "lire_application",
  description:
    "Sans paramètre : liste des applications (code, type, active, en maintenance). Avec `application` : son détail, le nombre de personnes par niveau de droit et les groupes qui y donnent accès. Réservé aux gestionnaires.",
  parameters: {
    type: "object",
    properties: {
      application: { type: "string", description: "Nom ou code de l'application." },
    },
  },
  schema: z.object({ application: textSchema().nullish() }),
  canUse: isManagerUser,
  async run({ application }, { user }) {
    if (!isManagerUser(user)) return MANAGER_ONLY;
    const all = await loadApplications(user);

    if (!application) {
      return {
        total: all.length,
        applications: all
          .map((a) =>
            compact({
              nom: a.APPNAM,
              code: a.APPCOD,
              type: applicationType(a),
              active: truthy(a.ACTIVE),
              en_maintenance: truthy(a.MNTCE) || null,
            }),
          )
          .sort((a, b) => String(a.nom).localeCompare(String(b.nom), "fr")),
      };
    }

    const found = resolveNamed(application, all, APPLICATION_KEYS);
    if (found.erreur) return found.erreur;
    const app = found.item;
    const [users, groups] = await Promise.all([loadUsers(user), loadGroups(user)]);

    const byLevel = new Map();
    for (const u of users) {
      if (!isRealUser(u) || !truthy(u.USRACTV)) continue;
      const p = list(u.PERMISSIONS).find(
        (x) => Number(x.APPID) === Number(app.APPID) && Number(x?.PERMISSION?.PRMLVL) > 0,
      );
      if (!p) continue;
      const key = p.PERMISSION.PRMNAM;
      const entry = byLevel.get(key) ?? { niveau: key, ordre: p.PERMISSION.PRMLVL, personnes: 0 };
      entry.personnes += 1;
      byLevel.set(key, entry);
    }

    return compact({
      nom: app.APPNAM,
      code: app.APPCOD,
      description: app.APPDES,
      type: applicationType(app),
      active: truthy(app.ACTIVE),
      en_maintenance: truthy(app.MNTCE) || null,
      personnes_par_niveau: [...byLevel.values()]
        .sort((a, b) => a.ordre - b.ordre)
        .map(({ niveau, personnes }) => ({ niveau, personnes })),
      groupes_donnant_acces: groups
        .map((g) => ({
          g,
          p: list(g.PERMISSIONS).find((a) => Number(a.APPID) === Number(app.APPID) && a.PERMISSION),
        }))
        .filter(({ p }) => p)
        .map(({ g, p }) => ({ groupe: g.GRPNAM, niveau: p.PERMISSION.PRMNAM })),
    });
  },
};

/** ouvrir_fiche — action d'interface (navigation), sans effet sur les données. */
const PAGE_TYPES = ["utilisateur", "service", "groupe", "application"];

const openPage = {
  name: "ouvrir_fiche",
  description:
    "Ouvre à l'écran la fiche d'un utilisateur, d'un service, d'un groupe ou d'une application, quand l'utilisateur le demande. Ne modifie rien.",
  parameters: {
    type: "object",
    properties: {
      type: { type: "string", enum: PAGE_TYPES, description: "Type de fiche." },
      cible: {
        type: "string",
        description: "Nom (ou email, code, identifiant) de la fiche à ouvrir. Absent avec type utilisateur = la fiche de l'utilisateur connecté.",
      },
    },
    required: ["type"],
  },
  schema: z.object({
    type: z.enum(PAGE_TYPES),
    cible: textSchema(150).nullish(),
  }),
  async run({ type, cible }, { user, addAction }) {
    const manager = isManagerUser(user);

    if (type === "utilisateur") {
      const users = (await loadUsers(user)).filter(isRealUser);
      const found = cible
        ? resolveUser(cible, users)
        : { user: users.find((u) => u.USRID === user.USRID) };
      if (found.erreur) return found.erreur;
      if (!found.user) return { ouvert: false, message: "Ta fiche est introuvable." };
      if (!manager && found.user.USRID !== user.USRID) {
        return {
          ouvert: false,
          message:
            "L'utilisateur ne peut ouvrir que sa propre fiche ; pour les autres, l'organigramme de l'accueil montre leurs coordonnées. Dis-le simplement.",
        };
      }
      addAction({ type: "OPEN_PAGE", PAGE: "utilisateur", ID: found.user.USRID });
      return {
        ouvert: true,
        fiche: fullName(found.user),
        message: "La fiche s'ouvre à l'écran. Confirme-le en une phrase courte, sans autre commentaire.",
      };
    }

    if (!manager) return MANAGER_ONLY;
    if (!cible) {
      return { ouvert: false, message: `Demande à l'utilisateur quel ${type} ouvrir.` };
    }

    const [items, keys] =
      type === "service"
        ? [await loadServices(user), SERVICE_KEYS]
        : type === "groupe"
          ? [await loadGroups(user), GROUP_KEYS]
          : [await loadApplications(user), APPLICATION_KEYS];
    const found = resolveNamed(cible, items, keys);
    if (found.erreur) return found.erreur;

    addAction({ type: "OPEN_PAGE", PAGE: type, ID: Number(found.item[keys.id]) });
    return {
      ouvert: true,
      fiche: found.item[keys.name],
      message: "La fiche s'ouvre à l'écran. Confirme-le en une phrase courte, sans autre commentaire.",
    };
  },
};

export const tools = [
  searchUsers,
  readUser,
  usersOfApplication,
  readService,
  readGroup,
  readApplication,
  openPage,
];

/* ─────────────────────────────────────────────
   Fiche ouverte (contexte de page), rechargée avec les droits
───────────────────────────────────────────── */

/**
 * Libellé de la fiche ouverte, ou null si elle n'existe pas ou n'est pas
 * accessible à l'utilisateur.
 */
export async function describePage({ type, id }, user) {
  const manager = isManagerUser(user);
  if (type === "utilisateur") {
    const target = (await loadUsers(user)).find((u) => u.USRID === id);
    if (!target || (!manager && target.USRID !== user.USRID)) return null;
    return `la fiche de l'utilisateur ${fullName(target)}${target.USRID === user.USRID ? " (sa propre fiche)" : ""}`;
  }
  if (!manager) return null;
  if (type === "service") {
    const srv = (await loadServices(user)).find((s) => Number(s.SRVID) === id);
    return srv ? `la fiche du service ${srv.SRVNAM}` : null;
  }
  if (type === "groupe") {
    const g = (await loadGroups(user)).find((x) => Number(x.GRPID) === id);
    return g ? `la fiche du groupe ${g.GRPNAM}` : null;
  }
  if (type === "application") {
    const app = (await loadApplications(user)).find((a) => Number(a.APPID) === id);
    return app ? `la fiche de l'application ${app.APPNAM} (${app.APPCOD})` : null;
  }
  return null;
}
