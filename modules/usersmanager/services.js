import sql from "mssql";
import { runQuery } from "../../core/utils/db.utils.js";
import { truncate } from "../../core/utils/functions.utils.js";
import { notifyActivityLogged } from "./activityRealtime.js";
import { logger } from "../../config/logger.config.js";
import { sendTemplatedMail } from "../../core/services/mail.service.js";

/**
 * Périmètre étendu par rapport à la version initiale de V1.1.0 : les écrans
 * d'admin RH de V1.0.0 (users CRUD, services, positions, groupes,
 * applications, permissions) sont désormais reconstruits ici.
 *
 * NB : chaque fonction utilise le helper runQuery() (core/utils/db.utils.js)
 * qui remplace le motif répété getDbConnexion → generateAutoKey →
 * getPreparedStatement → execute de V1.0.0 (cf. audit dette technique 4.2).
 *
 * getGeneralActivity/getUserActivity/postActivityStats interrogent la base
 * "generalactivity" (config/db/generalactivity.db.config.js) et alimentent/
 * lisent la table USERSACTIVITY : journalisation d'activité applicative,
 * consommée par core/middlewares/log.middleware.js et error.middleware.js
 * (liste des routes journalisées : core/config/activityLog.config.js).
 */

/* -------------------------------------------------------------------------- */
/*                                    GETS                                    */
/* -------------------------------------------------------------------------- */

export async function getUsers() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `EXEC sp_GetUsers_JSON`,
    errorIfEmpty: "USER_NOT_FOUND",
  });

  return result.recordset;
}

export async function getUserByEmail(EMAIL) {
  return (
    await runQuery({
      moduleUrl: import.meta.url,
      query: `EXEC sp_GetUsers_JSON @EMAIL = @EML`,
      inputs: { EML: { type: sql.NVarChar, value: EMAIL } },
      errorIfEmpty: "USER_NOT_FOUND",
    })
  ).recordset;
}

export async function getUserById(USRID) {
  return (
    await runQuery({
      moduleUrl: import.meta.url,
      query: `EXEC sp_GetUsers_JSON @USRID = @ID`,
      inputs: { ID: { type: sql.Int, value: USRID } },
      errorIfEmpty: "USER_NOT_FOUND",
    })
  ).recordset;
}

export async function getUserByPosCod(POSCOD) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `EXEC sp_GetUsers_JSON @POSCOD = @PSC`,
    inputs: { PSC: { type: sql.NVarChar, value: POSCOD } },
    errorIfEmpty: "USER_NOT_FOUND",
  });

  return result.recordset;
}

export async function getApplications(APPID = undefined) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: APPID
      ? `
    SELECT
      APPID, APPNAM, APPDES, LOGLNK, APPLNK, ACTIVE,
      CREDAT, UPDDAT, CREUSR, UPDUSR, DOCLNK, IMGLNK, APPCOD, MNTCE, APPTYP
    FROM APPLICATIONS
    WHERE APPID = @APPID
    `
      : `
    SELECT
      APPID, APPNAM, APPDES, LOGLNK, APPLNK, ACTIVE,
      CREDAT, UPDDAT, CREUSR, UPDUSR, DOCLNK, IMGLNK, APPCOD, MNTCE, APPTYP
    FROM APPLICATIONS
    `,
    inputs: { APPID: { type: sql.Int, value: APPID } },
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

/**
 * Codes des applications de type SERVICE (droits seulement, jamais listées
 * à l'accueil). Tableau vide si la colonne APPTYP n'existe pas encore
 * (script sql/APPLICATIONS_APPTYP_UNISSON.sql pas encore passé).
 */
export async function getServiceAppCodes() {
  try {
    const result = await runQuery({
      moduleUrl: import.meta.url,
      query: `SELECT APPCOD FROM APPLICATIONS WHERE APPTYP = 'SERVICE'`,
    });
    return (result?.recordset ?? []).map((r) => r.APPCOD);
  } catch (err) {
    logger.warn(
      `[usersmanager] Types d'application illisibles (APPTYP) : ${err?.message ?? err}`,
    );
    return [];
  }
}

