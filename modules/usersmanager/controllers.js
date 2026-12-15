import * as services from "./services.js";
import * as utils from "./utils.js";
import * as requestUtils from "../../core/utils/request.utils.js";
import * as functionsUtils from "../../core/utils/functions.utils.js";
import * as filesServices from "../files/services.js";
import * as v from "./validators.js";
import * as assistant from "./assistant.js";
import { getAiHistoryRetentionDays } from "../../core/config/aiHistory.config.js";
import { utcToParisIso } from "../../core/utils/dates.utils.js";
import { logger } from "../../config/logger.config.js";
import { broadcastToAll } from "../../config/websocket/wsManager.js";
import * as passwordUtils from "../../core/utils/passwords.utils.js";
import { renderNoticeList } from "../../core/services/mail.service.js";
import { createPasswordLinkToken } from "../../core/utils/passwordLink.utils.js";

/**
 * Temps réel (config/websocket/wsManager.js, client @uvcdr/realtime côté
 * front) : même règle que fsa/ticketing/vinidoc, payload réduit aux
 * identifiants. wsManager ne route les évènements `usersmanager.*` que vers
 * les connexions de users-manager (USRMAN) ; chaque écran ouvert recharge
 * ensuite ses données avec ses propres droits.
 *   - usersmanager.user.created { USRID }        POST /          (création)
 *   - usersmanager.user.updated { USRID }        POST /          (modification :
 *                                                identité, activation, poste,
 *                                                groupes, permissions directes,
 *                                                subordonnés, copies mails,
 *                                                remplacement de la photo)
 *   - usersmanager.group.created { GRPID }       POST /group     (création)
 *   - usersmanager.group.updated { GRPID }       POST /group     (modification,
 *                                                matrice de permissions incluse)
 *   - usersmanager.service.created { SRVID }     POST /service   (création)
 *   - usersmanager.service.updated { SRVID }     POST /service   (modification)
 *   - usersmanager.position.created { POSID }    POST /position  (création)
 *   - usersmanager.position.updated { POSID }    POST /position  (modification),
 *                                                PATCH /service/position
 *                                                (déplacement vers un autre service)
 *   - usersmanager.application.created { APPID } POST /application (création)
 *   - usersmanager.application.updated { APPID } POST /application (modification,
 *                                                MNTCE inclus)
 *   - usersmanager.version.updated { VID, APPCOD } POST /last-version
 *                                                (création ou modification
 *                                                d'une version)
 *   - usersmanager.version.deleted { VID }       DELETE /version
 *   - usersmanager.activity.created { SOURCES }  ligne ajoutée au journal
 *                                                (USERSACTIVITY / LOGINHISTORY),
 *                                                émis par services.js, regroupé
 *                                                (cf. activityRealtime.js)
 * N'émettent rien, car ce sont des préférences propres à l'utilisateur
 * connecté qu'aucun autre écran n'affiche : POST /theme (thèmes) et
 * POST /last-version-details/opened (notes de version lues). La photo de
 * profil elle-même (envoi/suppression de la pièce jointe USRID) passe par le
 * module files : seul l'enregistrement de l'utilisateur qui la précède émet
 * usersmanager.user.updated.
 */
function broadcastUsersManager(type, payload) {
  if (!payload || !Object.values(payload).some((id) => id != null)) return;
  try {
    broadcastToAll({ type, payload });
  } catch (err) {
    logger.warn(`[WS] ${type} non diffusé : ${err.message}`);
  }
}

/** Identifiant transmis par le client : absent ou <= 0 = création. */
function isCreation(id) {
  return !(Number(id) > 0);
}

/**
 * GET /me — profil de l'utilisateur connecté (déduit du JWT, déjà
 * revérifié par authVerifyMiddleware). Pas de nouvel appel base ici.
 */
export function getMe(req) {
  return req.payload?.data ?? null;
}

function getUserIdentity(req) {
  return {
    CREUSR:
      `${req?.payload?.data?.LastName ?? ""} ${req?.payload?.data?.FirstName ?? ""}`.trim(),
    USRID: req?.payload?.data?.id,
    NUMGES: req?.payload?.data?.position?.code,
  };
}

/* -------------------------------------------------------------------------- */
/*                                    GETS                                    */
/* -------------------------------------------------------------------------- */

export async function getUsers(req) {
  const cacheKey = `usersmanager_all`;
  const { force } = (await requestUtils.getRequestParams(req)).params;

  if (!force) {
    return requestUtils.getCachedResult(cacheKey, async () => {
      const rawUsers = await services.getUsers();
      return utils.formatUsers(rawUsers);
    });
  }

  const rawUsers = await services.getUsers();
  return utils.formatUsers(rawUsers);
}