export async function getApplicationCurrentVersion(APPCOD) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SELECT DISTINCT VNUM AS version
    FROM V_App_Last_Version_Details
    WHERE APPCOD = @APPCOD
    ORDER BY VNUM DESC
    `,
    inputs: { APPCOD: { type: sql.NVarChar, value: APPCOD } },
  });

  return result.recordset;
}

/**
 * Ne fait aucun accès BDD : dérive, à partir des permissions déjà chargées
 * de l'utilisateur, la meilleure (plus haut niveau) permission par
 * application. Porté tel quel depuis V1.0.0.
 */
/**
 * Applications de l'accueil (portail, « Changer d'application ») : celles
 * sur lesquelles l'utilisateur a un droit, hors `excludeAppCodes` (services).
 */
export async function getHomeApplications(user, excludeAppCodes = []) {
  if (!user) throw new Error("USER_NOT_FOUND");

  const excluded = new Set(excludeAppCodes);
  const permissions = (
    Array.isArray(user.PERMISSIONS) ? user.PERMISSIONS : []
  ).filter((perm) => !excluded.has(perm.APPCOD));

  const appMap = new Map();

  for (const perm of permissions) {
    const appCode = perm.APPCOD ?? perm.APPID ?? perm.APPNAME;
    if (!appCode) continue;

    const levelRaw = perm.PRMLVL ?? perm.PERMISSION?.PRMLVL;
    const level = Number(levelRaw);

    if (!Number.isFinite(level) || level <= 0) continue;

    const existing = appMap.get(appCode);
    const existingLevel = Number(
      existing?.PRMLVL ?? existing?.PERMISSION?.PRMLVL,
    );

    if (!existing || level < existingLevel) {
      appMap.set(appCode, perm);
    }
  }

  return Array.from(appMap.values()).sort((a, b) => {
    const A = (a.APPCOD ?? "").toString();
    const B = (b.APPCOD ?? "").toString();
    return A.localeCompare(B);
  });
}

/*
 * Journal d'activité : les deux sources sont lues DIRECTEMENT (et non via la
 * vue GLOBALACTIVITY) pour que chaque branche profite de ses propres index
 * (USERSACTIVITY.CREDAT / LOGINHISTORY.LOGIN_DATE, cf.
 * sql/GLOBALACTIVITY_DEVEMAIL_PERF.sql) : chaque branche ne remonte que ses
 * TOP (@LIMIT) lignes les plus récentes, déjà filtrées, avant la fusion —
 * au lieu de trier l'union complète des deux tables.
 *
 * PARAMS (nvarchar(max), ~2 Ko en moyenne, jusqu'à 25 Ko) n'est PAS renvoyé
 * dans la liste : seul HAS_PARAMS l'est, le contenu est chargé à la demande
 * via getActivityParams (≈ 9 Mo économisés sur 5000 lignes).
 */
const ACTIVITY_BRANCH_COLUMNS = `
    ID AS LOG_ID,
    CREDAT AS EVENT_DATE,
    USEREMAIL AS EMAIL,
    DEVEMAIL,
    SUCCESS,
    METHOD,
    ROUTE,
    COMMENT,
    IPADRESS,
    DURATIONMS,
    APPCOD,
    'ACTIVITY' AS SOURCE`;

const LOGIN_BRANCH_COLUMNS = `
    LOGID AS LOG_ID,
    LOGIN_DATE AS EVENT_DATE,
    EMAIL,
    DEVEMAIL,
    SUCCESS,
    CAST(NULL AS varchar(10)) AS METHOD,
    CAST(NULL AS nvarchar(300)) AS ROUTE,
    CAST(NULL AS nvarchar(300)) AS COMMENT,
    CAST(NULL AS varchar(45)) AS IPADRESS,
    CAST(NULL AS int) AS DURATIONMS,
    APPCOD,
    -- Connexion "en tant que" (impersonation dev) : source dédiée LOGINDEV
    CASE WHEN DEVEMAIL IS NOT NULL THEN 'LOGINDEV' ELSE 'LOGIN' END AS SOURCE`;

const whereClause = (conditions) =>
  conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

/**
 * @param {object} [filters]
 * @param {Date}    [filters.from]     - borne basse (incluse) sur la date
 * @param {Date}    [filters.to]       - borne haute (incluse) sur la date
 * @param {string}  [filters.email]    - compte concerné (USEREMAIL / EMAIL)
 * @param {string}  [filters.devEmail] - dev aux commandes (impersonation)
 * @param {boolean} [filters.devOnly]  - uniquement les lignes avec DEVEMAIL
 * @param {"ACTIVITY"|"LOGIN"|"LOGINDEV"} [filters.source] - une seule des
 *   deux sources (LOGINDEV = connexions avec DEVEMAIL uniquement)
 * @param {number}  [filters.limit=5000] - nombre max de lignes renvoyées
 */
export async function getGeneralActivity({
  from,
  to,
  email,
  devEmail,
  devOnly = false,
  source,
  limit = 5000,
} = {}) {
  const inputs = { LIMIT: { type: sql.Int, value: limit } };
  const activityWhere = [];
  const loginWhere = [];

  if (from) {
    inputs.FROM = { type: sql.DateTime2, value: from };
    activityWhere.push("CREDAT >= @FROM");
    loginWhere.push("LOGIN_DATE >= @FROM");
  }
  if (to) {
    inputs.TO = { type: sql.DateTime2, value: to };
    activityWhere.push("CREDAT <= @TO");
    loginWhere.push("LOGIN_DATE <= @TO");
  }
  if (email) {
    inputs.EMAIL = { type: sql.NVarChar(320), value: email };
    activityWhere.push("USEREMAIL = @EMAIL");
    loginWhere.push("EMAIL = @EMAIL");
  }
  if (devEmail) {
    inputs.DEVEMAIL = { type: sql.NVarChar(320), value: devEmail };
    activityWhere.push("DEVEMAIL = @DEVEMAIL");
    loginWhere.push("DEVEMAIL = @DEVEMAIL");
  } else if (devOnly) {
    activityWhere.push("DEVEMAIL IS NOT NULL");
    loginWhere.push("DEVEMAIL IS NOT NULL");
  }
  // LOGINDEV = connexions faites "en tant que" uniquement (LOGIN = toutes)
  if (source === "LOGINDEV" && !devEmail && !devOnly) {
    loginWhere.push("DEVEMAIL IS NOT NULL");
  }

  const isLoginSource = source === "LOGIN" || source === "LOGINDEV";
  const branches = [];

  if (!isLoginSource) {
    branches.push(`SELECT * FROM (
      SELECT TOP (@LIMIT) ${ACTIVITY_BRANCH_COLUMNS},
        CAST(CASE WHEN PARAMS IS NULL OR DATALENGTH(PARAMS) = 0 THEN 0 ELSE 1 END AS bit) AS HAS_PARAMS
      FROM [GENERALACTIVITY].[dbo].[USERSACTIVITY]
      ${whereClause(activityWhere)}
      ORDER BY CREDAT DESC
    ) AS ua`);
  }

  if (source !== "ACTIVITY") {
    branches.push(`SELECT * FROM (
      SELECT TOP (@LIMIT) ${LOGIN_BRANCH_COLUMNS},
        CAST(0 AS bit) AS HAS_PARAMS
      FROM [USERSMANAGER].[dbo].[LOGINHISTORY]
      ${whereClause(loginWhere)}
      ORDER BY LOGIN_DATE DESC
    ) AS lh`);
  }

  const result = await runQuery({
    moduleUrl: import.meta.url,
    dbConnectionName: "generalactivity",
    query: `SELECT TOP (@LIMIT) * FROM (
      ${branches.join("\n      UNION ALL\n      ")}
    ) AS t
    ORDER BY EVENT_DATE DESC`,
    inputs,
  });

  return result.recordset;
}

/*
 * Statistiques d'activité (page Statistiques, onglet "Activité") : tout est
 * agrégé côté SQL (quelques centaines de lignes au plus renvoyées), jamais
 * les logs bruts.
 *
 * ⚠️ CREDAT / LOGIN_DATE sont remplis par SYSDATETIME() sur un serveur à
 * l'heure de Paris : ce sont des heures LOCALES, pas UTC. Les regroupements
 * par jour / heure se font donc tels quels, et les bornes de période sont
 * converties en heure murale de Paris (toParisWallClock).
 */
const PARIS = (col) => col;

/**
 * Date JS → même instant exprimé en heure murale de Paris, portée par les
 * champs UTC (forme attendue par mssql pour comparer à une colonne locale).
 */
export function toParisWallClock(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Paris",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return new Date(
    Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second),
      date.getMilliseconds(),
    ),
  );
}

const STATS_TOP = 15;

export async function getActivityStats({ from, to }) {
  const inputs = {
    FROM: { type: sql.DateTime2, value: toParisWallClock(from) },
    TO: { type: sql.DateTime2, value: toParisWallClock(to) },
  };
  const UA = `[GENERALACTIVITY].[dbo].[USERSACTIVITY]`;
  const LH = `[USERSMANAGER].[dbo].[LOGINHISTORY]`;
  const UA_WHERE = `CREDAT >= @FROM AND CREDAT <= @TO`;
  const LH_WHERE = `LOGIN_DATE >= @FROM AND LOGIN_DATE <= @TO`;

  const q = (query) =>
    runQuery({
      moduleUrl: import.meta.url,
      dbConnectionName: "generalactivity",
      query,
      inputs,
    }).then((r) => r.recordset);

  const [
    totals,
    daily,
    byHour,
    byApp,
    topUsers,
    topActions,
    failedLogins,
    byDev,
    lastLogins,
  ] = await Promise.all([
    q(`SELECT
        (SELECT COUNT(*) FROM ${UA} WHERE ${UA_WHERE}) AS ACTIONS,
        (SELECT COUNT(*) FROM ${UA} WHERE ${UA_WHERE} AND SUCCESS = 0) AS ACTIONS_FAILED,
        (SELECT COUNT(*) FROM ${UA} WHERE ${UA_WHERE} AND DEVEMAIL IS NOT NULL) AS ACTIONS_DEV,
        (SELECT AVG(CAST(DURATIONMS AS float)) FROM ${UA} WHERE ${UA_WHERE}) AS AVG_DURATIONMS,
        (SELECT COUNT(*) FROM ${LH} WHERE ${LH_WHERE}) AS LOGINS,
        (SELECT COUNT(*) FROM ${LH} WHERE ${LH_WHERE} AND SUCCESS = 0) AS LOGINS_FAILED,
        (SELECT COUNT(DISTINCT EMAIL) FROM (
            SELECT USEREMAIL AS EMAIL FROM ${UA} WHERE ${UA_WHERE}
            UNION ALL
            SELECT EMAIL FROM ${LH} WHERE ${LH_WHERE} AND SUCCESS = 1
        ) u WHERE EMAIL IS NOT NULL AND EMAIL <> '') AS ACTIVE_USERS`),

    q(`SELECT DAY, SUM(ACTIONS) AS ACTIONS, SUM(LOGINS) AS LOGINS, SUM(FAILED) AS FAILED
       FROM (
         SELECT CAST(${PARIS("CREDAT")} AS date) AS DAY, 1 AS ACTIONS, 0 AS LOGINS,
                CASE WHEN SUCCESS = 0 THEN 1 ELSE 0 END AS FAILED
         FROM ${UA} WHERE ${UA_WHERE}
         UNION ALL
         SELECT CAST(${PARIS("LOGIN_DATE")} AS date), 0, 1,
                CASE WHEN SUCCESS = 0 THEN 1 ELSE 0 END
         FROM ${LH} WHERE ${LH_WHERE}
       ) t
       GROUP BY DAY ORDER BY DAY`),

    q(`SELECT HOUR, SUM(ACTIONS) AS ACTIONS, SUM(LOGINS) AS LOGINS
       FROM (
         SELECT DATEPART(hour, ${PARIS("CREDAT")}) AS HOUR, 1 AS ACTIONS, 0 AS LOGINS
         FROM ${UA} WHERE ${UA_WHERE}
         UNION ALL
         SELECT DATEPART(hour, ${PARIS("LOGIN_DATE")}), 0, 1
         FROM ${LH} WHERE ${LH_WHERE}
       ) t
       GROUP BY HOUR ORDER BY HOUR`),

    q(`SELECT APPCOD, SUM(ACTIONS) AS ACTIONS, SUM(LOGINS) AS LOGINS,
              COUNT(DISTINCT EMAIL) AS USERS
       FROM (
         SELECT ISNULL(NULLIF(APPCOD, ''), '—') AS APPCOD, USEREMAIL AS EMAIL, 1 AS ACTIONS, 0 AS LOGINS
         FROM ${UA} WHERE ${UA_WHERE}
         UNION ALL
         SELECT ISNULL(NULLIF(APPCOD, ''), '—'), EMAIL, 0, 1
         FROM ${LH} WHERE ${LH_WHERE} AND SUCCESS = 1
       ) t
       GROUP BY APPCOD ORDER BY SUM(ACTIONS) + SUM(LOGINS) DESC`),

    q(`SELECT TOP (${STATS_TOP}) EMAIL, SUM(ACTIONS) AS ACTIONS, SUM(LOGINS) AS LOGINS,
              SUM(FAILED) AS FAILED, MAX(EVENT_DATE) AS LAST_EVENT
       FROM (
         SELECT USEREMAIL AS EMAIL, 1 AS ACTIONS, 0 AS LOGINS,
                CASE WHEN SUCCESS = 0 THEN 1 ELSE 0 END AS FAILED, CREDAT AS EVENT_DATE
         FROM ${UA} WHERE ${UA_WHERE}
         UNION ALL
         SELECT EMAIL, 0, 1, CASE WHEN SUCCESS = 0 THEN 1 ELSE 0 END, LOGIN_DATE
         FROM ${LH} WHERE ${LH_WHERE}
       ) t
       WHERE EMAIL IS NOT NULL AND EMAIL <> ''
       GROUP BY EMAIL ORDER BY SUM(ACTIONS) + SUM(LOGINS) DESC`),

    q(`SELECT TOP (${STATS_TOP})
              ISNULL(NULLIF(COMMENT, ''), ROUTE) AS LABEL, MAX(APPCOD) AS APPCOD,
              COUNT(*) AS COUNT, SUM(CASE WHEN SUCCESS = 0 THEN 1 ELSE 0 END) AS FAILED,
              AVG(CAST(DURATIONMS AS float)) AS AVG_DURATIONMS
       FROM ${UA} WHERE ${UA_WHERE}
       GROUP BY ISNULL(NULLIF(COMMENT, ''), ROUTE)
       ORDER BY COUNT(*) DESC`),

    q(`SELECT TOP (${STATS_TOP}) EMAIL, COUNT(*) AS COUNT, MAX(LOGIN_DATE) AS LAST_EVENT
       FROM ${LH} WHERE ${LH_WHERE} AND SUCCESS = 0
       GROUP BY EMAIL ORDER BY COUNT(*) DESC`),

    q(`SELECT DEVEMAIL, SUM(ACTIONS) AS ACTIONS, SUM(LOGINS) AS LOGINS,
              COUNT(DISTINCT EMAIL) AS USERS
       FROM (
         SELECT DEVEMAIL, USEREMAIL AS EMAIL, 1 AS ACTIONS, 0 AS LOGINS
         FROM ${UA} WHERE ${UA_WHERE} AND DEVEMAIL IS NOT NULL
         UNION ALL
         SELECT DEVEMAIL, EMAIL, 0, 1
         FROM ${LH} WHERE ${LH_WHERE} AND DEVEMAIL IS NOT NULL
       ) t
       GROUP BY DEVEMAIL ORDER BY SUM(ACTIONS) + SUM(LOGINS) DESC`),

    // Dernière connexion réussie de chaque compte, TOUT historique confondu
    // (indépendant de la période) : permet de repérer les comptes actifs
    // jamais / plus connectés.
    q(`SELECT EMAIL, MAX(LOGIN_DATE) AS LAST_LOGIN
       FROM ${LH} WHERE SUCCESS = 1 AND EMAIL IS NOT NULL
       GROUP BY EMAIL`),
  ]);

  return {
    totals: totals[0] ?? {},
    daily,
    byHour,
    byApp,
    topUsers,
    topActions,
    failedLogins,
    byDev,
    lastLogins,
  };
}

/**
 * Événements derrière un point des graphiques de la page Statistiques
 * (activité par jour / mois, répartition horaire). Ouvert aux gestionnaires :
 * ni IP, ni méthode, ni PARAMS — seulement le libellé déjà exposé par
 * "Actions les plus fréquentes" (COMMENT, sinon ROUTE).
 *
 * Mêmes conventions que getActivityStats : colonnes en heure locale de
 * Paris, bornes converties par toParisWallClock.
 *
 * @param {object} filters
 * @param {Date}   filters.from
 * @param {Date}   filters.to
 * @param {number} [filters.hour] - 0–23, heure locale de l'événement
 * @param {"ACTIONS"|"LOGINS"|"FAILED"} [filters.kind] - une seule série
 * @param {number} [filters.limit=1000]
 * @returns {Promise<{ total: number, rows: object[] }>}
 */
export async function getActivityDetails({ from, to, hour, kind, limit = 1000 }) {
  const inputs = {
    FROM: { type: sql.DateTime2, value: toParisWallClock(from) },
    TO: { type: sql.DateTime2, value: toParisWallClock(to) },
    LIMIT: { type: sql.Int, value: limit },
  };
  const uaWhere = ["CREDAT >= @FROM", "CREDAT <= @TO"];
  const lhWhere = ["LOGIN_DATE >= @FROM", "LOGIN_DATE <= @TO"];

  if (hour !== undefined) {
    inputs.HOUR = { type: sql.Int, value: hour };
    uaWhere.push("DATEPART(hour, CREDAT) = @HOUR");
    lhWhere.push("DATEPART(hour, LOGIN_DATE) = @HOUR");
  }
  if (kind === "FAILED") {
    uaWhere.push("SUCCESS = 0");
    lhWhere.push("SUCCESS = 0");
  }

  const withUA = kind !== "LOGINS";
  const withLH = kind !== "ACTIONS";
  const UA = `[GENERALACTIVITY].[dbo].[USERSACTIVITY]`;
  const LH = `[USERSMANAGER].[dbo].[LOGINHISTORY]`;

  const branches = [];
  const counts = [];
  if (withUA) {
    branches.push(`SELECT * FROM (
      SELECT TOP (@LIMIT)
        ID AS LOG_ID, CREDAT AS EVENT_DATE, USEREMAIL AS EMAIL, DEVEMAIL, SUCCESS,
        ISNULL(NULLIF(COMMENT, ''), ROUTE) AS LABEL, APPCOD, DURATIONMS,
        'ACTIVITY' AS SOURCE
      FROM ${UA} WHERE ${uaWhere.join(" AND ")}
      ORDER BY CREDAT DESC
    ) AS ua`);
    counts.push(`(SELECT COUNT(*) FROM ${UA} WHERE ${uaWhere.join(" AND ")})`);
  }
  if (withLH) {
    branches.push(`SELECT * FROM (
      SELECT TOP (@LIMIT)
        LOGID AS LOG_ID, LOGIN_DATE AS EVENT_DATE, EMAIL, DEVEMAIL, SUCCESS,
        CAST(NULL AS nvarchar(300)) AS LABEL, APPCOD, CAST(NULL AS int) AS DURATIONMS,
        CASE WHEN DEVEMAIL IS NOT NULL THEN 'LOGINDEV' ELSE 'LOGIN' END AS SOURCE
      FROM ${LH} WHERE ${lhWhere.join(" AND ")}
      ORDER BY LOGIN_DATE DESC
    ) AS lh`);
    counts.push(`(SELECT COUNT(*) FROM ${LH} WHERE ${lhWhere.join(" AND ")})`);
  }

  const run = (query) =>
    runQuery({
      moduleUrl: import.meta.url,
      dbConnectionName: "generalactivity",
      query,
      inputs,
    }).then((r) => r.recordset);

  const [rows, total] = await Promise.all([
    run(`SELECT TOP (@LIMIT) * FROM (
      ${branches.join("\n      UNION ALL\n      ")}
    ) AS t
    ORDER BY EVENT_DATE DESC`),
    run(`SELECT ${counts.join(" + ")} AS TOTAL`),
  ]);

  return { total: total[0]?.TOTAL ?? rows.length, rows };
}

/** PARAMS d'une ligne de USERSACTIVITY (chargé à la demande par le journal). */
export async function getActivityParams(LOG_ID) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    dbConnectionName: "generalactivity",
    query: `SELECT ID AS LOG_ID, PARAMS FROM [GENERALACTIVITY].[dbo].[USERSACTIVITY] WHERE ID = @LOG_ID`,
    inputs: { LOG_ID: { type: sql.BigInt, value: LOG_ID } },
  });

  return result.recordset[0] ?? null;
}

/**
 * Dernier événement d'un utilisateur (fiche utilisateur). TOP 1 par branche
 * (seek sur les index EMAIL + date) au lieu d'un ROW_NUMBER() sur toute la
 * vue GLOBALACTIVITY.
 */
export async function getUserActivity(EMAIL, SOURCE) {
  const activityBranch = `SELECT * FROM (
      SELECT TOP 1 ${ACTIVITY_BRANCH_COLUMNS}, PARAMS
      FROM [GENERALACTIVITY].[dbo].[USERSACTIVITY]
      WHERE USEREMAIL = @EMAIL
      ORDER BY CREDAT DESC
    ) AS ua`;
  const loginBranch = `SELECT * FROM (
      SELECT TOP 1 ${LOGIN_BRANCH_COLUMNS}, CAST(NULL AS nvarchar(max)) AS PARAMS
      FROM [USERSMANAGER].[dbo].[LOGINHISTORY]
      WHERE EMAIL = @EMAIL${SOURCE === "LOGINDEV" ? " AND DEVEMAIL IS NOT NULL" : ""}
      ORDER BY LOGIN_DATE DESC
    ) AS lh`;

  const branches =
    SOURCE === "ACTIVITY"
      ? [activityBranch]
      : SOURCE === "LOGIN" || SOURCE === "LOGINDEV"
        ? [loginBranch]
        : [activityBranch, loginBranch];

  const result = await runQuery({
    moduleUrl: import.meta.url,
    dbConnectionName: "generalactivity",
    query: `SELECT TOP 1 * FROM (
      ${branches.join("\n      UNION ALL\n      ")}
    ) AS t
    ORDER BY EVENT_DATE DESC`,
    inputs: {
      EMAIL: { type: sql.NVarChar(320), value: EMAIL },
    },
  });

  return result.recordset;
}

export async function getPermissions() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `SELECT PRMID, PRMNAM, PRMDES, PRMLVL, ISCRIT FROM PERMISSIONS`,
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function getPermission(PRMLVL) {
  return (
    await runQuery({
      moduleUrl: import.meta.url,
      query: `SELECT PRMID, PRMNAM, PRMDES, PRMLVL, ISCRIT FROM PERMISSIONS WHERE PRMLVL = @PRMLVL`,
      inputs: { PRMLVL: { type: sql.Int, value: PRMLVL } },
      errorIfEmpty: "DATA_NOT_FOUND",
    })
  ).recordset;
}

export async function getServices(SRVID = undefined) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: SRVID
      ? `
    SELECT POSID, POSNAM, POSDES, POSCOD, POSLVL, SRVID, SRVCOD, SRVNAM, SRVDES
    FROM V_PositionsServices
    WHERE SRVID = @SRVID
    `
      : `
    SELECT POSID, POSNAM, POSDES, POSCOD, POSLVL, SRVID, SRVCOD, SRVNAM, SRVDES
    FROM V_PositionsServices
    `,
    inputs: { SRVID: { type: sql.Int, value: SRVID } },
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function getServicesAll(SRVID = undefined) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: SRVID
      ? `
    SELECT p.POSID, p.POSNAM, p.POSDES, p.POSCOD, p.POSLVL, s.SRVCOD, s.SRVID, s.SRVNAM, s.SRVDES
    FROM dbo.SERVICES AS s
    LEFT OUTER JOIN dbo.POSITIONS AS p ON p.SRVCOD = s.SRVCOD
    WHERE s.SRVID = @SRVID
    `
      : `
    SELECT p.POSID, p.POSNAM, p.POSDES, p.POSCOD, p.POSLVL, s.SRVCOD, s.SRVID, s.SRVNAM, s.SRVDES
    FROM dbo.SERVICES AS s
    LEFT OUTER JOIN dbo.POSITIONS AS p ON p.SRVCOD = s.SRVCOD
    `,
    inputs: { SRVID: { type: sql.Int, value: SRVID } },
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function getPositions(POSID = undefined) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: POSID
      ? `SELECT POSID, POSNAM, POSDES, POSCOD, POSLVL FROM POSITIONS WHERE POSID = @POSID`
      : `SELECT POSID, POSNAM, POSDES, POSCOD, POSLVL FROM POSITIONS`,
    inputs: { POSID: { type: sql.Int, value: POSID } },
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function getGroups(GRPID = undefined) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: GRPID
      ? `
    SELECT GRPID, GRPNAM, GRPDES, GRPACTV, GRPBAS, APPID, APPCOD, APPNAM, APPDES,
           IMGLNK, LOGLNK, DOCLNK, APPLNK, APPACTV, PRMID, PRMNAM, PRMDES, PRMLVL, ISCRIT
    FROM V_GroupsPermission
    WHERE GRPID = @GRPID
    `
      : `
    SELECT GRPID, GRPNAM, GRPDES, GRPACTV, GRPBAS, APPID, APPCOD, APPNAM, APPDES,
           IMGLNK, LOGLNK, DOCLNK, APPLNK, APPACTV, PRMID, PRMNAM, PRMDES, PRMLVL, ISCRIT
    FROM V_GroupsPermission
    `,
    inputs: { GRPID: { type: sql.Int, value: GRPID } },
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function getLastVersionDetails(USRID, APPCOD) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    DECLARE @USRID_VAL INT = @USRID;
    DECLARE @APPCOD_VAL NVARCHAR(20) = @APPCOD;

    SELECT TOP (1000)
          d.[VID], d.[APPCOD], d.[VNUM], d.[RELEASEDTE], d.[SUMMARY],
          d.[CREUSR_ID], d.[CREUSR_LNAME], d.[CREUSR_FNAME], d.[CREUSR_EMAIL],
          d.[CID], d.[CTYPE], d.[CTITLE], d.[CDESC], n.[UID],
          CASE WHEN n.UID IS NULL THEN 0 ELSE 1 END AS ISVIEW
    FROM dbo.V_App_Last_Version_Details AS d
    LEFT JOIN USERAPPNOTIF AS n
        ON n.VID = d.VID
       AND n.UID = @USRID_VAL
    WHERE d.APPCOD = @APPCOD_VAL;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      APPCOD: { type: sql.NVarChar, value: APPCOD },
    },
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

/**
 * Trace d'audit des tentatives de connexion (table LOGINHISTORY côté
 * USERSMANAGER). Complémentaire de la journalisation complète d'activité
 * (postActivityStats, ci-dessous, table USERSACTIVITY côté
 * "generalactivity") : postLoginStats ne trace que les tentatives d'auth,
 * postActivityStats trace les requêtes métier listées dans
 * core/config/activityLog.config.js.
 */
export async function postLoginStats(success, EMAIL, APPCOD, DEVEMAIL = null) {
  const inputs = {
    SUCCESS: { type: sql.Bit, value: success },
    EMAIL: { type: sql.NVarChar, value: EMAIL },
    APPCOD: { type: sql.NVarChar, value: APPCOD },
  };

  // DEVEMAIL (connexion "en tant que", cf. loginAppMiddleware) n'est inséré
  // que s'il est renseigné : les connexions normales restent tracées même si
  // la colonne LOGINHISTORY.DEVEMAIL n'existe pas encore
  // (sql/GLOBALACTIVITY_DEVEMAIL_PERF.sql).
  if (DEVEMAIL) {
    inputs.DEVEMAIL = {
      type: sql.NVarChar(320),
      value: truncate(DEVEMAIL, 320),
    };
  }

  await runQuery({
    moduleUrl: import.meta.url,
    query: DEVEMAIL
      ? `INSERT INTO LOGINHISTORY (SUCCESS, EMAIL, APPCOD, DEVEMAIL) VALUES (@SUCCESS, @EMAIL, @APPCOD, @DEVEMAIL)`
      : `INSERT INTO LOGINHISTORY (SUCCESS, EMAIL, APPCOD) VALUES (@SUCCESS, @EMAIL, @APPCOD)`,
    inputs,
  });

  // Temps réel : journal d'activité (cf. activityRealtime.js).
  notifyActivityLogged(DEVEMAIL ? "LOGINDEV" : "LOGIN");

  return true;
}

export async function postActivityStats(
  METHOD,
  ROUTE,
  COMMENT,
  APPCOD,
  USEREMAIL,
  IPADRESS,
  DURATIONMS,
  PARAMS,
  SUCCESS,
  DEVEMAIL = null,
) {
  await runQuery({
    moduleUrl: import.meta.url,
    dbConnectionName: "generalactivity",
    query: `
    INSERT INTO USERSACTIVITY
    (
      METHOD,
      ROUTE,
      COMMENT,
      APPCOD,
      USEREMAIL,
      IPADRESS,
      DURATIONMS,
      PARAMS,
      SUCCESS,
      DEVEMAIL
    )
    VALUES
    (
      @METHOD,
      @ROUTE,
      @COMMENT,
      @APPCOD,
      @USEREMAIL,
      @IPADRESS,
      @DURATIONMS,
      @PARAMS,
      @SUCCESS,
      @DEVEMAIL
    )
    `,
    // truncate() protège contre un "String or binary data would be
    // truncated" si un appelant transmet une valeur plus longue que la
    // colonne (ex: COMMENT/ROUTE personnalisés, email inhabituellement
    // long) — cf. audit : postActivityStats est appelé en fire-and-forget
    // (log.middleware.js/error.middleware.js), une erreur ici ne doit
    // jamais faire échouer une requête HTTP par ailleurs valide.
    inputs: {
      METHOD: { type: sql.VarChar(10), value: truncate(METHOD, 10) },
      ROUTE: { type: sql.NVarChar(300), value: truncate(ROUTE, 300) },
      COMMENT: { type: sql.NVarChar(300), value: truncate(COMMENT, 300) },
      APPCOD: { type: sql.NVarChar(20), value: truncate(APPCOD, 20) },
      USEREMAIL: { type: sql.NVarChar(320), value: truncate(USEREMAIL, 320) },
      IPADRESS: { type: sql.VarChar(45), value: truncate(IPADRESS, 45) },
      DURATIONMS: { type: sql.Int, value: DURATIONMS },
      PARAMS: { type: sql.NVarChar(sql.MAX), value: PARAMS },
      SUCCESS: { type: sql.Bit, value: SUCCESS },
      // Email du dev connecté "en tant que" USEREMAIL (impersonation) ;
      // NULL pour une connexion normale.
      DEVEMAIL: { type: sql.NVarChar(320), value: truncate(DEVEMAIL, 320) },
    },
  });

  // Temps réel : journal d'activité (cf. activityRealtime.js).
  notifyActivityLogged("ACTIVITY");

  return true;
}

/* -------------------------------------------------------------------------- */
/*                                   POSTS                                    */
/* -------------------------------------------------------------------------- */

export async function upsertUser(
  USRID,
  LSTNAM,
  FSTNAM,
  EMAIL,
  PHNNUM,
  USRACTV,
  ISEXT,
  POSID,
  postUSRID,
) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;

    DECLARE @Result TABLE (USRID INT);

    UPDATE U
      SET U.LSTNAM = @LSTNAM,
          U.FSTNAM = @FSTNAM,
          U.EMAIL  = @EMAIL,
          U.PHNNUM = @PHNNUM,
          U.ACTIVE = @USRACTV,
          U.ISEXT  = @ISEXT,
          U.POSID  = @POSID,
          U.UPDDAT = SYSDATETIME(),
          U.UPDUSR = @postUSRID
    OUTPUT INSERTED.USRID INTO @Result
    FROM USERS AS U
    WHERE U.USRID = @USRID;

    IF @@ROWCOUNT = 0
    BEGIN
      INSERT INTO USERS
      ([LSTNAM],[FSTNAM],[EMAIL],[PHNNUM],[POSID],[ISEXT],[ACTIVE],[CREDAT],[UPDDAT],[CREUSR],[UPDUSR])
      OUTPUT INSERTED.USRID INTO @Result
      VALUES
      (@LSTNAM, @FSTNAM, @EMAIL, @PHNNUM, @POSID, @ISEXT, @USRACTV, SYSDATETIME(), SYSDATETIME(), @postUSRID, @postUSRID);
    END;

    SELECT USRID FROM @Result;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      LSTNAM: { type: sql.NVarChar(255), value: LSTNAM },
      FSTNAM: { type: sql.NVarChar(255), value: FSTNAM },
      EMAIL: { type: sql.NVarChar(255), value: EMAIL },
      PHNNUM: { type: sql.NVarChar(255), value: PHNNUM },
      USRACTV: { type: sql.Bit, value: USRACTV },
      ISEXT: { type: sql.Bit, value: ISEXT },
      POSID: { type: sql.Int, value: POSID },
      postUSRID: { type: sql.Int, value: postUSRID },
    },
  });

  return result?.recordset?.[0]?.USRID;
}

/* -------------------------------------------------------------------------- */
/*                 MOT DE PASSE DES UTILISATEURS EXTERNES (PSWHSH)             */
/* -------------------------------------------------------------------------- */

/**
 * État « externe » d'un utilisateur existant : ISEXT et présence d'un hash
 * de mot de passe (USERS.PSWHSH). Le hash lui-même n'est jamais relu ici.
 * `null` si l'utilisateur n'existe pas.
 */
export async function getUserCredentialState(USRID) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SELECT
      CAST(ISNULL(U.ISEXT, 0) AS BIT) AS ISEXT,
      CAST(CASE WHEN U.PSWHSH IS NULL OR U.PSWHSH = '' THEN 0 ELSE 1 END AS BIT) AS HASPSW
    FROM USERS AS U
    WHERE U.USRID = @USRID
    `,
    inputs: { USRID: { type: sql.Int, value: USRID } },
  });

  const row = result?.recordset?.[0];
  return row ? { ISEXT: Boolean(row.ISEXT), HASPSW: Boolean(row.HASPSW) } : null;
}

/**
 * Hash du mot de passe d'un utilisateur externe actif, pour la connexion
 * (loginMiddleware) et le changement de mot de passe : `null` si l'email ne
 * correspond à aucun externe actif disposant d'un mot de passe — la
 * connexion passe alors par le LDAP. PSWTMP / PSWEXP : mot de passe
 * temporaire (généré par l'API) et sa date d'expiration.
 */
export async function getExternalUserPassword(EMAIL) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SELECT TOP 1
      U.USRID, U.PSWHSH,
      CAST(ISNULL(U.PSWTMP, 0) AS BIT) AS PSWTMP,
      U.PSWEXP
    FROM USERS AS U
    WHERE U.EMAIL = @EMAIL
      AND U.ISEXT = 1
      AND U.ACTIVE = 1
      AND U.PSWHSH IS NOT NULL
      AND U.PSWHSH <> ''
    `,
    inputs: { EMAIL: { type: sql.NVarChar(255), value: EMAIL } },
  });

  return result?.recordset?.[0] ?? null;
}

/**
 * Enregistre (hash Argon2id) ou supprime (`null`) le mot de passe d'un
 * utilisateur externe.
 *
 * `options.expiresAt` (Date) : mot de passe TEMPORAIRE généré par l'API
 * (PSWTMP = 1, expire à cette date). Sans lui : mot de passe choisi par
 * l'utilisateur (PSWTMP = 0, PSWEXP = NULL). `postUSRID` null = action de
 * l'utilisateur lui-même (UPDUSR = USRID).
 */
export async function setUserPasswordHash(
  USRID,
  PSWHSH,
  postUSRID,
  { expiresAt = null } = {},
) {
  const temporary = Boolean(PSWHSH && expiresAt);

  await runQuery({
    moduleUrl: import.meta.url,
    query: `
    UPDATE USERS
      SET PSWHSH = @PSWHSH,
          PSWTMP = @PSWTMP,
          PSWEXP = @PSWEXP,
          UPDDAT = SYSDATETIME(),
          UPDUSR = ISNULL(@postUSRID, @USRID)
    WHERE USRID = @USRID
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      PSWHSH: { type: sql.NVarChar(255), value: PSWHSH },
      PSWTMP: { type: sql.Bit, value: temporary },
      PSWEXP: { type: sql.DateTime, value: temporary ? expiresAt : null },
      postUSRID: { type: sql.Int, value: postUSRID ?? null },
    },
  });
}