export async function getUser(req) {
  const { email, id, poscod } = v.userQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  let formattedUsers = [];

  if (email) {
    formattedUsers = await utils.formatUsers(
      await services.getUserByEmail(email),
    );
  } else if (id) {
    formattedUsers = await utils.formatUsers(await services.getUserById(id));
  } else if (poscod) {
    formattedUsers = await utils.formatUsers(
      await services.getUserByPosCod(poscod),
    );
  }

  const formattedUser = formattedUsers[0];
  if (!formattedUser) throw new Error("USER_NOT_FOUND");

  return formattedUser;
}

export async function getApplications(req) {
  const { APPCOD } = (await requestUtils.getRequestParams(req)).params;

  const rawApplications = await services.getApplications();
  const applications = utils.formatApplications(rawApplications);

  return APPCOD ? applications.find((a) => a.APPCOD === APPCOD) : applications;
}

export async function getApplicationCurrentVersion(req) {
  const { APPCOD } = (await requestUtils.getRequestParams(req)).params;
  const rawApplications = await services.getApplicationCurrentVersion(APPCOD);
  return rawApplications[0];
}

export async function getHomeApplications(req) {
  // const { USRID } = v.homeApplicationsQuerySchema.parse(
  //   (await requestUtils.getRequestParams(req)).params,
  // );

  // En impersonation (token simulé issu de GET /auth/dev), les applications
  // de l'accueil sont celles du vrai utilisateur (le dev), pas du compte
  // simulé.
  const devEmail =
    req?.payload?.devToken === "true" ? req?.payload?.devEmail : null;

  const rawUsers = devEmail
    ? await services.getUserByEmail(devEmail)
    : await services.getUserById(getUserIdentity(req).USRID);
  const formattedUsers = await utils.formatUsers(rawUsers);

  // Les services (APPTYP = 'SERVICE', ex. Unisson) portent des droits mais
  // ne s'ouvrent pas : ni tuile sur le portail, ni « Changer d'application ».
  const applications = await services.getHomeApplications(
    formattedUsers[0],
    await services.getServiceAppCodes(),
  );
  return withHomeDocuments(applications);
}

/**
 * Documentation des applications de l'accueil : modes opératoires de la
 * dernière version qui en a de visibles pour le statut de l'utilisateur sur
 * l'application (DOCUMENTS), sinon l'ancien lien de l'application. DOCLNK
 * (lu par le portail et les anciennes versions d'app-shell) = le premier.
 * En cas d'erreur, les applications sont renvoyées telles quelles.
 */
async function withHomeDocuments(applications) {
  if (!Array.isArray(applications) || applications.length === 0) {
    return applications;
  }

  try {
    const { rows } = await services.getAppVersionDocuments(
      applications.map((app) => app.APPCOD),
    );

    const docsByApp = new Map();
    for (const version of utils.groupVersionDocuments(rows).values()) {
      if (!docsByApp.has(version.APPCOD)) docsByApp.set(version.APPCOD, []);
      docsByApp.get(version.APPCOD).push(version);
    }

    return applications.map((app) => {
      const level = Number(app.PERMISSION?.PRMLVL ?? app.PRMLVL);
      const { DOCUMENTS } = utils.resolveLatestDocuments(
        docsByApp.get(app.APPCOD) ?? [],
        app.DOCLNK,
        { level: Number.isFinite(level) ? level : null },
      );
      return { ...app, DOCLNK: DOCUMENTS[0]?.DOCLNK ?? "", DOCUMENTS };
    });
  } catch (err) {
    logger.warn(`[usersmanager] Modes opératoires de l'accueil : ${err.message}`);
    return applications;
  }
}

/**
 * Le journal d'activité global expose les actions de tous les utilisateurs
 * (routes, IP, paramètres envoyés) : réservé aux développeurs (PRMLVL 1),
 * comme l'écran qui le consomme. ACCESS_DENIED_WO_LOGOUT (460) : refus sans
 * déconnexion du front.
 */
function assertDev(req) {
  if (req?.payload?.permissionLevel !== 1) {
    throw new Error("ACCESS_DENIED_WO_LOGOUT");
  }
}

/**
 * GET /global/activity?FROM&TO&EMAIL&DEVEMAIL&DEVONLY&SOURCE&LIMIT
 * Événements les plus récents (actions + connexions), sans PARAMS (voir
 * getActivityParams). DEVEMAIL = dev aux commandes en impersonation.
 */
export async function getGeneralActivity(req) {
  assertDev(req);

  const { FROM, TO, EMAIL, DEVEMAIL, DEVONLY, SOURCE, LIMIT } =
    v.generalActivityQuerySchema.parse(
      (await requestUtils.getRequestParams(req)).params,
    );

  const activities = await services.getGeneralActivity({
    from: FROM,
    to: TO,
    email: EMAIL,
    devEmail: DEVEMAIL,
    devOnly: DEVONLY,
    source: SOURCE,
    limit: LIMIT,
  });

  return activities.map((a) => ({
    ...a,
    EVENT_DATE: utcToParisIso(a.EVENT_DATE),
  }));
}

/**
 * Statistiques agrégées (pas de détail de requête ni de PARAMS) : ouvertes
 * aux gestionnaires (PRMNAM ∈ MODIFY_PERMS), comme la page Statistiques.
 */
function assertManager(req) {
  if (!utils.isManager(req?.payload)) {
    throw new Error("ACCESS_DENIED_WO_LOGOUT");
  }
}

/** GET /global/activity/stats?FROM&TO — indicateurs d'activité agrégés. */
export async function getActivityStats(req) {
  assertManager(req);

  const { FROM, TO } = v.activityStatsQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const stats = await services.getActivityStats({ from: FROM, to: TO });
  // Colonnes stockées en heure locale de Paris (cf. services.getActivityStats)
  // et lues par mssql comme de l'UTC : on renvoie l'heure murale telle
  // quelle, sans fuseau ("2026-11-12T17:11:07"), interprétée en local côté
  // navigateur.
  const iso = (d) =>
    d instanceof Date && !Number.isNaN(d.getTime())
      ? d.toISOString().slice(0, 19)
      : null;
  const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);

  return {
    from: FROM.toISOString(),
    to: TO.toISOString(),
    ...stats,
    daily: stats.daily.map((r) => ({ ...r, DAY: day(r.DAY) })),
    topUsers: stats.topUsers.map((r) => ({
      ...r,
      LAST_EVENT: iso(r.LAST_EVENT),
    })),
    failedLogins: stats.failedLogins.map((r) => ({
      ...r,
      LAST_EVENT: iso(r.LAST_EVENT),
    })),
    lastLogins: stats.lastLogins.map((r) => ({
      ...r,
      LAST_LOGIN: iso(r.LAST_LOGIN),
    })),
  };
}

/**
 * GET /global/activity/stats/details?FROM&TO&HOUR&KIND&LIMIT — événements
 * derrière un point des graphiques de la page Statistiques (gestionnaires).
 */
export async function getActivityDetails(req) {
  assertManager(req);

  const { FROM, TO, HOUR, KIND, LIMIT } = v.activityDetailsQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const { total, rows } = await services.getActivityDetails({
    from: FROM,
    to: TO,
    hour: HOUR,
    kind: KIND,
    limit: LIMIT,
  });

  // Heure murale de Paris sans fuseau, comme getActivityStats.
  const iso = (d) =>
    d instanceof Date && !Number.isNaN(d.getTime())
      ? d.toISOString().slice(0, 19)
      : null;

  return {
    from: FROM.toISOString(),
    to: TO.toISOString(),
    total,
    limit: LIMIT,
    rows: rows.map((r) => ({ ...r, EVENT_DATE: iso(r.EVENT_DATE) })),
  };
}

/** GET /global/activity/params?LOG_ID= — PARAMS d'une action (à la demande). */
export async function getActivityParams(req) {
  assertDev(req);

  const { LOG_ID } = v.activityParamsQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  return (await services.getActivityParams(LOG_ID)) ?? { LOG_ID, PARAMS: null };
}

export async function getUserActivity(req) {
  const { EMAIL, SOURCE } = (await requestUtils.getRequestParams(req)).params;

  const activities = await services.getUserActivity(EMAIL, SOURCE);

  return activities[0]
    ? {
        ...activities[0],
        EVENT_DATE: utcToParisIso(activities[0].EVENT_DATE),
      }
    : {};
}

export async function getPermissions() {
  return services.getPermissions();
}

export async function getPermission(req) {
  const { lvl } = v.permissionQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const permission = await services.getPermission(lvl);
  if (!permission || !permission[0]) throw new Error("DATA_NOT_FOUND");

  return permission[0];
}

export async function getServices() {
  return utils.formatServices(await services.getServices());
}

export async function getServicesAll() {
  return utils.formatServices(await services.getServicesAll());
}

export async function getPositions() {
  return services.getPositions();
}

export async function getGroups() {
  return utils.formatGroupsPermissions(await services.getGroups());
}