/**
 * Utilisateur externe actif : réinitialisation depuis users-manager, et lien
 * de changement de mot de passe (/login/password/:token, qui compare
 * l'empreinte de PSWHSH). `null` s'il n'existe pas, n'est pas externe ou est
 * inactif.
 */
export async function getActiveExternalUser(USRID) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SELECT TOP 1
      U.USRID, U.EMAIL, U.FSTNAM, U.LSTNAM, U.PSWHSH,
      CAST(ISNULL(U.PSWTMP, 0) AS BIT) AS PSWTMP,
      U.PSWEXP
    FROM USERS AS U
    WHERE U.USRID = @USRID
      AND U.ISEXT = 1
      AND U.ACTIVE = 1
      AND NULLIF(LTRIM(RTRIM(U.EMAIL)), '') IS NOT NULL
    `,
    inputs: { USRID: { type: sql.Int, value: USRID } },
  });

  return result?.recordset?.[0] ?? null;
}

export const EXTERNAL_ACCESS_MAIL_TEMPLATE = "usersmanager/external-access";

/**
 * Mail personnel portant le mot de passe en clair d'un utilisateur externe :
 * jamais de copies mails (USRMAILCPY).
 */
export async function sendExternalAccessMail({ to, subject, data, from }) {
  return sendTemplatedMail({
    template: EXTERNAL_ACCESS_MAIL_TEMPLATE,
    to,
    subject,
    data,
    from,
    noMailCopies: true,
  });
}

export async function upsertPosition(
  USRID,
  POSID,
  POSNAM,
  POSDES,
  POSCOD,
  POSLVL,
  SRVCOD,
) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;

    DECLARE @Result TABLE (POSID INT);

    UPDATE P
      SET P.POSCOD = @POSCOD,
          P.POSNAM = @POSNAM,
          P.POSDES = @POSDES,
          P.POSLVL = @POSLVL,
          P.SRVCOD = @SRVCOD,
          P.UPDDAT = SYSDATETIME(),
          P.UPDUSR = @USRID
    OUTPUT INSERTED.POSID INTO @Result
    FROM POSITIONS AS P
    WHERE P.POSID = @POSID;

    IF @@ROWCOUNT = 0
    BEGIN
        INSERT INTO POSITIONS ([POSCOD],[POSNAM],[POSDES],[POSLVL],[SRVCOD],[CREDAT],[UPDDAT],[CREUSR],[UPDUSR])
        OUTPUT INSERTED.POSID INTO @Result
        VALUES (@POSCOD, @POSNAM, @POSDES, @POSLVL, @SRVCOD, SYSDATETIME(), SYSDATETIME(), @USRID, @USRID);
    END;

    SELECT POSID FROM @Result;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      POSID: { type: sql.Int, value: POSID },
      POSNAM: { type: sql.NVarChar(255), value: POSNAM },
      POSDES: { type: sql.NVarChar(4000), value: POSDES },
      POSCOD: { type: sql.NVarChar(10), value: POSCOD },
      POSLVL: { type: sql.Int, value: POSLVL },
      SRVCOD: { type: sql.NVarChar(10), value: SRVCOD },
    },
  });

  return result?.recordset?.[0]?.POSID;
}

export async function upsertGroup(
  USRID,
  GRPID,
  GRPNAM,
  GRPDES,
  ACTIVE,
  GRPBAS,
) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;

    DECLARE @Result TABLE (GRPID INT);

    UPDATE G
    SET G.GRPNAM = @GRPNAM,
        G.GRPDES = @GRPDES,
        G.ACTIVE = @ACTIVE,
        G.GRPBAS = @GRPBAS,
        G.UPDDAT = SYSDATETIME(),
        G.UPDUSR = @USRID
    OUTPUT INSERTED.GRPID INTO @Result
    FROM GROUPS AS G
    WHERE G.GRPID = @GRPID;

    IF @@ROWCOUNT = 0
    BEGIN
        INSERT INTO GROUPS (GRPNAM, GRPDES, ACTIVE, GRPBAS, CREDAT, UPDDAT, CREUSR, UPDUSR)
        OUTPUT INSERTED.GRPID INTO @Result
        VALUES (@GRPNAM, @GRPDES, @ACTIVE, @GRPBAS, SYSDATETIME(), SYSDATETIME(), @USRID, @USRID);
    END;

    SELECT GRPID FROM @Result;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      GRPID: { type: sql.Int, value: GRPID },
      GRPNAM: { type: sql.NVarChar(255), value: GRPNAM },
      GRPDES: { type: sql.NVarChar(4000), value: GRPDES },
      ACTIVE: { type: sql.Bit, value: ACTIVE },
      GRPBAS: { type: sql.Bit, value: GRPBAS },
    },
  });

  return result?.recordset?.[0]?.GRPID;
}

export async function upsertApplication(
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
  MNTCE,
  APPTYP,
) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;

    DECLARE @Result TABLE (APPID INT);

    UPDATE A
       SET A.APPCOD = @APPCOD,
           A.APPNAM = @APPNAM,
           A.APPDES = @APPDES,
           A.LOGLNK = @LOGLNK,
           A.APPLNK = @APPLNK,
           A.DOCLNK = @DOCLNK,
           A.IMGLNK = @IMGLNK,
           A.ACTIVE = @ACTIVE,
           -- NULL : maintenance inchangée (champ absent de la requête).
           A.MNTCE  = ISNULL(@MNTCE, A.MNTCE),
           A.APPTYP = ISNULL(@APPTYP, A.APPTYP),
           A.UPDDAT = SYSDATETIME(),
           A.UPDUSR = @USRID
    OUTPUT INSERTED.APPID INTO @Result
      FROM APPLICATIONS AS A
     WHERE A.APPID = @APPID;

    IF @@ROWCOUNT = 0
    BEGIN
        INSERT INTO APPLICATIONS
        ([APPCOD],[APPNAM],[APPDES],[LOGLNK],[APPLNK],[ACTIVE],[CREDAT],[UPDDAT],[CREUSR],[UPDUSR],[DOCLNK],[IMGLNK],[MNTCE],[APPTYP])
        OUTPUT INSERTED.APPID INTO @Result
        VALUES (@APPCOD, @APPNAM, @APPDES, @LOGLNK, @APPLNK, @ACTIVE, SYSDATETIME(), SYSDATETIME(), @USRID, @USRID, @DOCLNK, @IMGLNK, ISNULL(@MNTCE, 0), ISNULL(@APPTYP, 'APP'));
    END;

    SELECT APPID FROM @Result;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      APPID: { type: sql.Int, value: APPID },
      APPCOD: { type: sql.NVarChar(20), value: APPCOD },
      APPNAM: { type: sql.NVarChar(255), value: APPNAM },
      APPDES: { type: sql.NVarChar(4000), value: APPDES },
      LOGLNK: { type: sql.NVarChar(500), value: LOGLNK },
      APPLNK: { type: sql.NVarChar(500), value: APPLNK },
      DOCLNK: { type: sql.NVarChar(500), value: DOCLNK },
      IMGLNK: { type: sql.NVarChar(500), value: IMGLNK },
      ACTIVE: { type: sql.Bit, value: ACTIVE },
      MNTCE: { type: sql.Bit, value: MNTCE ?? null },
      APPTYP: { type: sql.VarChar(10), value: APPTYP ?? null },
    },
  });

  return result?.recordset?.[0]?.APPID;
}

/**
 * Création / modification d'un service. SERVICES.SRVID n'est pas forcément
 * IDENTITY selon la base (nvarchar(10) sans IDENTITY dans le schéma de
 * USERSMANGER.tables.sql) : à la création, s'il n'est pas généré par la base,
 * le prochain identifiant numérique (MAX + 1) est calculé sous verrou
 * (UPDLOCK, HOLDLOCK) pour éviter deux créations simultanées avec le même.
 */
export async function upsertService(USRID, SRVID, SRVCOD, SRVNAM, SRVDES) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @Result TABLE (SRVID INT);

    UPDATE S
      SET S.SRVCOD = @SRVCOD,
          S.SRVNAM = @SRVNAM,
          S.SRVDES = @SRVDES,
          S.UPDDAT = SYSDATETIME(),
          S.UPDUSR = @USRID
    OUTPUT INSERTED.SRVID INTO @Result
    FROM SERVICES AS S
    WHERE S.SRVID = @SRVID;

    IF @@ROWCOUNT = 0
    BEGIN
      IF COLUMNPROPERTY(OBJECT_ID('dbo.SERVICES'), 'SRVID', 'IsIdentity') = 1
      BEGIN
        INSERT INTO SERVICES ([SRVCOD],[SRVNAM],[SRVDES],[CREDAT],[UPDDAT],[CREUSR],[UPDUSR])
        OUTPUT INSERTED.SRVID INTO @Result
        VALUES (@SRVCOD, @SRVNAM, @SRVDES, SYSDATETIME(), SYSDATETIME(), @USRID, @USRID);
      END
      ELSE
      BEGIN
        BEGIN TRANSACTION;

        DECLARE @NewSRVID INT = (
          SELECT ISNULL(MAX(TRY_CAST(S.SRVID AS INT)), 0) + 1
          FROM SERVICES AS S WITH (UPDLOCK, HOLDLOCK)
        );

        INSERT INTO SERVICES ([SRVID],[SRVCOD],[SRVNAM],[SRVDES],[CREDAT],[UPDDAT],[CREUSR],[UPDUSR])
        OUTPUT INSERTED.SRVID INTO @Result
        VALUES (@NewSRVID, @SRVCOD, @SRVNAM, @SRVDES, SYSDATETIME(), SYSDATETIME(), @USRID, @USRID);

        COMMIT TRANSACTION;
      END;
    END;

    SELECT SRVID FROM @Result;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      SRVID: { type: sql.Int, value: SRVID },
      SRVCOD: { type: sql.NVarChar(10), value: SRVCOD },
      SRVNAM: { type: sql.NVarChar(255), value: SRVNAM },
      SRVDES: { type: sql.NVarChar(4000), value: SRVDES },
    },
  });

  return result?.recordset?.[0]?.SRVID;
}

export async function delsertGroupPermissions(GRPID, PERMISSIONS) {
  await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    BEGIN TRAN;

    BEGIN TRY
        DELETE FROM dbo.PRMGRP
        WHERE GRPID = @GRPID;

        IF ISJSON(@PERMISSIONS) = 1
           AND EXISTS (SELECT 1 FROM OPENJSON(@PERMISSIONS))
        BEGIN
            INSERT INTO dbo.PRMGRP (APPID, GRPID, PRMID)
            SELECT DISTINCT P.APPID, @GRPID, P.PRMID
            FROM OPENJSON(@PERMISSIONS)
            WITH (APPID INT '$.APPID', PRMID INT '$.PRMID') AS P
            WHERE P.APPID IS NOT NULL AND P.PRMID IS NOT NULL;
        END;

        COMMIT TRAN;

        SELECT @GRPID AS GRPID;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0
            ROLLBACK TRAN;

        THROW;
    END CATCH;
    `,
    inputs: {
      GRPID: { type: sql.Int, value: GRPID },
      PERMISSIONS: {
        type: sql.NVarChar(sql.MAX),
        value: JSON.stringify(PERMISSIONS ?? []),
      },
    },
  });

  return true;
}