export async function getLastVersionDetails(req) {
  const USRID = req?.payload?.data?.id;
  const VNUM = req?.payload?.application;

  if (!USRID || !VNUM) throw new Error("MISSING_PARAMETERS");

  const rowDetails = await services.getLastVersionDetails(USRID, VNUM);
  const formattedDetails = await utils.formatAppVersions(rowDetails);

  if (!formattedDetails || !formattedDetails[0])
    throw new Error("DATA_NOT_FOUND");

  return formattedDetails[0];
}

/**
 * GET /versions?APPCOD=... — historique complet des versions d'une
 * application (plus récente d'abord), avec leurs changements.
 */
export async function getAppVersions(req) {
  const { APPCOD } = v.appVersionsQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const [rows, { rows: docRows, appDocLinks }] = await Promise.all([
    services.getAppVersions(APPCOD),
    services.getAppVersionDocuments([APPCOD]),
  ]);

  // Modes opératoires : filtrés selon le statut du token (tous pour
  // users-manager), avec repli sur la version antérieure puis sur l'ancien
  // lien de l'application (cf. utils.attachVersionDocuments).
  return utils.attachVersionDocuments(
    utils.formatAppVersions(rows, "VID"),
    utils.groupVersionDocuments(docRows),
    appDocLinks.get(APPCOD),
    utils.getDocumentViewer(req?.payload, APPCOD),
  );
}

/* -------------------------------------------------------------------------- */
/*                                   POSTS                                    */
/* -------------------------------------------------------------------------- */

export async function upsertUser(req) {
  const {
    USRID,
    LSTNAM,
    FSTNAM,
    EMAIL,
    PHNNUM,
    USRACTV,
    ISEXT,
    POSID,
    GRPIDS,
    PERMISSIONS,
    SUBORDINATES,
    MAILCOPIES,
    ENTITYNAME,
  } = v.upsertUserSchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const postUSRID = req?.payload?.data?.id;

  // État avant enregistrement (externe ? mot de passe déjà défini ?) : sert à
  // décider s'il faut générer ou supprimer le mot de passe (PSWHSH).
  const previousCredentials = isCreation(USRID)
    ? null
    : await services.getUserCredentialState(USRID);

  if (ENTITYNAME) {
    await filesServices.deleteFileByEntity(ENTITYNAME, String(USRID));
  }

  const newUSRID = await services.upsertUser(
    USRID,
    LSTNAM,
    FSTNAM,
    EMAIL,
    PHNNUM,
    USRACTV,
    ISEXT,
    POSID,
    postUSRID,
  );

  const jsonGRPIDS = functionsUtils.parseToJSON(GRPIDS);
  const jsonPERMISSIONS = functionsUtils.parseToJSON(PERMISSIONS);
  const jsonSUBORDINATES = functionsUtils.parseToJSON(SUBORDINATES);
  const jsonMAILCOPIES = functionsUtils.parseToJSON(MAILCOPIES);

  if (jsonGRPIDS) {
    await services.delsertUserGroups(
      newUSRID,
      jsonGRPIDS.length > 0 ? JSON.stringify(jsonGRPIDS) : "",
    );
  }

  if (jsonPERMISSIONS) {
    await services.delsertUserPermissions(
      newUSRID,
      jsonPERMISSIONS.length > 0 ? jsonPERMISSIONS : [],
    );
  }

  if (jsonSUBORDINATES) {
    await services.delsertUserSubordinates(
      newUSRID,
      jsonSUBORDINATES.length > 0 ? JSON.stringify(jsonSUBORDINATES) : "",
    );
  }

  if (jsonMAILCOPIES) {
    await services.delsertUserMailCopies(
      newUSRID,
      jsonMAILCOPIES.length > 0 ? JSON.stringify(jsonMAILCOPIES) : "",
    );
  }

  const PASSWORD = await syncExternalUserPassword({
    USRID: newUSRID,
    ISEXT: Boolean(ISEXT),
    HASPSW: Boolean(previousCredentials?.HASPSW),
    EMAIL,
    FSTNAM,
    LSTNAM,
    postUSRID,
  });

  broadcastUsersManager(
    isCreation(USRID)
      ? "usersmanager.user.created"
      : "usersmanager.user.updated",
    { USRID: newUSRID },
  );

  const user = await services.getUserById(newUSRID);
  const formattedUser = await utils.formatUsers(user);

  // PASSWORD : ce qui a été fait sur le mot de passe externe (le front en
  // informe le gestionnaire) — jamais le mot de passe lui-même.
  return { ...formattedUser[0], PASSWORD };
}

const EXTERNAL_PASSWORD_LENGTH = 12;