export async function delsertUserGroups(USRID, GRPIDS) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    BEGIN TRAN;

    BEGIN TRY
      DELETE FROM USRGRP
      WHERE USRID = @USRID;

      IF @GRPIDS IS NOT NULL AND LTRIM(RTRIM(@GRPIDS)) <> ''
      BEGIN
        IF ISJSON(@GRPIDS) = 1
        BEGIN
          INSERT INTO USRGRP (USRID, GRPID)
          SELECT @USRID, TRY_CAST([value] AS INT)
          FROM OPENJSON(@GRPIDS)
          WHERE TRY_CAST([value] AS INT) IS NOT NULL;
        END
        ELSE
        BEGIN
          INSERT INTO USRGRP (USRID, GRPID)
          SELECT @USRID, TRY_CAST(value AS INT)
          FROM STRING_SPLIT(@GRPIDS, ',')
          WHERE TRY_CAST(value AS INT) IS NOT NULL;
        END
      END;

      COMMIT TRAN;

      SELECT @USRID AS USRID;
    END TRY
    BEGIN CATCH
      IF @@TRANCOUNT > 0
        ROLLBACK TRAN;

      THROW;
    END CATCH;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      GRPIDS: { type: sql.NVarChar(10000), value: GRPIDS },
    },
  });

  return result?.recordset?.[0]?.USRID ?? null;
}