/** Durée de validité d'un mot de passe temporaire (jours, défaut 7). */
function getTempPasswordDays() {
  const days = Number(process.env.EXTERNAL_TEMP_PASSWORD_DAYS);
  return Number.isFinite(days) && days > 0 ? days : 7;
}

/**
 * Lien du bouton du mail : page du front login où l'utilisateur externe
 * choisit son mot de passe, /login/password/:token (jeton signé, à usage
 * unique, cf. core/utils/passwordLink.utils.js).
 */
function getChangePasswordUrl(token) {
  const base = (
    process.env.EXTERNAL_PASSWORD_URL ||
    (process.env.DOMAIN ? `${process.env.DOMAIN.replace(/\/+$/, "")}/login/password` : "")
  ).replace(/\/+$/, "");
  return base ? `${base}/${encodeURIComponent(token)}` : "";
}

function formatParisDateTime(date) {
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    dateStyle: "long",
    timeStyle: "short",
  }).format(date);
}

/**
 * Génère un mot de passe TEMPORAIRE pour un utilisateur externe, l'envoie
 * par mail puis enregistre son hash (PSWTMP = 1, PSWEXP = maintenant +
 * EXTERNAL_TEMP_PASSWORD_DAYS). Le mail part AVANT l'enregistrement : si
 * l'envoi échoue, rien n'est modifié en base (l'ancien mot de passe, s'il y
 * en avait un, reste valable) et MAIL_FAILED est renvoyé.
 *
 * Hors production, le mail part vers BASE_RECIPIENT_EMAIL (même règle que le
 * module passwords).
 *
 * `reset` : réinitialisation demandée par un gestionnaire (libellés du mail).
 * Retourne { status: "GENERATED" | "MAIL_FAILED", email, expiresAt? }.
 */
async function issueTemporaryPassword({
  USRID,
  EMAIL,
  FSTNAM,
  LSTNAM,
  postUSRID,
  reset = false,
}) {
  const password = passwordUtils.generatePassword({
    length: EXTERNAL_PASSWORD_LENGTH,
  });
  const days = getTempPasswordDays();
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  // Hash calculé avant l'envoi : le lien du mail est lié à ce mot de passe
  // (il devient invalide dès que le mot de passe change).
  const hash = await passwordUtils.hashPassword(password);
  const token = createPasswordLinkToken({ USRID, PSWHSH: hash, expiresAt });

  const isProd = process.env.NODE_ENV === "production";
  const to = isProd ? EMAIL : process.env.BASE_RECIPIENT_EMAIL;
  const subject = reset
    ? "Réinitialisation de votre mot de passe UVCDR"
    : "Vos identifiants d'accès aux applications UVCDR";

  try {
    if (!to) throw new Error("MISSING_RECIPIENT");

    await services.sendExternalAccessMail({
      to,
      subject: isProd ? subject : `[DEV → ${EMAIL}] ${subject}`,
      data: {
        APP_NAME: "Applications UVCDR",
        TITLE: reset
          ? "Réinitialisation de votre mot de passe"
          : "Votre accès aux applications UVCDR",
        FULLNAME: [FSTNAM, LSTNAM].filter(Boolean).join(" "),
        MESSAGE: reset
          ? "Votre mot de passe d'accès aux applications de l'Union des Vignerons des Côtes du Rhône a été réinitialisé.\nVoici vos nouveaux identifiants de connexion :"
          : "Un compte vous a été ouvert sur les applications de l'Union des Vignerons des Côtes du Rhône.\nVoici vos identifiants de connexion :",
        NOTICES_HTML: renderNoticeList([
          {
            type: "warning",
            label: "Mot de passe temporaire",
            message: `Ce mot de passe ne permet pas encore d'accéder aux applications : vous devez d'abord choisir votre propre mot de passe avec le bouton ci-dessous (lien personnel, utilisable une seule fois). Le mot de passe et le lien expirent le ${formatParisDateTime(expiresAt)} (${days} jour${days > 1 ? "s" : ""}).`,
          },
        ]),
        LOGIN: EMAIL,
        TEMP_PASSWORD: password,
        ACTION_URL: getChangePasswordUrl(token),
        ACTION_LABEL: "Choisir mon mot de passe",
      },
    });
  } catch (err) {
    logger.error(
      `[USERSMANAGER] Envoi du mot de passe externe impossible (USRID=${USRID}) : ${err?.message ?? err}`,
    );
    return { status: "MAIL_FAILED", email: EMAIL };
  }

  await services.setUserPasswordHash(USRID, hash, postUSRID, { expiresAt });

  logger.info(
    `[USERSMANAGER] Mot de passe temporaire externe ${reset ? "réinitialisé" : "généré"} et envoyé (USRID=${USRID}).`,
  );
  return { status: "GENERATED", email: EMAIL, expiresAt: expiresAt.toISOString() };
}