export async function delsertUserPermissions(USRID, PRMS) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    BEGIN TRAN;

    BEGIN TRY
      DELETE FROM PRMUSR
      WHERE USRID = @USRID;

      IF @PRMS IS NOT NULL AND ISJSON(@PRMS) = 1
      BEGIN
        INSERT INTO PRMUSR (USRID, APPID, PRMID)
        SELECT DISTINCT @USRID, P.APPID, P.PRMID
        FROM OPENJSON(@PRMS)
        WITH (APPID INT '$.APPID', PRMID INT '$.PRMID') AS P
        WHERE P.APPID IS NOT NULL AND P.PRMID IS NOT NULL;
      END

      COMMIT TRAN;

      SELECT @USRID AS USRID;
    END TRY
    BEGIN CATCH
      IF @@TRANCOUNT > 0
        ROLLBACK TRAN;

      THROW;
    END CATCH;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      PRMS: { type: sql.NVarChar(sql.MAX), value: JSON.stringify(PRMS ?? []) },
    },
  });

  return result?.recordset?.[0]?.USRID ?? null;
}

export async function delsertUserSubordinates(USRID, SUBIDS) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    BEGIN TRAN;

    BEGIN TRY
      DELETE FROM USRHRC
      WHERE USRID = @USRID;

      IF @SUBIDS IS NOT NULL AND LTRIM(RTRIM(@SUBIDS)) <> ''
      BEGIN
        IF ISJSON(@SUBIDS) = 1
        BEGIN
          INSERT INTO USRHRC (USRID, SUBID)
          SELECT DISTINCT @USRID, TRY_CAST([value] AS INT)
          FROM OPENJSON(@SUBIDS)
          WHERE TRY_CAST([value] AS INT) IS NOT NULL;
        END
        ELSE
        BEGIN
          INSERT INTO USRHRC (USRID, SUBID)
          SELECT DISTINCT @USRID, TRY_CAST(value AS INT)
          FROM STRING_SPLIT(@SUBIDS, ',')
          WHERE TRY_CAST(value AS INT) IS NOT NULL;
        END
      END;

      COMMIT TRAN;

      SELECT @USRID AS USRID;
    END TRY
    BEGIN CATCH
      IF @@TRANCOUNT > 0
        ROLLBACK TRAN;

      THROW;
    END CATCH;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      SUBIDS: { type: sql.NVarChar(10000), value: SUBIDS },
    },
  });

  return result?.recordset?.[0]?.USRID ?? null;
}