/**
 * Mot de passe des utilisateurs externes (USERS.PSWHSH) — ils n'ont pas de
 * compte LDAP/AD et s'authentifient avec ce mot de passe :
 *   - externe sans mot de passe (création, passage interne → externe, ou
 *     ancien externe jamais équipé) : un mot de passe TEMPORAIRE est généré
 *     et envoyé par mail (cf. issueTemporaryPassword). Si l'envoi échoue,
 *     rien n'est enregistré et le prochain enregistrement retentera ;
 *   - interne avec un mot de passe (passage externe → interne) : le hash est
 *     supprimé (l'utilisateur se connecte de nouveau via l'AD).
 *
 * Retourne { status, email? } avec status parmi
 * "GENERATED" | "MAIL_FAILED" | "REMOVED" | "UNCHANGED".
 */
async function syncExternalUserPassword({
  USRID,
  ISEXT,
  HASPSW,
  EMAIL,
  FSTNAM,
  LSTNAM,
  postUSRID,
}) {
  if (!ISEXT) {
    if (!HASPSW) return { status: "UNCHANGED" };
    await services.setUserPasswordHash(USRID, null, postUSRID);
    logger.info(`[USERSMANAGER] Mot de passe externe supprimé (USRID=${USRID}).`);
    return { status: "REMOVED" };
  }

  if (HASPSW) return { status: "UNCHANGED" };

  return issueTemporaryPassword({ USRID, EMAIL, FSTNAM, LSTNAM, postUSRID });
}

/**
 * POST /password/reset { USRID } — réservé aux gestionnaires.
 * Envoie un nouveau mot de passe temporaire à un utilisateur externe actif ;
 * l'ancien reste valable si l'envoi du mail échoue (MAIL_FAILED).
 */
export async function resetExternalUserPassword(req) {
  assertManager(req);

  const { USRID } = v.resetExternalPasswordSchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const user = await services.getActiveExternalUser(USRID);
  if (!user) throw new Error("DATA_NOT_FOUND");

  const PASSWORD = await issueTemporaryPassword({
    USRID: user.USRID,
    EMAIL: user.EMAIL,
    FSTNAM: user.FSTNAM,
    LSTNAM: user.LSTNAM,
    postUSRID: req?.payload?.data?.id,
    reset: true,
  });

  return { USRID: user.USRID, PASSWORD };
}

export async function upsertService(req) {
  const { SRVID, SRVCOD, SRVNAM, SRVDES } = v.upsertServiceSchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const USRID = req?.payload?.data?.id;

  const serviceId = await services.upsertService(
    USRID,
    SRVID,
    SRVCOD,
    SRVNAM,
    SRVDES,
  );

  broadcastUsersManager(
    isCreation(SRVID)
      ? "usersmanager.service.created"
      : "usersmanager.service.updated",
    { SRVID: serviceId },
  );

  const servicesData = await services.getServicesAll(serviceId);
  if (servicesData.length === 0) throw new Error("DATA_NOT_FOUND");

  return servicesData[0];
}

export async function upsertPosition(req) {
  const { POSID, POSNAM, POSDES, POSCOD, POSLVL, SRVCOD } =
    v.upsertPositionSchema.parse(
      (await requestUtils.getRequestParams(req)).params,
    );

  const USRID = req?.payload?.data?.id;

  const positionId = await services.upsertPosition(
    USRID,
    POSID,
    POSNAM,
    POSDES,
    POSCOD,
    POSLVL,
    SRVCOD,
  );

  broadcastUsersManager(
    isCreation(POSID)
      ? "usersmanager.position.created"
      : "usersmanager.position.updated",
    { POSID: positionId },
  );

  const positions = await services.getPositions(positionId);
  if (positions.length === 0) throw new Error("DATA_NOT_FOUND");

  return positions[0];
}

export async function upsertGroup(req) {
  const { GRPID, GRPNAM, GRPDES, ACTIVE, GRPBAS, PERMISSIONS } =
    v.upsertGroupSchema.parse(
      (await requestUtils.getRequestParams(req)).params,
    );

  const USRID = req?.payload?.data?.id;

  const jsonPERMISSIONS = functionsUtils.parseToJSON(PERMISSIONS);

  const groupId = await services.upsertGroup(
    USRID,
    GRPID,
    GRPNAM,
    GRPDES,
    ACTIVE,
    GRPBAS,
  );

  await services.delsertGroupPermissions(groupId, jsonPERMISSIONS || []);

  broadcastUsersManager(
    isCreation(GRPID)
      ? "usersmanager.group.created"
      : "usersmanager.group.updated",
    { GRPID: groupId },
  );

  const groups = await services.getGroups(groupId);
  const groupsData = utils.formatGroupsPermissions(groups);

  if (groupsData.length === 0) throw new Error("DATA_NOT_FOUND");

  return groupsData[0];
}