/**
 * Copies mails (table USRMAILCPY, cf. sql/USRMAILCPY.table.sql) : USRID
 * reçoit aussi les mails envoyés à chacun des SRCUSRIDS. Remplace la liste
 * complète (DELETE puis INSERT). L'utilisateur lui-même est ignoré.
 */
export async function delsertUserMailCopies(USRID, SRCUSRIDS) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    BEGIN TRAN;

    BEGIN TRY
      DELETE FROM USRMAILCPY
      WHERE USRID = @USRID;

      IF @SRCUSRIDS IS NOT NULL AND ISJSON(@SRCUSRIDS) = 1
      BEGIN
        INSERT INTO USRMAILCPY (USRID, SRCUSRID)
        SELECT DISTINCT @USRID, TRY_CAST([value] AS INT)
        FROM OPENJSON(@SRCUSRIDS)
        WHERE TRY_CAST([value] AS INT) IS NOT NULL
          AND TRY_CAST([value] AS INT) <> @USRID;
      END;

      COMMIT TRAN;

      SELECT @USRID AS USRID;
    END TRY
    BEGIN CATCH
      IF @@TRANCOUNT > 0
        ROLLBACK TRAN;

      THROW;
    END CATCH;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      SRCUSRIDS: { type: sql.NVarChar(10000), value: SRCUSRIDS || null },
    },
  });

  return result?.recordset?.[0]?.USRID ?? null;
}

/**
 * Enregistre une version applicative (APPCOD + VNUM) et ses changements
 * (CHANGES = [{ CTYPE, CTITLE, CDESC }]), le tout dans une seule transaction.
 *
 * - Version inexistante : INSERT dans APPSVERSIONS (RELEASEDTE absente = date
 *   courante, CREUSR = USRID du créateur, jointure USERS.USRID dans
 *   V_App_Versions_Details), puis INSERT des changements dans APPCHANGES.
 * - Version déjà existante : mise à jour EN PLACE (même VID, pour conserver
 *   les notifications déjà lues de USERAPPNOTIF) — RELEASEDTE et SUMMARY ne
 *   sont remplacés que s'ils sont fournis, CREUSR est conservé, et les
 *   changements sont intégralement remplacés (DELETE puis INSERT).
 *
 * - VID fourni (écran Applications > Versions de users-manager) : la version
 *   ciblée est mise à jour, y compris son numéro VNUM (renommage) ; erreur
 *   DATA_NOT_FOUND si elle n'existe pas pour APPCOD, et
 *   APP_VERSION_ALREADY_EXISTS si le nouveau VNUM est pris par une autre.
 *
 * - DOCUMENTS (modes opératoires, [{ DOCNAM, DOCLNK, PRMIDS }]) : `null` =
 *   modes opératoires existants conservés (publication par les scripts de
 *   release, qui ne les envoient pas) ; tableau (même vide) = remplacement
 *   intégral (APPVERSIONDOCS + APPVERSIONDOCPRMS), ORDNUM = rang dans le
 *   tableau. PRMIDS vide = visible par tous ; PRMID inconnu ignoré.
 *
 * Retourne la version (+ UPDATED = 1 si elle existait déjà) et ses CHANGES.
 */
export async function insertAppVersion(
  USRID,
  APPCOD,
  VNUM,
  RELEASEDTE,
  SUMMARY,
  CHANGES,
  VID = null,
  DOCUMENTS = null,
) {
  let result;
  try {
    result = await runQuery({
      moduleUrl: import.meta.url,
      query: `
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    BEGIN TRAN;

    BEGIN TRY
      DECLARE @VID INT;
      DECLARE @UPDATED BIT = 0;

      IF @VIDIN IS NOT NULL
      BEGIN
        SELECT @VID = VID
        FROM dbo.APPSVERSIONS WITH (UPDLOCK, HOLDLOCK)
        WHERE VID = @VIDIN AND APPCOD = @APPCOD;

        IF @VID IS NULL
          THROW 50180, 'Version introuvable.', 1;

        IF EXISTS (
          SELECT 1 FROM dbo.APPSVERSIONS WITH (UPDLOCK, HOLDLOCK)
          WHERE APPCOD = @APPCOD AND VNUM = @VNUM AND VID <> @VID
        )
          THROW 50181, 'Numéro de version déjà utilisé.', 1;

        UPDATE dbo.APPSVERSIONS SET VNUM = @VNUM WHERE VID = @VID;
      END
      ELSE
      BEGIN
        -- Verrou jusqu'à la fin de la transaction : deux publications
        -- simultanées de la même version ne peuvent pas créer de doublon.
        SELECT TOP (1) @VID = VID
        FROM dbo.APPSVERSIONS WITH (UPDLOCK, HOLDLOCK)
        WHERE APPCOD = @APPCOD AND VNUM = @VNUM
        ORDER BY VID DESC;
      END;

      IF @VID IS NULL
      BEGIN
        DECLARE @NEW TABLE (VID INT);

        INSERT INTO dbo.APPSVERSIONS (APPCOD, VNUM, RELEASEDTE, CREUSR, SUMMARY)
        OUTPUT INSERTED.VID INTO @NEW
        VALUES (@APPCOD, @VNUM, COALESCE(@RELEASEDTE, SYSDATETIME()), @CREUSR, @SUMMARY);

        SET @VID = (SELECT TOP (1) VID FROM @NEW);
      END
      ELSE
      BEGIN
        SET @UPDATED = 1;

        UPDATE dbo.APPSVERSIONS
        SET RELEASEDTE = COALESCE(@RELEASEDTE, RELEASEDTE),
            SUMMARY    = COALESCE(@SUMMARY, SUMMARY)
        WHERE VID = @VID;

        DELETE FROM dbo.APPCHANGES WHERE VID = @VID;
      END;

      IF @CHANGES IS NOT NULL AND ISJSON(@CHANGES) = 1
      BEGIN
        INSERT INTO dbo.APPCHANGES (VID, CTYPE, CTITLE, CDESC)
        SELECT @VID, j.CTYPE, j.CTITLE, j.CDESC
        FROM OPENJSON(@CHANGES)
        WITH (
          CTYPE  NVARCHAR(20)   '$.CTYPE',
          CTITLE NVARCHAR(200)  '$.CTITLE',
          CDESC  NVARCHAR(4000) '$.CDESC'
        ) AS j;
      END;

      IF @DOCUMENTS IS NOT NULL AND ISJSON(@DOCUMENTS) = 1
      BEGIN
        -- Statuts supprimés en cascade (FK APPVERSIONDOCPRMS).
        DELETE FROM dbo.APPVERSIONDOCS WHERE VID = @VID;

        DECLARE @DOCMAP TABLE (DID INT, ORDNUM INT);

        -- MERGE (et non INSERT) pour récupérer le rang source avec le DID.
        MERGE INTO dbo.APPVERSIONDOCS AS t
        USING (
          SELECT CAST(d.[key] AS INT) AS ORDNUM, j.DOCNAM, j.DOCLNK
          FROM OPENJSON(@DOCUMENTS) AS d
          CROSS APPLY OPENJSON(d.[value])
          WITH (
            DOCNAM NVARCHAR(200) '$.DOCNAM',
            DOCLNK NVARCHAR(500) '$.DOCLNK'
          ) AS j
        ) AS s
        ON 1 = 0
        WHEN NOT MATCHED THEN
          INSERT (VID, DOCNAM, DOCLNK, ORDNUM, CREUSR)
          VALUES (@VID, s.DOCNAM, s.DOCLNK, s.ORDNUM, @CREUSR)
        OUTPUT INSERTED.DID, s.ORDNUM INTO @DOCMAP;

        INSERT INTO dbo.APPVERSIONDOCPRMS (DID, PRMID)
        -- Alias distincts : SQL Server ne distingue pas la casse (p / P).
        SELECT DISTINCT m.DID, PRM.PRMID
        FROM OPENJSON(@DOCUMENTS) AS d
        INNER JOIN @DOCMAP AS m ON m.ORDNUM = CAST(d.[key] AS INT)
        CROSS APPLY OPENJSON(d.[value], '$.PRMIDS') AS ids
        INNER JOIN dbo.PERMISSIONS AS PRM ON PRM.PRMID = TRY_CAST(ids.[value] AS INT);
      END;

      COMMIT TRAN;

      SELECT VID, APPCOD, VNUM, RELEASEDTE, CREUSR, SUMMARY, @UPDATED AS UPDATED
      FROM dbo.APPSVERSIONS WHERE VID = @VID;

      SELECT CID, VID, CTYPE, CTITLE, CDESC
      FROM dbo.APPCHANGES WHERE VID = @VID ORDER BY CID;
    END TRY
    BEGIN CATCH
      IF @@TRANCOUNT > 0
        ROLLBACK TRAN;

      THROW;
    END CATCH;
    `,
      inputs: {
        VIDIN: { type: sql.Int, value: VID ?? null },
        APPCOD: { type: sql.NVarChar(20), value: APPCOD },
        VNUM: { type: sql.NVarChar(20), value: VNUM },
        RELEASEDTE: { type: sql.DateTime2(3), value: RELEASEDTE ?? null },
        CREUSR: { type: sql.NVarChar(50), value: String(USRID) },
        SUMMARY: { type: sql.NVarChar(1000), value: SUMMARY ?? null },
        CHANGES: {
          type: sql.NVarChar(sql.MAX),
          value: CHANGES?.length ? JSON.stringify(CHANGES) : null,
        },
        DOCUMENTS: {
          type: sql.NVarChar(sql.MAX),
          value: Array.isArray(DOCUMENTS) ? JSON.stringify(DOCUMENTS) : null,
        },
      },
    });
  } catch (err) {
    throw toVersionError(err);
  }

  const version = result?.recordsets?.[0]?.[0];
  if (!version) return null;

  return { ...version, CHANGES: result?.recordsets?.[1] ?? [] };
}