export async function upsertApplication(req) {
  const {
    APPID,
    APPCOD,
    APPNAM,
    APPDES,
    LOGLNK,
    APPLNK,
    DOCLNK,
    IMGLNK,
    ACTIVE,
    APPTYP,
    MNTCE,
  } = v.upsertApplicationSchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const USRID = req?.payload?.data?.id;

  const applicationId = await services.upsertApplication(
    USRID,
    APPID,
    APPCOD,
    APPNAM,
    APPDES,
    LOGLNK,
    APPLNK,
    DOCLNK,
    IMGLNK,
    ACTIVE,
    // Absent : maintenance inchangée en modification, 0 en création.
    MNTCE ?? null,
    APPTYP,
  );

  broadcastUsersManager(
    isCreation(APPID)
      ? "usersmanager.application.created"
      : "usersmanager.application.updated",
    { APPID: applicationId },
  );

  const applications = await services.getApplications(applicationId);
  if (applications.length === 0) throw new Error("DATA_NOT_FOUND");

  return applications[0];
}

export async function setLastVersion(req) {
  const { VID, APPCOD, VNUM, RELEASEDTE, SUMMARY, CHANGES, DOCUMENTS } =
    v.lastVersionSchema.parse(
      (await requestUtils.getRequestParams(req)).params,
    );

  const USRID = req?.payload?.data?.id;
  if (!USRID) throw new Error("MISSING_PARAMETERS");

  const version = await services.insertAppVersion(
    USRID,
    APPCOD,
    VNUM,
    RELEASEDTE ?? null,
    SUMMARY ?? null,
    CHANGES ?? [],
    VID ?? null,
    DOCUMENTS ?? null,
  );

  if (!version) throw new Error("DATA_NOT_FOUND");

  broadcastUsersManager("usersmanager.version.updated", {
    VID: version.VID ?? VID ?? null,
    APPCOD,
  });

  return version;
}

export async function deleteAppVersion(req) {
  const { VID } = v.deleteAppVersionSchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  await services.deleteAppVersion(VID);

  broadcastUsersManager("usersmanager.version.deleted", { VID });

  return true;
}

export async function setLastVersionDetailsOpened(req) {
  const { VID } = v.lastVersionDetailsOpenedSchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const USRID = req?.payload?.data?.id;
  if (!USRID) throw new Error("MISSING_PARAMETERS");

  await services.setLastVersionDetailsOpened(USRID, VID);

  return true;
}

export async function patchServicePosition(req) {
  const { SRVCOD, POSID } = v.servicePositionPatchSchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const USRID = req?.payload?.data?.id;
  if (!USRID) throw new Error("MISSING_PARAMETERS");

  await services.patchServicePosition(SRVCOD, POSID, USRID);

  broadcastUsersManager("usersmanager.position.updated", { POSID });

  return true;
}

/* -------------------------------------------------------------------------- */
/*                                   THÈMES                                   */
/* -------------------------------------------------------------------------- */

// Thème appliqué quand l'utilisateur n'a rien choisi (ni pour l'application,
// ni par défaut).
export const FALLBACK_THEME = "light";

/**
 * Utilisateur dont on lit/écrit les thèmes. En impersonation (token simulé
 * issu de GET /auth/dev : devToken "true" + devEmail), c'est le vrai
 * utilisateur (le dev) qui prime, pas le compte simulé : le dev garde son
 * propre thème et ses modifications s'appliquent à ses préférences.
 */
async function getThemeOwnerId(req) {
  const devEmail =
    req?.payload?.devToken === "true" ? req?.payload?.devEmail : null;

  if (devEmail) {
    const [dev] = await utils.formatUsers(
      await services.getUserByEmail(devEmail),
    );
    if (dev?.USRID) return dev.USRID;
  }

  return req?.payload?.data?.id;
}

/**
 * GET /themes — préférences de l'utilisateur connecté (le dev en
 * impersonation, cf. getThemeOwnerId) : thème par défaut (DEFAULT,
 * FALLBACK_THEME si non défini) et thèmes spécifiques par application
 * (seules les applications personnalisées sont listées).
 */
export async function getThemes(req) {
  const USRID = await getThemeOwnerId(req);
  if (!USRID) throw new Error("MISSING_PARAMETERS");

  const rows = await services.getUserThemes(USRID);

  return {
    DEFAULT: rows.find((r) => r.APPID == null)?.THEME ?? FALLBACK_THEME,
    APPLICATIONS: rows
      .filter((r) => r.APPID != null)
      .map(({ APPID, APPCOD, THEME }) => ({ APPID, APPCOD, THEME })),
  };
}

/**
 * GET /theme?APPCOD=… — thème à appliquer par une application pour
 * l'utilisateur connecté : celui de l'application, sinon le thème par
 * défaut, sinon FALLBACK_THEME. SOURCE indique d'où vient la valeur.
 */
export async function getTheme(req) {
  const { APPCOD } = v.themeQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const { DEFAULT, APPLICATIONS } = await getThemes(req);
  const appTheme = APPCOD
    ? APPLICATIONS.find((a) => a.APPCOD === APPCOD)?.THEME
    : undefined;

  return {
    APPCOD: APPCOD ?? null,
    THEME: appTheme ?? DEFAULT,
    DEFAULT,
    SOURCE: appTheme ? "APPLICATION" : "DEFAULT",
  };
}

/**
 * POST /theme — enregistre une préférence de l'utilisateur connecté
 * (uniquement la sienne, quel que soit son niveau de permission). Sans
 * APPCOD : thème par défaut. Avec APPCOD et THEME null : l'application
 * repasse sur le thème par défaut. Renvoie l'état complet (cf. getThemes).
 */
export async function setTheme(req) {
  const { APPCOD, THEME } = v.setThemeSchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const USRID = await getThemeOwnerId(req);
  if (!USRID) throw new Error("MISSING_PARAMETERS");

  const done = await services.setUserTheme(
    USRID,
    APPCOD ?? null,
    THEME ?? null,
  );
  if (!done) throw new Error("DATA_NOT_FOUND");

  return getThemes(req);
}

/* ─────────────────────────────────────────────
   UNISSON (assistant IA) — conversations d'un utilisateur
   Lecture seule, réservée aux gestionnaires (DEV, SUPERADMIN, ADMIN).
───────────────────────────────────────────── */

/** GET /user/assistant/conversations?USRID[&SEARCH][&APPCOD] */
export async function getUserAssistantConversations(req) {
  assertManager(req);

  const { USRID, SEARCH, APPCOD } = v.userConversationsQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  return assistant.listUserConversations(USRID, {
    search: SEARCH || undefined,
    appcode: APPCOD || undefined,
  });
}

/**
 * GET /global/assistant/stats — usage d'Unisson, toutes applications
 * confondues, sur l'historique conservé (page Statistiques). Agrégats
 * uniquement, plus le titre des dernières conversations.
 */
export async function getAssistantStats(req) {
  assertManager(req);

  const stats = await assistant.getAssistantStats();
  const iso = (d) =>
    d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
  const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);

  return {
    retentionDays: getAiHistoryRetentionDays(),
    ...stats,
    totals: { ...stats.totals, FIRST_MESSAGE: iso(stats.totals.FIRST_MESSAGE) },
    daily: stats.daily.map((d) => ({ ...d, DAY: day(d.DAY) })),
    users: stats.users.map((u) => ({ ...u, LAST_ACTIVITY: iso(u.LAST_ACTIVITY) })),
    recent: stats.recent.map((c) => ({ ...c, UPDDAT: iso(c.UPDDAT) })),
  };
}

/**
 * GET /global/assistant/export?FROM&TO[&APPCODS] — messages et réponses
 * écartées par le garde-fou sur une période (module « Enrichir Unisson »).
 */
export async function getAssistantExport(req) {
  assertManager(req);

  const { FROM, TO, APPCODS } = v.assistantExportQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  const iso = (d) =>
    d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
  const data = await assistant.exportAssistantConversations({
    from: FROM,
    to: TO,
    appcodes: APPCODS,
  });

  return {
    from: FROM.toISOString(),
    to: TO.toISOString(),
    appcodes: APPCODS,
    retentionDays: getAiHistoryRetentionDays(),
    maxMessages: assistant.EXPORT_MAX_MESSAGES,
    truncated: data.truncated,
    messages: data.messages.map((m) => ({ ...m, CREDAT: iso(m.CREDAT) })),
    guards: data.guards.map((g) => ({ ...g, CREDAT: iso(g.CREDAT) })),
    knowledge: data.knowledge,
  };
}

/** GET /user/assistant/conversation?USRID&CONVID */
export async function getUserAssistantConversation(req) {
  assertManager(req);

  const { USRID, CONVID } = v.userConversationQuerySchema.parse(
    (await requestUtils.getRequestParams(req)).params,
  );

  return assistant.getUserConversation(USRID, CONVID);
}