// THROW 5018x des requêtes de versions -> clés du registre d'erreurs.
const VERSION_SQL_ERRORS = {
  50180: "DATA_NOT_FOUND",
  50181: "APP_VERSION_ALREADY_EXISTS",
};

function toVersionError(err) {
  const key = VERSION_SQL_ERRORS[err?.number];
  return key ? new Error(key) : err;
}

/**
 * Toutes les versions d'une application (plus récente d'abord), lignes
 * brutes de V_App_Versions_Details (une ligne par changement) — à regrouper
 * avec utils.formatAppVersions(rows, "VID").
 */
export async function getAppVersions(APPCOD) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SELECT d.[VID], d.[APPCOD], d.[VNUM], d.[RELEASEDTE], d.[SUMMARY],
           d.[CREUSR_ID], d.[CREUSR_LNAME], d.[CREUSR_FNAME], d.[CREUSR_EMAIL],
           d.[CID], d.[CTYPE], d.[CTITLE], d.[CDESC]
    FROM dbo.V_App_Versions_Details AS d
    WHERE d.APPCOD = @APPCOD
    ORDER BY d.RELEASEDTE DESC, d.VID DESC, d.CID ASC;
    `,
    inputs: { APPCOD: { type: sql.NVarChar(20), value: APPCOD } },
  });

  return result.recordset ?? [];
}

/**
 * Modes opératoires (APPVERSIONDOCS) de toutes les versions des applications
 * `APPCODS`, avec leurs statuts autorisés (une ligne par statut, PRMID NULL
 * = visible par tous), de la version la plus récente à la plus ancienne —
 * à regrouper avec utils.groupVersionDocuments. `appDocLinks` : ancien lien
 * de documentation de chaque application (APPLICATIONS.DOCLNK, repli).
 */
export async function getAppVersionDocuments(APPCODS) {
  const codes = [...new Set((APPCODS ?? []).filter(Boolean).map(String))];
  if (codes.length === 0) return { rows: [], appDocLinks: new Map() };

  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    DECLARE @CODES TABLE (APPCOD NVARCHAR(20) PRIMARY KEY);
    INSERT INTO @CODES (APPCOD)
    SELECT DISTINCT CAST([value] AS NVARCHAR(20)) FROM OPENJSON(@APPCODS);

    SELECT V.VID, V.APPCOD, V.VNUM, V.RELEASEDTE,
           D.DID, D.DOCNAM, D.DOCLNK, D.ORDNUM,
           P.PRMID, P.PRMNAM, P.PRMLVL
    FROM dbo.APPVERSIONDOCS AS D
    INNER JOIN dbo.APPSVERSIONS AS V ON V.VID = D.VID
    INNER JOIN @CODES AS C ON C.APPCOD = V.APPCOD
    LEFT JOIN dbo.APPVERSIONDOCPRMS AS DP ON DP.DID = D.DID
    LEFT JOIN dbo.PERMISSIONS AS P ON P.PRMID = DP.PRMID
    ORDER BY V.APPCOD, V.RELEASEDTE DESC, V.VID DESC, D.ORDNUM ASC, D.DID ASC;

    SELECT A.APPCOD, A.DOCLNK
    FROM dbo.APPLICATIONS AS A
    INNER JOIN @CODES AS C ON C.APPCOD = A.APPCOD
    WHERE NULLIF(LTRIM(RTRIM(A.DOCLNK)), N'') IS NOT NULL;
    `,
    inputs: {
      APPCODS: { type: sql.NVarChar(sql.MAX), value: JSON.stringify(codes) },
    },
  });

  return {
    rows: result?.recordsets?.[0] ?? [],
    appDocLinks: new Map(
      (result?.recordsets?.[1] ?? []).map((r) => [r.APPCOD, r.DOCLNK]),
    ),
  };
}

/**
 * Supprime une version, ses changements (APPCHANGES), ses modes opératoires
 * (APPVERSIONDOCS, en cascade) et les notifications de lecture associées
 * (USERAPPNOTIF), dans une transaction. Erreur
 * DATA_NOT_FOUND si la version n'existe pas.
 */
export async function deleteAppVersion(VID) {
  try {
    await runQuery({
      moduleUrl: import.meta.url,
      query: `
      SET NOCOUNT ON;
      SET XACT_ABORT ON;

      BEGIN TRAN;

      BEGIN TRY
        IF NOT EXISTS (
          SELECT 1 FROM dbo.APPSVERSIONS WITH (UPDLOCK, HOLDLOCK) WHERE VID = @VID
        )
          THROW 50180, 'Version introuvable.', 1;

        DELETE FROM dbo.USERAPPNOTIF WHERE VID = @VID;
        DELETE FROM dbo.APPCHANGES WHERE VID = @VID;
        DELETE FROM dbo.APPSVERSIONS WHERE VID = @VID;

        COMMIT TRAN;
      END TRY
      BEGIN CATCH
        IF @@TRANCOUNT > 0
          ROLLBACK TRAN;

        THROW;
      END CATCH;
      `,
      inputs: { VID: { type: sql.Int, value: VID } },
    });
  } catch (err) {
    throw toVersionError(err);
  }

  return true;
}

export async function setLastVersionDetailsOpened(USRID, VID) {
  await runQuery({
    moduleUrl: import.meta.url,
    query: `
    DECLARE @USRID_VAL INT = @USRID;
    DECLARE @VID_VAL INT = @VID;

    INSERT INTO dbo.USERAPPNOTIF (UID, VID)
    SELECT @USRID_VAL, @VID_VAL
    WHERE NOT EXISTS (
        SELECT 1 FROM dbo.USERAPPNOTIF n
        WHERE n.UID = @USRID_VAL AND n.VID = @VID_VAL
    );
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      VID: { type: sql.Int, value: VID },
    },
  });

  return true;
}

export async function patchServicePosition(SRVCOD, POSID, USRID) {
  await runQuery({
    moduleUrl: import.meta.url,
    query: `
    UPDATE [dbo].[POSITIONS]
    SET [SRVCOD] = @SRVCOD, [UPDDAT] = SYSDATETIME(), [UPDUSR] = @USRID
    WHERE POSID = @POSID
    `,
    inputs: {
      SRVCOD: { type: sql.NVarChar(10), value: SRVCOD },
      POSID: { type: sql.Int, value: POSID },
      USRID: { type: sql.Int, value: USRID },
    },
  });

  return true;
}

/* -------------------------------------------------------------------------- */
/*                                   THÈMES                                   */
/* -------------------------------------------------------------------------- */

/**
 * Préférences de thème enregistrées pour USRID (table USRTHEME, cf.
 * sql/USRTHEME.table.sql) : une ligne par application personnalisée, plus
 * éventuellement une ligne APPID NULL (thème par défaut de l'utilisateur).
 */
export async function getUserThemes(USRID) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SELECT T.APPID, A.APPCOD, T.THEME
    FROM USRTHEME AS T
    LEFT JOIN APPLICATIONS AS A ON A.APPID = T.APPID
    WHERE T.USRID = @USRID
    `,
    inputs: { USRID: { type: sql.Int, value: USRID } },
  });

  return result.recordset;
}

/**
 * Enregistre le thème de USRID pour l'application APPCOD (ou son thème par
 * défaut si APPCOD est null). THEME null supprime la préférence (l'appli
 * repasse sur le thème par défaut). Renvoie false si APPCOD est inconnu.
 */
export async function setUserTheme(USRID, APPCOD, THEME) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @APPID INT = NULL;

    IF @APPCOD IS NOT NULL
    BEGIN
      SELECT @APPID = APPID FROM APPLICATIONS WHERE APPCOD = @APPCOD;

      IF @APPID IS NULL
      BEGIN
        SELECT CAST(0 AS BIT) AS DONE;
        RETURN;
      END;
    END;

    BEGIN TRAN;

    IF @THEME IS NULL
    BEGIN
      DELETE FROM USRTHEME
      WHERE USRID = @USRID
        AND ((@APPID IS NULL AND APPID IS NULL) OR APPID = @APPID);
    END
    ELSE
    BEGIN
      UPDATE T WITH (UPDLOCK, HOLDLOCK)
         SET T.THEME = @THEME,
             T.UPDDAT = GETDATE()
        FROM USRTHEME AS T
       WHERE T.USRID = @USRID
         AND ((@APPID IS NULL AND T.APPID IS NULL) OR T.APPID = @APPID);

      IF @@ROWCOUNT = 0
        INSERT INTO USRTHEME (USRID, APPID, THEME)
        VALUES (@USRID, @APPID, @THEME);
    END;

    COMMIT TRAN;

    SELECT CAST(1 AS BIT) AS DONE;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      APPCOD: { type: sql.NVarChar(20), value: APPCOD ?? null },
      THEME: { type: sql.NVarChar(10), value: THEME ?? null },
    },
  });

  return !!result?.recordset?.[0]?.DONE;
}
