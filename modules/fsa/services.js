import sql from "mssql";
import crypto from "crypto";
import { runQuery, getDbConnexion } from "../../core/utils/db.utils.js";

/** Convertit une valeur (Date | chaîne ISO | null) en Date valide ou null. */
function toSqlDate(value) {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

/* ═══════════════════════════════════════════════════════════════
   FSA — Services (Fiche de Suivi d'Articles)

   REFONTE BDD (FSA_BIS) — ce fichier remplace les appels à
   usp_GetFolders_JSON / usp_GetFoldersList_JSON / vw_FsaGests /
   vw_ServicesMustValidate / vw_FolderCurrentStatuses /
   vw_FolderValidationsWithDelay / vw_FsaCanDeleteGest par des requêtes
   directes (ou de petites vues ciblées, cf. sql/02_views.sql) — décision
   produit : pas de vue/procédure "par défaut", uniquement là où la même
   logique est réellement réutilisée à plusieurs endroits.

   Tables réelles utilisées (FSA_BIS) :
     FSAENT, FSAENTSTA, FSAGES, FSAGES_UTILISATEURS, FSAVALID, FSAVALTYP,
     FSASTA, FSATYP, FSAPRODUITS, FSACLIENTS, FSAPAYS, FSAVENTES, FSAPJ,
     FSANOMENCLATURES, FSAVALCNDSET, FSAVALCNDRESULT, FSAVALCNDOPR

   Vues utilisées (sql/02_views.sql, à exécuter avant ce déploiement) :
     dbo.vw_FsaCurrentStatus        (remplace vw_FolderCurrentStatuses)
     dbo.vw_FsaServicesMustValidate (remplace vw_ServicesMustValidate)
     dbo.vw_FsaValidations          (remplace vw_FsaValidations)
     dbo.vw_FolderFiles             (fournie par toi — pont FSAPJ/ATTACHMENTS)

   Procédure conservée telle quelle (fournie par toi, inchangée) :
     dbo.usp_UpdateFsaConditionResults

   Autres bases :
     USERSMANAGER.dbo.POSITIONS, USERSMANAGER.dbo.USERS, USERSMANAGER.dbo.V_Users

   Typage des paramètres : les colonnes "codes" (NUMDOS, NUMGES, TYPDOS,
   CODETA, CLIPAY, SERVGES, VALTYPCOD, NUMDOSBAS) sont passées en VARCHAR
   dans FSA_BIS (contre NVARCHAR avant). On aligne les bindings mssql en
   conséquence (sql.VarChar au lieu de sql.NVarChar) : un paramètre NVARCHAR
   comparé à une colonne VARCHAR force SQL Server à convertir la colonne
   (perd l'index / empêche le seek), donc le mauvais type ici annule une
   bonne partie du gain des nouveaux index (cf. sql/01_indexes.sql).

   Comme pour declcav/ticketing (cf. audit dette technique 4.2), chaque
   fonction utilise runQuery() (core/utils/db.utils.js) au lieu du motif
   manuel getDbConnexion → generateAutoKey → getPreparedStatement →
   execute. Les transactions multi-requêtes (delsertPjs, delsertNomenclature,
   postGestionnaire, patchGestionnaire) conservent une gestion explicite de
   transaction (sql.Transaction) car runQuery() ne gère qu'une requête à la fois.
═══════════════════════════════════════════════════════════════ */

function getTypeFilter(type) {
  switch (type) {
    case "archive":
      return { CODETA_VAL: "ARC", INVERT_CODETA_VAL: false, DELETED_VAL: 0 };

    case "delete":
      return { CODETA_VAL: null, INVERT_CODETA_VAL: false, DELETED_VAL: 1 };

    case "all":
      return { CODETA_VAL: null, INVERT_CODETA_VAL: false, DELETED_VAL: null };

    default: // "default"
      return { CODETA_VAL: "ARC", INVERT_CODETA_VAL: true, DELETED_VAL: 0 };
  }
}

/* -------------------------------------------------------------------------- */
/*                    DOSSIERS — Requête "liste" (allégée)                    */
/* -------------------------------------------------------------------------- */

// Marqueur FSAENT.APPVRS des dossiers repris de l'ancienne application
// (APP_FSA.dbo.FSA_SuiviDossier, cf. sql/FSA.reprise_APP_FSA.sql)
const LEGACY_APPVRS = "REPRISE-APP_FSA";

// Statut des dossiers repris, d'après les 5 validations de l'ancienne appli
// (REPRISE_FSA_SuiviDossier, 'Non' ≈ NULL) : au moins un 'Refus' ou
// 'Validation Partielle' -> REF, les 5 'Validé' -> VAL. Seuls les dossiers
// tranchés sont gardés : les autres restent ARC. Matérialisé dans #LEGACY.
// `extraWhere` restreint la reprise lue (ex : un seul dossier pour getFsa).
const legacyStatusSql = (extraWhere = "") => `
    SELECT NUMDOS, CODETA, DESETA
    INTO #LEGACY
    FROM (
        SELECT
            CAST(s.NumDossier AS VARCHAR(50)) AS NUMDOS,
            CASE
                WHEN k.NB_REF > 0 THEN 'REF'
                WHEN k.NB_VAL = 5 THEN 'VAL'
            END AS CODETA,
            CASE
                WHEN k.NB_REF > 0 THEN N'Refusé'
                WHEN k.NB_VAL = 5 THEN N'Validé'
            END AS DESETA
        FROM dbo.REPRISE_FSA_SuiviDossier s
        CROSS APPLY (
            SELECT
                SUM(CASE WHEN v.ETAT COLLATE French_CI_AI = N'Validé' THEN 1 ELSE 0 END) AS NB_VAL,
                SUM(CASE WHEN v.ETAT COLLATE French_CI_AI IN (N'Refus', N'Validation Partielle') THEN 1 ELSE 0 END) AS NB_REF
            FROM (VALUES (s.ValidDDO), (s.ValidCG), (s.ValidOENO), (s.ValidDG), (s.ValidMARK)) AS v(ETAT)
        ) k
        WHERE s.RN_DOUBLON = 1
          ${extraWhere ? `AND (${extraWhere})` : ""}
    ) x
    WHERE CODETA IS NOT NULL;

    CREATE CLUSTERED INDEX IX_LEGACY ON #LEGACY (NUMDOS);`;

const LEGACY_STATUS_SQL = legacyStatusSql();

// Jointure #LEGACY (alias lg) sur FSAENT e + vw_FsaCurrentStatus cs : seuls
// les dossiers repris encore archivés prennent le statut de l'ancienne appli.
const LEGACY_JOIN_SQL = `
    LEFT JOIN #LEGACY lg
           ON lg.NUMDOS = e.NUMDOS
          AND e.APPVRS = '${LEGACY_APPVRS}'
          AND cs.CODETA = 'ARC'`;

// Statut effectif d'un dossier (FSAENT e + vw_FsaCurrentStatus cs + #LEGACY
// lg) : un dossier archivé (ARC) prend son statut sous-jacent — pour un
// dossier repris, celui de l'ancienne appli (ARC s'il n'est pas tranché) ;
// sinon REF si une validation de refus existe, VAL sinon (cf. ENT_IS_REF /
// setRelEtaDos côté front). Sert au filtre "Statut" : sinon l'onglet
// Archives ne propose que "Archivé".
const EFFECTIVE_CODETA_SQL = `
        CASE
            WHEN cs.CODETA <> 'ARC' THEN cs.CODETA
            WHEN lg.CODETA IS NOT NULL THEN lg.CODETA
            WHEN e.APPVRS = '${LEGACY_APPVRS}' THEN 'ARC'
            WHEN EXISTS (
                SELECT 1 FROM dbo.FSAVALID r
                WHERE r.NUMDOS = e.NUMDOS AND r.VALTYPCOD = 'REF'
            ) THEN 'REF'
            ELSE 'VAL'
        END`;

// Dernier avis de chaque service sur chaque dossier (vw_FsaValidations, hors
// DEL), matérialisé UNE fois dans #VW. PERF : la vue (ROW_NUMBER sur toute
// FSAVALID + jointure USERSMANAGER) n'est pas filtrable par dossier — relue
// dans une sous-requête corrélée, elle était recalculée en entier pour CHAQUE
// dossier (ex : onglet Archives, ~700 dossiers : 7 s sur 8 s de requête).
// Toutes les lectures "par dossier" de la liste passent donc par #VW.
const LAST_VALIDATIONS_SQL = `
    SELECT VALIDID, NUMDOS, GES_SERVGES AS SERVGES, VALTYPCOD,
           GES_GESNAM AS GESNAM, CREDAT
    INTO #VW
    FROM dbo.vw_FsaValidations;

    CREATE CLUSTERED INDEX IX_VW ON #VW (NUMDOS, SERVGES);`;

// Validations partielles : services dont le DERNIER avis sur le dossier est
// une VAP, matérialisés une fois dans #VAP (NUMDOS, SERVGES). Une VAP ne
// compte pas comme validé dans vw_FsaCurrentStatus : le dossier reste "En
// attente". Sert à la carte (segments orange, badge) et au pseudo-statut
// "Validé partiellement" (code VAP) du filtre Statut. Nécessite #VW.
const PARTIAL_VALIDATIONS_SQL = `
    SELECT NUMDOS, SERVGES
    INTO #VAP
    FROM (
        SELECT
            vw.NUMDOS,
            vw.SERVGES,
            vw.VALTYPCOD,
            ROW_NUMBER() OVER (
                PARTITION BY vw.NUMDOS, vw.SERVGES
                ORDER BY vw.CREDAT DESC, vw.VALIDID DESC
            ) AS RN
        FROM #VW vw
        WHERE vw.VALTYPCOD NOT IN ('NONE', 'DEL')
    ) p
    WHERE p.RN = 1 AND p.VALTYPCOD = 'VAP';

    CREATE CLUSTERED INDEX IX_VAP ON #VAP (NUMDOS);`;

// Dossier "validé partiellement" (pseudo-statut VAP du filtre Statut) : au
// moins une validation partielle, ni brouillon ni validé — comme le badge
// de FolderCard. numdos / codeta : expressions SQL du dossier ; nécessite
// #VAP dans le même lot.
const hasPartialSql = (numdos, codeta) => `(
        ${codeta} NOT IN ('BRO', 'VAL')
        AND EXISTS (SELECT 1 FROM #VAP vp WHERE vp.NUMDOS = ${numdos}))`;

// Alertes et utilisateur courant @USRID_VAL (sql/08_FSAVALID_VALALERT_TARGET).
// Sans @USRID_VAL (liste en lecture seule), seules les alertes "tout le
// monde" le concernent.
//
// alertToMeSql : la validation FSAVALID `fv` en alerte lui est adressée.
function alertToMeSql(fv) {
  return `(
        ISNULL(${fv}.VALALERTTGT, 'ALL') = 'ALL'
        OR (${fv}.VALALERTTGT = 'SELF' AND ${fv}.VALALERTUSR = @USRID_VAL)
        OR (${fv}.VALALERTTGT = 'GES' AND EXISTS (
                SELECT 1 FROM dbo.FSAENT ae
                WHERE ae.NUMDOS = ${fv}.NUMDOS AND ae.GESUSRID = @USRID_VAL))
        OR (${fv}.VALALERTTGT = 'SERV' AND EXISTS (
                SELECT 1
                FROM dbo.FSAGES_UTILISATEURS agu
                INNER JOIN dbo.FSAGES ag ON ag.GESID = agu.GESID
                WHERE agu.USRID = @USRID_VAL AND ag.SERVGES = ${fv}.VALALERTSRV))
    )`;
}

// alertFromMySql : il est membre du service à l'origine de l'alerte (celui
// de la validation, FSAVALID.NUMGES) — alerte "envoyée" côté front.
function alertFromMySql(fv) {
  return `EXISTS (
        SELECT 1
        FROM dbo.FSAGES og
        INNER JOIN dbo.FSAGES sg ON sg.SERVGES = og.SERVGES
        INNER JOIN dbo.FSAGES_UTILISATEURS sgu ON sgu.GESID = sg.GESID
        WHERE og.NUMGES = ${fv}.NUMGES AND sgu.USRID = @USRID_VAL)`;
}

// alertForMeSql : l'alerte est visible pour lui (destinataire ou service
// à l'origine de l'alerte).
function alertForMeSql(fv) {
  return `(${alertToMeSql(fv)} OR ${alertFromMySql(fv)})`;
}

// Alertes visibles par @USRID_VAL (alertForMeSql), matérialisées une fois
// dans #ALR (NUMDOS, SERVGES, FROM_ME) : même règle que le détail — dernier
// avis du service (#VW), ni NONE ni DEL, VALALERT lu dans FSAVALID.
// FROM_ME = alerte "envoyée" par son service. Nécessite #VW.
const ALERTS_SQL = `
    SELECT a.NUMDOS, a.SERVGES,
           CAST(CASE WHEN ${alertFromMySql("fv")} THEN 1 ELSE 0 END AS BIT) AS FROM_ME
    INTO #ALR
    FROM #VW a
    INNER JOIN dbo.FSAVALID fv ON fv.VALIDID = a.VALIDID
    WHERE fv.VALALERT = 1
      AND a.VALTYPCOD NOT IN ('NONE', 'DEL')
      AND ${alertForMeSql("fv")};

    CREATE CLUSTERED INDEX IX_ALR ON #ALR (NUMDOS);`;

// Filtres de la liste (recherche + selects), appliqués sur #FOLDERS (alias f).
// Chaque paramètre NULL désactive son filtre. Les listes sont des tableaux
// JSON (OPENJSON) plutôt que du CSV : un code client peut contenir une virgule.
const FOLDER_LIST_FILTERS = `
        (@SEARCH_VAL IS NULL OR
            f.ENT_NUMDOS      COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL OR
            f.ENT_NOMDOS      COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL OR
            f.ENT_NOTDOS      COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL OR
            f.ENT_GES_GESNAM  COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL OR
            f.ENT_DEM_GESNAM  COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL OR
            f.CLI_BPCNUM      COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL OR
            f.CLI_BPCNAM      COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL OR
            f.CLI_CLINAM      COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL OR
            f.CLI_CLIACT      COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL OR
            f.ENT_DESETA      COLLATE Latin1_General_CI_AI LIKE @SEARCH_VAL)
    -- VAP : pseudo-statut "Validé partiellement" (cf. PARTIAL_VALIDATIONS_SQL),
    -- en plus des statuts réels (un tel dossier est aussi "En attente")
    AND (@STATUS_VAL IS NULL
         OR f.F_CODETA IN (SELECT value FROM OPENJSON(@STATUS_VAL))
         OR (EXISTS (SELECT 1 FROM OPENJSON(@STATUS_VAL) WHERE value = 'VAP')
             AND ${hasPartialSql("f.ENT_NUMDOS", "f.F_CODETA")}))
    AND (@CLIENTS_VAL IS NULL OR f.CLI_BPCNUM IN (SELECT value FROM OPENJSON(@CLIENTS_VAL)))
    AND (@DEMS_VAL IS NULL OR f.ENT_DEM_NUMDEM IN (SELECT value FROM OPENJSON(@DEMS_VAL)))
    AND (@MYVAL_VAL IS NULL OR (
            f.F_MY_REQUIRED = 1 AND (
                f.F_MY_CODE IN (SELECT value FROM OPENJSON(@MYVAL_VAL))
                OR (f.F_ONLY_ME = 1 AND EXISTS (
                    SELECT 1 FROM OPENJSON(@MYVAL_VAL) WHERE value = 'ONLY_ME'))
            )))
    -- "En alerte" : comme le badge de FolderCard, ni brouillon ni validé
    AND (@ALERT_VAL = 0 OR (f.F_HAS_ALERT = 1 AND f.F_CODETA NOT IN ('BRO', 'VAL')))
`;

/**
 * Requête partagée par getFsas / getReadOnlyFsas / getMyFsas.
 *
 * Trois étapes, pour ne calculer les colonnes coûteuses (pièces jointes,
 * champs obligatoires, nomenclatures...) que pour la page renvoyée :
 *   1. #FOLDERS : tous les dossiers de l'onglet (type + extraWhere), avec les
 *      seules colonnes nécessaires à la recherche, aux filtres et au tri ;
 *   2. la page demandée (filtres, tri, OFFSET/FETCH), complétée des colonnes
 *      d'affichage — 1er jeu de résultats ;
 *   3. les compteurs TOTAL (après filtres) et TOTAL_ALL (onglet entier) —
 *      2e jeu de résultats.
 * Sans @LIMIT_VAL, la "page" contient tous les dossiers filtrés.
 *
 * ENT_MY_VALIDATION_CODE : dernier VALTYPCOD posé par un service dont
 * @USRID_VAL fait partie (FSAGES_UTILISATEURS) sur ce dossier. NULL si
 * @USRID_VAL n'est pas fourni (cas getReadOnlyFsas) ou si aucune validation.
 *
 * Filtre "Mes validations" (reprend FsaFolder.myValIsRequired /
 * getMyValid / onlyMyValIsPending côté front, pour le service @MYSERVGES_VAL) :
 *   F_MY_REQUIRED : le service doit valider ce dossier ;
 *   F_MY_CODE     : VAL / REF, sinon NONE (pas encore d'avis) ;
 *   F_ONLY_ME     : avis du service attendu et tous les autres déjà rendus.
 *
 * @param {string} extraWhere - condition additionnelle déjà écrite en SQL
 *   (ex: "e.NUMGES = @NUMGES_VAL"), ajoutée en ET à la clause WHERE.
 */
function buildFolderListQuery(extraWhere = "") {
  return `
    SET NOCOUNT ON;

    -- Services devant valider / ayant rendu un avis : vues coûteuses,
    -- matérialisées une seule fois plutôt que par dossier
    SELECT DISTINCT NUMDOS, SERVGES
    INTO #MSV
    FROM dbo.vw_FsaServicesMustValidate;
    ${LAST_VALIDATIONS_SQL}

    -- LASTDAT : date du dernier avis du service (ordre des tirets de la
    -- barre de validation sur FolderCard, du plus récent au plus ancien)
    SELECT NUMDOS, SERVGES, MAX(CREDAT) AS LASTDAT
    INTO #VS
    FROM #VW
    GROUP BY NUMDOS, SERVGES;

    CREATE CLUSTERED INDEX IX_MSV ON #MSV (NUMDOS);
    CREATE CLUSTERED INDEX IX_VS ON #VS (NUMDOS);
    ${PARTIAL_VALIDATIONS_SQL}
    ${ALERTS_SQL}
    ${LEGACY_STATUS_SQL}

    SELECT
        e.NUMDOS      AS ENT_NUMDOS,
        e.NOMDOS      AS ENT_NOMDOS,
        e.NOTDOS      AS ENT_NOTDOS,
        -- Dossiers repris archivés : CODETA reste ARC (comme getFsa : le
        -- front en déduit l'onglet du dossier, cf. getRootNavigate) ; seul
        -- le libellé prend le statut de l'ancienne appli (Validé / Refusé)
        cs.CODETA     AS ENT_CODETA,
        COALESCE(lg.DESETA, cs.DESETA) AS ENT_DESETA,
        e.DELETED     AS ENT_DELETED,
        e.CREDAT      AS ENT_CREDAT,
        cs.EAVDAT     AS ENT_EAVDAT,
        CAST(CASE WHEN e.APPVRS = '${LEGACY_APPVRS}' THEN 1 ELSE 0 END AS BIT) AS ENT_IS_OLD,

        -- Dossiers repris (sans GESUSRID ni titulaire historique du poste) :
        -- repli sur le créateur d'origine (FSAENT.CREUSR)
        COALESCE(NULLIF(CONCAT(uges.LSTNAM, ' ', uges.FSTNAM), ' '), e.CREUSR) AS ENT_GES_GESNAM,
        ges.NOMGES    AS ENT_GES_NOMGES,

        e.NUMDEM      AS ENT_DEM_NUMDEM,
        CASE
            WHEN e.APPVRS = '${LEGACY_APPVRS}' THEN e.CREUSR
            ELSE CONCAT(udem.LSTNAM, ' ', udem.FSTNAM)
        END           AS ENT_DEM_GESNAM,
        dem.NOMGES    AS ENT_DEM_NOMGES,

        c.BPCNUM      AS CLI_BPCNUM,
        c.BPCNAM      AS CLI_BPCNAM,
        c.CLINAM      AS CLI_CLINAM,
        c.CLIACT      AS CLI_CLIACT,
        c.NOMACT      AS CLI_NOMACT,
        c.CLICCON     AS REQ_CLI_CLICCON,
        c.CLIPAY      AS REQ_CLI_CLIPAY,

        myval.VALTYPCOD              AS ENT_MY_VALIDATION_CODE,
        ISNULL(valserv.SERVICES, '') AS ENT_VALIDATED_SERVICES,

        COALESCE(cs.EAVDAT, e.CREDAT) AS F_SORTDAT,
        ${EFFECTIVE_CODETA_SQL} AS F_CODETA,
        CAST(CASE WHEN lg.CODETA = 'REF' THEN 1 ELSE 0 END AS BIT) AS F_LEGACY_REF,
        CAST(ISNULL(msv.MY_REQ, 0) AS BIT) AS F_MY_REQUIRED,
        CASE WHEN myval.VALTYPCOD IN ('VAL', 'REF') THEN myval.VALTYPCOD ELSE 'NONE' END AS F_MY_CODE,
        CAST(CASE
            WHEN msv.MY_REQ = 1
             AND ISNULL(myval.VALTYPCOD, 'NONE') NOT IN ('VAL', 'REF')
             AND msv.DONE_COUNT = msv.REQ_COUNT - 1
            THEN 1 ELSE 0
        END AS BIT) AS F_ONLY_ME,
        -- Filtre "En alerte" : même règle que ENT_ALERT_SERVICES (page),
        -- seulement les alertes adressées à l'utilisateur
        CAST(CASE WHEN EXISTS (
            SELECT 1 FROM #ALR a WHERE a.NUMDOS = e.NUMDOS
        ) THEN 1 ELSE 0 END AS BIT) AS F_HAS_ALERT

    INTO #FOLDERS
    FROM dbo.FSAENT e
    INNER JOIN dbo.vw_FsaCurrentStatus cs ON cs.NUMDOS = e.NUMDOS
    LEFT JOIN dbo.FSAGES ges ON ges.NUMGES = e.NUMGES
    LEFT JOIN USERSMANAGER.dbo.USERS uges ON uges.USRID = e.GESUSRID
    LEFT JOIN dbo.FSAGES dem ON dem.NUMGES = e.NUMDEM
    LEFT JOIN dbo.FSACLIENTS c ON c.NUMDOS = e.NUMDOS
    ${LEGACY_JOIN_SQL}
    -- TOP 1 : un poste peut être partagé par plusieurs utilisateurs, un
    -- LEFT JOIN POSITIONS -> USERS dupliquait alors la ligne dossier.
    -- On ne garde que les utilisateurs habilités sur le service demandeur
    -- (FSAGES_UTILISATEURS), en priorité le créateur du dossier.
    OUTER APPLY (
        SELECT TOP 1 u.LSTNAM, u.FSTNAM
        FROM USERSMANAGER.dbo.POSITIONS p
        INNER JOIN USERSMANAGER.dbo.USERS u        ON u.POSID = p.POSID
        INNER JOIN dbo.FSAGES_UTILISATEURS gu      ON gu.USRID = u.USRID
                                                  AND gu.GESID = dem.GESID
        WHERE p.POSCOD = e.NUMDEM
        ORDER BY
            CASE WHEN CONCAT(u.LSTNAM, ' ', u.FSTNAM) = e.CREUSR THEN 0 ELSE 1 END,
            u.USRID
    ) udem
    OUTER APPLY (
        SELECT TOP 1 v.VALTYPCOD
        FROM dbo.FSAVALID v
        INNER JOIN dbo.FSAGES g2 ON g2.NUMGES = v.NUMGES
        INNER JOIN dbo.FSAGES_UTILISATEURS gu ON gu.GESID = g2.GESID
        WHERE v.NUMDOS = e.NUMDOS AND gu.USRID = @USRID_VAL
        ORDER BY v.CREDAT DESC, v.VALIDID DESC
    ) myval
    OUTER APPLY (
        -- #VS = services ayant rendu un avis (vw_FsaValidations, hors DEL)
        SELECT STRING_AGG(vs.SERVGES, ',')
                   WITHIN GROUP (ORDER BY vs.LASTDAT DESC) AS SERVICES
        FROM #VS vs
        WHERE vs.NUMDOS = e.NUMDOS
    ) valserv
    OUTER APPLY (
        SELECT
            COUNT(*) AS REQ_COUNT,
            COUNT(vs.SERVGES) AS DONE_COUNT,
            MAX(CASE WHEN m.SERVGES = @MYSERVGES_VAL THEN 1 ELSE 0 END) AS MY_REQ
        FROM #MSV m
        LEFT JOIN #VS vs ON vs.NUMDOS = m.NUMDOS AND vs.SERVGES = m.SERVGES
        WHERE m.NUMDOS = e.NUMDOS
    ) msv
    WHERE (@DELETED_VAL IS NULL OR e.DELETED = @DELETED_VAL)
      AND (
            @CODETA_VAL IS NULL
            OR (@INVERT_CODETA_VAL = 1 AND cs.CODETA <> @CODETA_VAL)
            OR (@INVERT_CODETA_VAL = 0 AND cs.CODETA = @CODETA_VAL)
          )
      ${extraWhere ? `AND (${extraWhere})` : ""};

    -- Page demandée, complétée des colonnes d'affichage
    SELECT
        f.ENT_NUMDOS, f.ENT_NOMDOS, f.ENT_NOTDOS, f.ENT_CODETA, f.ENT_DESETA,
        f.ENT_DELETED, f.ENT_CREDAT, f.ENT_EAVDAT, f.ENT_IS_OLD,
        f.ENT_GES_GESNAM, f.ENT_GES_NOMGES,
        f.ENT_DEM_NUMDEM, f.ENT_DEM_GESNAM, f.ENT_DEM_NOMGES,
        f.CLI_BPCNUM, f.CLI_BPCNAM, f.CLI_CLINAM, f.CLI_CLIACT, f.CLI_NOMACT,

        -- Champs obligatoires (cf. FsaFolder.REQUIRED côté front) : servent
        -- à la barre de progression de saisie des dossiers brouillons
        f.REQ_CLI_CLICCON,
        f.REQ_CLI_CLIPAY,
        pr.TCLCOD     AS REQ_PRO_TCLCOD,
        pr.ITMFMT     AS REQ_PRO_ITMFMT,
        pr.ITMAPP     AS REQ_PRO_ITMAPP,
        pr.ITMCEP     AS REQ_PRO_ITMCEP,
        pr.ITMCOU     AS REQ_PRO_ITMCOU,
        pr.ITMGAM     AS REQ_PRO_ITMGAM,
        pr.ITMMAR     AS REQ_PRO_ITMMAR,
        pr.ITMQUA     AS REQ_PRO_ITMQUA,
        pr.ITMTYP     AS REQ_PRO_ITMTYP,
        ve.DATMAD     AS REQ_VEN_DATMAD,
        ve.VOLANN     AS REQ_VEN_VOLANN,
        ve.PRIANN     AS REQ_VEN_PRIANN,
        -- Tarifs révisés (badge "Tarif révisé" sur la carte de la liste)
        ve.PRIREV     AS REQ_VEN_PRIREV,
        ve.PRIREV1    AS REQ_VEN_PRIREV1,
        ve.PRIREV2    AS REQ_VEN_PRIREV2,
        ISNULL(nom.NOM_COUNT, 0)     AS REQ_NOM_COUNT,

        f.ENT_MY_VALIDATION_CODE,
        ISNULL(pj.PJ_COUNT, 0)       AS ENT_PJ_COUNT,
        f.ENT_VALIDATED_SERVICES,
        -- Services dont la validation est "en alerte" (badge sur FolderCard,
        -- cf. sql/07_FSAVALID_VALALERT.alter.sql) : alertes reçues, puis
        -- alertes envoyées par le service de l'utilisateur
        ISNULL(alr.SERVICES, '')     AS ENT_ALERT_SERVICES,
        ISNULL(alr.SENT, '')         AS ENT_ALERT_SENT_SERVICES,
        -- Services dont le dernier avis est une validation partielle (VAP) :
        -- segments orange + badge "Validation partielle" sur FolderCard
        ISNULL(vap.SERVICES, '')     AS ENT_PARTIAL_SERVICES,
        -- Dernier avis de chaque service (type, auteur, date), en JSON :
        -- couleur et carte de détail de chaque tiret de la barre de
        -- validation sur FolderCard
        lastval.LAST_VALIDATIONS     AS ENT_LAST_VALIDATIONS,
        CAST(CASE WHEN refval.NUMDOS IS NOT NULL OR f.F_LEGACY_REF = 1 THEN 1 ELSE 0 END AS BIT) AS ENT_IS_REF

    FROM (
        SELECT f.*
        FROM #FOLDERS f
        WHERE ${FOLDER_LIST_FILTERS}
        ORDER BY f.F_SORTDAT DESC, f.ENT_NUMDOS DESC
        OFFSET ISNULL(@OFFSET_VAL, 0) ROWS
        FETCH NEXT ISNULL(@LIMIT_VAL, 2147483647) ROWS ONLY
    ) f
    LEFT JOIN dbo.FSAPRODUITS pr ON pr.NUMDOS = f.ENT_NUMDOS
    LEFT JOIN dbo.FSAVENTES ve ON ve.NUMDOS = f.ENT_NUMDOS
    OUTER APPLY (
        -- Équivalent de FsaPRODUITS.REAL_NOMENCLATURES (ITMCAT renseigné)
        SELECT COUNT(*) AS NOM_COUNT
        FROM dbo.FSANOMENCLATURES n
        WHERE n.NUMDOS = f.ENT_NUMDOS AND NULLIF(n.ITMCAT, '') IS NOT NULL
    ) nom
    -- Fichiers + liens externes (FSALIENS) : un lien compte comme une PJ
    -- (règle "pièce jointe obligatoire" côté front, cf. FsaFolder.havePJ).
    OUTER APPLY (
        SELECT
            (SELECT COUNT(*) FROM dbo.vw_FolderFiles ff WHERE ff.NUMDOS = f.ENT_NUMDOS)
          + (SELECT COUNT(*) FROM dbo.FSALIENS li WHERE li.NUMDOS = f.ENT_NUMDOS AND li.NUMGES IS NULL)
            AS PJ_COUNT
    ) pj
    OUTER APPLY (
        SELECT TOP 1 v4.NUMDOS
        FROM dbo.FSAVALID v4
        WHERE v4.NUMDOS = f.ENT_NUMDOS AND v4.VALTYPCOD = 'REF'
    ) refval
    -- Alertes visibles par l'utilisateur (#ALR, cf. ALERTS_SQL)
    OUTER APPLY (
        SELECT
            STRING_AGG(CASE WHEN a.FROM_ME = 0 THEN a.SERVGES END, ',') AS SERVICES,
            STRING_AGG(CASE WHEN a.FROM_ME = 1 THEN a.SERVGES END, ',') AS SENT
        FROM #ALR a
        WHERE a.NUMDOS = f.ENT_NUMDOS
    ) alr
    OUTER APPLY (
        SELECT STRING_AGG(vp.SERVGES, ',') AS SERVICES
        FROM #VAP vp
        WHERE vp.NUMDOS = f.ENT_NUMDOS
    ) vap
    -- Dernier avis de chaque service (page affichée uniquement)
    OUTER APPLY (
        SELECT (
            SELECT r.SERVGES, r.VALTYPCOD, r.GESNAM, r.CREDAT
            FROM (
                SELECT
                    vw.SERVGES,
                    vw.VALTYPCOD,
                    vw.GESNAM,
                    vw.CREDAT,
                    ROW_NUMBER() OVER (
                        PARTITION BY vw.SERVGES
                        ORDER BY vw.CREDAT DESC, vw.VALIDID DESC
                    ) AS RN
                FROM #VW vw
                WHERE vw.NUMDOS = f.ENT_NUMDOS
                  AND vw.VALTYPCOD NOT IN ('NONE', 'DEL')
            ) r
            WHERE r.RN = 1
            ORDER BY r.CREDAT DESC
            FOR JSON PATH
        ) AS LAST_VALIDATIONS
    ) lastval
    ORDER BY f.F_SORTDAT DESC, f.ENT_NUMDOS DESC;

    -- Compteurs : après filtres / onglet entier
    SELECT
        (SELECT COUNT(*) FROM #FOLDERS f WHERE ${FOLDER_LIST_FILTERS}) AS TOTAL,
        (SELECT COUNT(*) FROM #FOLDERS) AS TOTAL_ALL;
  `;
}

/**
 * Paramètres SQL des filtres/pagination de buildFolderListQuery.
 *
 * @param {object} [filters]
 * @param {number} [filters.page]    - page 1-indexée (avec `limit`)
 * @param {number} [filters.limit]   - taille de page ; omis = tout renvoyer
 * @param {string} [filters.search]  - texte libre (LIKE, insensible casse/accents)
 * @param {string[]} [filters.status]  - CODETA
 * @param {string[]} [filters.clients] - BPCNUM
 * @param {string[]} [filters.dems]    - NUMGES du demandeur
 * @param {string[]} [filters.myval]   - NONE / VAL / REF / ONLY_ME
 * @param {string} [filters.myserv]  - SERVGES de l'utilisateur (filtre "Mes validations")
 * @param {boolean} [filters.alert]  - seulement les dossiers ayant une validation en alerte
 */
function folderListInputs(filters = {}) {
  const { page, limit, search, status, clients, dems, myval, myserv, alert } =
    filters;
  const toJson = (list) => (list?.length ? JSON.stringify(list) : null);

  return {
    SEARCH_VAL: {
      type: sql.NVarChar(210),
      // [ % _ échappés : la saisie est cherchée littéralement
      value: search ? `%${search.replace(/[[%_]/g, "[$&]")}%` : null,
    },
    STATUS_VAL: { type: sql.NVarChar(sql.MAX), value: toJson(status) },
    CLIENTS_VAL: { type: sql.NVarChar(sql.MAX), value: toJson(clients) },
    DEMS_VAL: { type: sql.NVarChar(sql.MAX), value: toJson(dems) },
    MYVAL_VAL: { type: sql.NVarChar(sql.MAX), value: toJson(myval) },
    MYSERVGES_VAL: { type: sql.VarChar(50), value: myserv ?? null },
    ALERT_VAL: { type: sql.Bit, value: alert ? 1 : 0 },
    OFFSET_VAL: {
      type: sql.Int,
      value: limit ? (Math.max(page ?? 1, 1) - 1) * limit : null,
    },
    LIMIT_VAL: { type: sql.Int, value: limit ?? null },
  };
}

/**
 * @returns {{ rows: object[], total: number, totalAll: number }}
 *   rows : la page (ou tous les dossiers filtrés sans `limit`) ;
 *   total : nombre de dossiers après filtres ; totalAll : onglet entier.
 */
function toFolderListResult(result) {
  const counts = result.recordsets?.[1]?.[0] ?? {};
  return {
    rows: result.recordsets?.[0] ?? result.recordset ?? [],
    total: counts.TOTAL ?? 0,
    totalAll: counts.TOTAL_ALL ?? 0,
  };
}

export async function getFsas(USRID, type = "default", filters = {}) {
  const filter = getTypeFilter(type);

  const result = await runQuery({
    moduleUrl: import.meta.url,
    key: `fsa.getFsas.${type}`,
    query: buildFolderListQuery(),
    inputs: {
      CODETA_VAL: { type: sql.VarChar(15), value: filter.CODETA_VAL },
      INVERT_CODETA_VAL: { type: sql.Bit, value: filter.INVERT_CODETA_VAL },
      DELETED_VAL: { type: sql.Bit, value: filter.DELETED_VAL },
      USRID_VAL: { type: sql.Int, value: USRID },
      ...folderListInputs(filters),
    },
  });

  return toFolderListResult(result);
}

export async function getReadOnlyFsas(type = "default", filters = {}) {
  const filter = getTypeFilter(type);

  const result = await runQuery({
    moduleUrl: import.meta.url,
    key: `fsa.getReadOnlyFsas.${type}`,
    query: buildFolderListQuery(),
    inputs: {
      CODETA_VAL: { type: sql.VarChar(15), value: filter.CODETA_VAL },
      INVERT_CODETA_VAL: { type: sql.Bit, value: filter.INVERT_CODETA_VAL },
      DELETED_VAL: { type: sql.Bit, value: filter.DELETED_VAL },
      // Pas d'utilisateur associé à ce mode lecture-seule (comportement
      // identique à l'ancien appel, qui ne passait pas non plus @USRID) :
      // ENT_MY_VALIDATION_CODE ressort systématiquement à NULL.
      USRID_VAL: { type: sql.Int, value: null },
      ...folderListInputs(filters),
    },
  });

  return toFolderListResult(result);
}

/**
 * Dossiers "à moi" pour un gestionnaire (NUMGES) donné.
 *
 * Reprend la logique portée par les anciens paramètres @NUMGES/@VALGES de
 * usp_GetFolders_JSON : un service "validateur" (VALGES=1) voit les
 * dossiers qu'il doit encore valider (vw_FsaServicesMustValidate) ; un
 * service non-validateur voit les dossiers dont il est le gestionnaire
 * (FSAENT.NUMGES). Ce point n'a pas pu être vérifié contre l'implémentation
 * d'origine (non fournie) — à confirmer.
 *
 * Optimisation vs V1.1.0 : l'ancien code appelait ICI usp_GetFolders_JSON
 * (la version DÉTAIL, avec nomenclatures/pj/validations en JSON par ligne)
 * alors que seul le format "liste" (formatFsasJsonList) est utilisé par le
 * contrôleur en sortie — tout le luxe du détail était calculé puis jeté.
 * On appelle désormais directement la requête liste, comme les deux autres
 * fonctions de ce bloc.
 */
export async function getMyFsas(NUMGES, type = "default", filters = {}) {
  const gest = await getGestionnaire(NUMGES);
  if (!gest) throw new Error("DATA_NOT_FOUND");

  const filter = getTypeFilter(type);

  const extraWhere = gest.VALGES
    ? `EXISTS (
         SELECT 1 FROM dbo.vw_FsaServicesMustValidate mv
         WHERE mv.NUMDOS = e.NUMDOS AND mv.NUMGES = @NUMGES_VAL
       )`
    : `e.NUMGES = @NUMGES_VAL`;

  const result = await runQuery({
    moduleUrl: import.meta.url,
    key: `fsa.getMyFsas.${type}.${gest.VALGES ? "val" : "own"}`,
    query: buildFolderListQuery(extraWhere),
    inputs: {
      CODETA_VAL: { type: sql.VarChar(15), value: filter.CODETA_VAL },
      INVERT_CODETA_VAL: { type: sql.Bit, value: filter.INVERT_CODETA_VAL },
      DELETED_VAL: { type: sql.Bit, value: filter.DELETED_VAL },
      NUMGES_VAL: { type: sql.VarChar(15), value: NUMGES },
      USRID_VAL: { type: sql.Int, value: null },
      ...folderListInputs(filters),
    },
  });

  return toFolderListResult(result);
}

/**
 * Liste des dossiers pour l'assistant IA (modules/fsa/assistant/tools.js),
 * même requête que getFsas, avec deux restrictions écrites en SQL fixe
 * (seules les valeurs sont paramétrées) :
 *
 * - Brouillons : visibles seulement par leur créateur (GESUSRID), par les
 *   postes gestionnaire/demandeur de l'utilisateur, ou si `seeAllDrafts`
 *   (DEV / SUPERADMIN) — règle du mode opératoire, plus stricte que la liste
 *   actuelle de l'appli : l'assistant ne doit jamais en montrer plus.
 * - `pendingService` : dossiers dont ce service (SERVGES) doit rendre un avis
 *   (#MSV, conditions de validation) et dont le dernier événement du service
 *   n'est ni VAL ni REF — même règle que vw_FsaCurrentStatus (une VAP, un
 *   avis supprimé ou aucun avis laissent le service en attente).
 *
 * @param {number|null} USRID
 * @param {"default"|"archive"|"delete"|"all"} type
 * @param {object} filters - cf. folderListInputs
 * @param {object} scope
 * @param {string[]} scope.postes - postes (NUMGES) de l'utilisateur
 * @param {boolean} scope.seeAllDrafts
 * @param {string|null} [scope.pendingService]
 */
export async function getAssistantFsas(
  USRID,
  type = "default",
  filters = {},
  { postes = [], seeAllDrafts = false, pendingService = null } = {},
) {
  const filter = getTypeFilter(type);

  const draftWhere = `
        cs.CODETA <> 'BRO'
        OR @SEEALLDRAFTS_VAL = 1
        OR e.GESUSRID = @USRID_VAL
        OR e.NUMGES IN (SELECT value FROM OPENJSON(@POSTES_VAL))
        OR e.NUMDEM IN (SELECT value FROM OPENJSON(@POSTES_VAL))`;

  const pendingWhere = `
        EXISTS (SELECT 1 FROM #MSV m WHERE m.NUMDOS = e.NUMDOS AND m.SERVGES = @PENDSRV_VAL)
        AND NOT EXISTS (
            SELECT 1
            FROM (
                SELECT TOP 1 v.VALTYPCOD
                FROM dbo.FSAVALID v
                INNER JOIN dbo.FSAGES g ON g.NUMGES = v.NUMGES
                WHERE v.NUMDOS = e.NUMDOS AND g.SERVGES = @PENDSRV_VAL
                ORDER BY v.CREDAT DESC, v.VALIDID DESC
            ) l
            WHERE l.VALTYPCOD IN ('VAL', 'REF'))`;

  const extraWhere = pendingService
    ? `(${draftWhere}) AND (${pendingWhere})`
    : draftWhere;

  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: buildFolderListQuery(extraWhere),
    inputs: {
      CODETA_VAL: { type: sql.VarChar(15), value: filter.CODETA_VAL },
      INVERT_CODETA_VAL: { type: sql.Bit, value: filter.INVERT_CODETA_VAL },
      DELETED_VAL: { type: sql.Bit, value: filter.DELETED_VAL },
      USRID_VAL: { type: sql.Int, value: USRID ?? null },
      SEEALLDRAFTS_VAL: { type: sql.Bit, value: seeAllDrafts ? 1 : 0 },
      POSTES_VAL: {
        type: sql.NVarChar(sql.MAX),
        value: JSON.stringify(postes.filter(Boolean)),
      },
      PENDSRV_VAL: { type: sql.VarChar(50), value: pendingService ?? null },
      ...folderListInputs(filters),
    },
  });

  return toFolderListResult(result);
}

/**
 * Options des filtres de la liste (statuts, clients, demandeurs), calculées
 * sur TOUS les dossiers de l'onglet — la liste n'en charge qu'une page.
 *
 * MYVAL_COUNT : nombre de dossiers de l'onglet que le service `myserv` doit
 * valider (affichage du filtre "Mes validations").
 */
export async function getFolderFilters(
  type = "default",
  myserv = null,
  USRID = null,
) {
  const filter = getTypeFilter(type);

  const result = await runQuery({
    moduleUrl: import.meta.url,
    key: `fsa.getFolderFilters.${type}`,
    query: `
      SET NOCOUNT ON;
      ${LEGACY_STATUS_SQL}
      ${LAST_VALIDATIONS_SQL}
      ${PARTIAL_VALIDATIONS_SQL}
      ${ALERTS_SQL}

      SELECT e.NUMDOS, e.NUMDEM, ${EFFECTIVE_CODETA_SQL} AS CODETA,
             COALESCE(lg.DESETA, cs.DESETA) AS DESETA
      INTO #TAB
      FROM dbo.FSAENT e
      INNER JOIN dbo.vw_FsaCurrentStatus cs ON cs.NUMDOS = e.NUMDOS
      ${LEGACY_JOIN_SQL}
      WHERE (@DELETED_VAL IS NULL OR e.DELETED = @DELETED_VAL)
        AND (
              @CODETA_VAL IS NULL
              OR (@INVERT_CODETA_VAL = 1 AND cs.CODETA <> @CODETA_VAL)
              OR (@INVERT_CODETA_VAL = 0 AND cs.CODETA = @CODETA_VAL)
            );

      -- Un libellé par CODETA (statut effectif : un archivé est REF/VAL),
      -- celui de FSASTA en priorité ; plus le pseudo-statut VAP "Validé
      -- partiellement" s'il concerne au moins un dossier de l'onglet
      SELECT st.CODETA, st.DESETA
      FROM (
          SELECT t.CODETA, COALESCE(MAX(s.DESETA), MAX(t.DESETA)) AS DESETA
          FROM #TAB t
          LEFT JOIN dbo.FSASTA s ON s.CODETA = t.CODETA
          GROUP BY t.CODETA

          UNION ALL

          SELECT 'VAP', N'Validé partiellement'
          WHERE EXISTS (
              SELECT 1 FROM #TAB t
              WHERE ${hasPartialSql("t.NUMDOS", "t.CODETA")}
          )
      ) st
      ORDER BY st.DESETA;

      -- Un libellé par code client (le plus fréquent)
      SELECT c.BPCNUM, MAX(c.BPCNAM) AS BPCNAM
      FROM #TAB t
      INNER JOIN dbo.FSACLIENTS c ON c.NUMDOS = t.NUMDOS
      WHERE NULLIF(c.BPCNUM, '') IS NOT NULL
      GROUP BY c.BPCNUM
      ORDER BY MAX(c.BPCNAM), c.BPCNUM;

      -- Libellé = titulaire actuel du poste, à défaut le nom du gestionnaire
      SELECT d.NUMGES,
             COALESCE(NULLIF(CONCAT(u.LSTNAM, ' ', u.FSTNAM), ' '), g.NOMGES, d.NUMGES) AS GESNAM
      FROM (SELECT DISTINCT NUMDEM AS NUMGES FROM #TAB WHERE NUMDEM IS NOT NULL) d
      LEFT JOIN dbo.FSAGES g ON g.NUMGES = d.NUMGES
      OUTER APPLY (
          SELECT TOP 1 us.LSTNAM, us.FSTNAM
          FROM USERSMANAGER.dbo.POSITIONS p
          INNER JOIN USERSMANAGER.dbo.USERS us ON us.POSID = p.POSID
          WHERE p.POSCOD = d.NUMGES
          ORDER BY us.USRID
      ) u
      ORDER BY GESNAM;

      SELECT COUNT(DISTINCT mv.NUMDOS) AS MYVAL_COUNT
      FROM dbo.vw_FsaServicesMustValidate mv
      INNER JOIN #TAB t ON t.NUMDOS = mv.NUMDOS
      WHERE mv.SERVGES = @MYSERVGES_VAL;

      -- Dossiers en alerte pour l'utilisateur : même règle que le filtre
      -- "En alerte" (FOLDER_LIST_FILTERS / F_HAS_ALERT), ni brouillon ni validé
      SELECT COUNT(*) AS ALERT_COUNT
      FROM #TAB t
      WHERE t.CODETA NOT IN ('BRO', 'VAL')
        AND EXISTS (SELECT 1 FROM #ALR a WHERE a.NUMDOS = t.NUMDOS);
    `,
    inputs: {
      CODETA_VAL: { type: sql.VarChar(15), value: filter.CODETA_VAL },
      INVERT_CODETA_VAL: { type: sql.Bit, value: filter.INVERT_CODETA_VAL },
      DELETED_VAL: { type: sql.Bit, value: filter.DELETED_VAL },
      MYSERVGES_VAL: { type: sql.VarChar(50), value: myserv ?? null },
      USRID_VAL: { type: sql.Int, value: USRID ?? null },
    },
  });

  const [STATUS = [], CLIENTS = [], DEMS = [], counts = [], alerts = []] =
    result.recordsets ?? [];

  return {
    STATUS,
    CLIENTS,
    DEMS,
    MYVAL_COUNT: counts[0]?.MYVAL_COUNT ?? 0,
    ALERT_COUNT: alerts[0]?.ALERT_COUNT ?? 0,
  };
}

/* -------------------------------------------------------------------------- */
/*                     DOSSIER — Requête "détail" (un NUMDOS)                 */
/* -------------------------------------------------------------------------- */

// #LEGACY limité au dossier demandé : même statut repris que la liste.
const FOLDER_HEADER_QUERY = `
    SET NOCOUNT ON;
    ${legacyStatusSql("CAST(s.NumDossier AS VARCHAR(50)) = @NUMDOS")}

    SELECT
        e.ENTID           AS ENT_ENTID,
        e.APPVRS          AS ENT_APPVRS,
        CAST(CASE WHEN e.APPVRS = '${LEGACY_APPVRS}' THEN 1 ELSE 0 END AS BIT) AS ENT_IS_OLD,
        e.NUMDOS          AS ENT_NUMDOS,
        e.NUMDOSBAS       AS ENT_NUMDOSBAS,
        e.NOMDOS          AS ENT_NOMDOS,

        t.TYPID           AS ENT_TYPDOSID,
        e.TYPDOS          AS ENT_TYPDOS,
        t.TYDOSN          AS ENT_TYPDOSN,

        e.GESUSRID        AS ENT_GESUSRID,

        e.GESUSRID                              AS ENT_GES_USRID,
        ges.GESID                                AS ENT_GES_GESID,
        ges.NUMGES                               AS ENT_GES_NUMGES,
        ges.NOMGES                               AS ENT_GES_NOMGES,
        ges.VALGES                               AS ENT_GES_VALGES,
        ges.CREGES                               AS ENT_GES_CREGES,
        ges.SERVGES                              AS ENT_GES_SERVGES,
        -- Dossiers repris : repli sur le créateur d'origine (cf. liste)
        COALESCE(NULLIF(CONCAT(uges.LSTNAM, ' ', uges.FSTNAM), ' '), e.CREUSR) AS ENT_GES_GESNAM,
        ges.CREUSR                               AS ENT_GES_CREUSR,
        ges.CREDAT                               AS ENT_GES_CREDAT,
        ges.MODUSR                               AS ENT_GES_MODUSR,
        ges.MODDAT                               AS ENT_GES_MODDAT,

        udem.USRID                               AS ENT_DEM_USRID,
        dem.GESID                                AS ENT_DEM_GESID,
        dem.NUMGES                                AS ENT_DEM_NUMGES,
        e.NUMDEM                                 AS ENT_DEM_NUMDEM,
        dem.NOMGES                               AS ENT_DEM_NOMGES,
        dem.VALGES                               AS ENT_DEM_VALGES,
        dem.CREGES                               AS ENT_DEM_CREGES,
        dem.SERVGES                              AS ENT_DEM_SERVGES,
        CASE
            WHEN e.APPVRS = '${LEGACY_APPVRS}' THEN e.CREUSR
            ELSE CONCAT(udem.LSTNAM, ' ', udem.FSTNAM)
        END                                      AS ENT_DEM_GESNAM,
        dem.CREUSR                               AS ENT_DEM_CREUSR,
        dem.CREDAT                               AS ENT_DEM_CREDAT,
        dem.MODUSR                               AS ENT_DEM_MODUSR,
        dem.MODDAT                               AS ENT_DEM_MODDAT,

        cs.STAID          AS ENT_STAID,
        cs.CODETA         AS ENT_CODETA,
        COALESCE(lg.DESETA, cs.DESETA) AS ENT_DESETA,

        e.NOTDOS          AS ENT_NOTDOS,
        e.CREUSR          AS ENT_CREUSR,
        e.CREDAT          AS ENT_CREDAT,
        cs.EAVDAT         AS ENT_EAVDAT,
        e.MODUSR          AS ENT_MODUSR,
        e.MODDAT          AS ENT_MODDAT,
        e.DELETED         AS ENT_DELETED,
        e.INNO            AS ENT_INNO,

        c.CLIENTID        AS CLI_CLIENTID,
        c.NUMDOS          AS CLI_NUMDOS,
        c.CLIEXI          AS CLI_CLIEXI,
        c.BPCNUM          AS CLI_BPCNUM,
        c.BPCNAM          AS CLI_BPCNAM,
        pay.PAYSID                    AS CLI_PAY_PAYSID,
        CAST(NULL AS VARCHAR(50))     AS CLI_PAY_NUMDOS,
        pay.CLIPAY                    AS CLI_PAY_CLIPAY,
        pay.CLIPAYN                   AS CLI_PAY_CLIPAYN,
        c.CLIACT          AS CLI_CLIACT,
        c.NOMACT          AS CLI_NOMACT,
        c.CLICCON         AS CLI_CLICCON,
        c.CLINAM          AS CLI_CLINAM,
        c.CLIMAIL         AS CLI_CLIMAIL,
        c.CLITEL          AS CLI_CLITEL,
        c.CLINOT          AS CLI_CLINOT,

        pr.PRODUITID      AS NOMS_PRODUITID,
        pr.NUMDOS         AS NOMS_NUMDOS,
        pr.TCLCOD         AS NOMS_TCLCOD,
        pr.CATNOM         AS NOMS_CATNOM,
        pr.ITMREF         AS NOMS_ITMREF,
        pr.ITMDES         AS NOMS_ITMDES,
        pr.ITMFMT         AS NOMS_ITMFMT,
        pr.DESFMT         AS NOMS_DESFMT,
        pr.CENTFMT        AS NOMS_CENTFMT,
        pr.ITMMAR         AS NOMS_ITMMAR,
        pr.DESMAR         AS NOMS_DESMAR,
        pr.ITMGAM         AS NOMS_ITMGAM,
        pr.DESGAM         AS NOMS_DESGAM,
        pr.ITMAPP         AS NOMS_ITMAPP,
        pr.DESAPP         AS NOMS_DESAPP,
        pr.ITMCEP         AS NOMS_ITMCEP,
        pr.DESCEP         AS NOMS_DESCEP,
        pr.ITMCOU         AS NOMS_ITMCOU,
        pr.DESCOU         AS NOMS_DESCOU,
        pr.ITMQUA         AS NOMS_ITMQUA,
        pr.DESQUA         AS NOMS_DESQUA,
        pr.ITMTYP         AS NOMS_ITMTYP,
        pr.DESTYP         AS NOMS_DESTYP,
        pr.ITMSPT         AS NOMS_ITMSPT,
        pr.DESSPT         AS NOMS_DESSPT,
        pr.ITMMIL         AS NOMS_ITMMIL,
        pr.CODCHADOM      AS NOMS_CODCHADOM,
        pr.CHADOM         AS NOMS_CHADOM,
        pr.CODDESALC      AS NOMS_CODDESALC,
        pr.CODBOIS        AS NOMS_CODBOIS,
        pr.MEDAIL         AS NOMS_MEDAIL,
        pr.ITMCON         AS NOMS_ITMCON,
        pr.ITMNOT         AS NOMS_ITMNOT,

        ve.VENTEID        AS VEN_VENTEID,
        ve.DATMAD         AS VEN_DATMAD,
        ve.ONESHO         AS VEN_ONESHO,
        ve.VOLANN         AS VEN_VOLANN,
        ve.VOLANN1        AS VEN_VOLANN1,
        ve.VOLANN2        AS VEN_VOLANN2,
        ve.VOLTIR         AS VEN_VOLTIR,
        ve.PRIANN         AS VEN_PRIANN,
        ve.PRIANN1        AS VEN_PRIANN1,
        ve.PRIANN2        AS VEN_PRIANN2,
        ve.PRIREV         AS VEN_PRIREV,
        ve.PRIREV1        AS VEN_PRIREV1,
        ve.PRIREV2        AS VEN_PRIREV2,
        ve.REVNOT         AS VEN_REVNOT,
        ve.REVNOT1        AS VEN_REVNOT1,
        ve.REVNOT2        AS VEN_REVNOT2,
        ve.PVC            AS VEN_PVC,
        ve.VENNOT         AS VEN_VENNOT,
        ve.FRANCO         AS VEN_FRANCO,
        ve.FDC            AS VEN_FDC,
        ve.AFA            AS VEN_AFA,
        ve.AFANOT         AS VEN_AFANOT

    FROM dbo.FSAENT e
    INNER JOIN dbo.vw_FsaCurrentStatus cs ON cs.NUMDOS = e.NUMDOS
    LEFT JOIN dbo.FSATYP t ON t.TYPDOS = e.TYPDOS
    LEFT JOIN dbo.FSAGES ges ON ges.NUMGES = e.NUMGES
    LEFT JOIN USERSMANAGER.dbo.USERS uges ON uges.USRID = e.GESUSRID
    LEFT JOIN dbo.FSAGES dem ON dem.NUMGES = e.NUMDEM
    OUTER APPLY (
        SELECT TOP 1 u.USRID, u.LSTNAM, u.FSTNAM
        FROM USERSMANAGER.dbo.POSITIONS p
        INNER JOIN USERSMANAGER.dbo.USERS u        ON u.POSID = p.POSID
        INNER JOIN dbo.FSAGES_UTILISATEURS gu      ON gu.USRID = u.USRID
                                                  AND gu.GESID = dem.GESID
        WHERE p.POSCOD = e.NUMDEM
        ORDER BY
            CASE WHEN CONCAT(u.LSTNAM, ' ', u.FSTNAM) = e.CREUSR THEN 0 ELSE 1 END,
            u.USRID
    ) udem
    LEFT JOIN dbo.FSACLIENTS c ON c.NUMDOS = e.NUMDOS
    LEFT JOIN dbo.FSAPAYS pay ON pay.CLIPAY = c.CLIPAY
    LEFT JOIN dbo.FSAPRODUITS pr ON pr.NUMDOS = e.NUMDOS
    LEFT JOIN dbo.FSAVENTES ve ON ve.NUMDOS = e.NUMDOS
    ${LEGACY_JOIN_SQL}
    WHERE e.NUMDOS = @NUMDOS;
`;

const FOLDER_NOMENCLATURES_QUERY = `
    SELECT
        NOMENCLATUREID AS NOMS_NOM_NOMENCLATUREID,
        NUMDOS         AS NOMS_NOM_NUMDOS,
        LINDOS         AS NOMS_NOM_LINDOS,
        CLEDOS         AS NOMS_NOM_CLEDOS,
        ITMCAT         AS NOMS_NOM_ITMCAT,
        DESCAT         AS NOMS_NOM_DESCAT,
        ITMREF         AS NOMS_NOM_ITMREF,
        ITMDES         AS NOMS_NOM_ITMDES,
        BASQTY         AS NOMS_NOM_BASQTY,
        CPNITMREF      AS NOMS_NOM_CPNITMREF,
        CPNITMDES      AS NOMS_NOM_CPNITMDES,
        BOMUOM         AS NOMS_NOM_BOMUOM,
        BOMSTUCOE      AS NOMS_NOM_BOMSTUCOE,
        BOMQTY         AS NOMS_NOM_BOMQTY,
        LIKQTY         AS NOMS_NOM_LIKQTY,
        STU            AS NOMS_NOM_STU,
        ITMMIL         AS NOMS_NOM_ITMMIL,
        ITMMILN        AS NOMS_NOM_ITMMILN,
        NOTLINC        AS NOMS_NOM_NOTLINC,
        NOTDOS         AS NOMS_NOM_NOTDOS
    FROM dbo.FSANOMENCLATURES
    WHERE NUMDOS = @NUMDOS
    ORDER BY NOMENCLATUREID;
`;

// dbo.vw_FolderFiles unifie déjà FSAPJ (ancien système) et la table
// ATTACHMENTS partagée (nouveau système, non utilisé pour l'écriture FSA
// pour l'instant, cf. décision produit) — on la réutilise telle quelle pour
// la lecture, sans rien avoir à ajouter.
const FOLDER_PJS_QUERY = `
    SELECT
        ID, FILECODE, APPCODE, ENTITYTYPE, ENTITYID, ORIGINALNAME, STOREDNAME,
        RELATIVEPATH, MIMETYPE, EXTENSION, COMPRESSED, ORIGINALSIZEBYTES,
        SIZEBYTES, STATUS, UPLOADEDBY, CREATEDAT, DELETEDAT
    FROM dbo.vw_FolderFiles
    WHERE NUMDOS = @NUMDOS;
`;

// Liens externes (Drive, SharePoint...) — cf. sql/03 et 04_FSALIENS*.sql.
// NUMGES NULL = lien du dossier ; renseigné = lien de la pré-validation de
// ce gestionnaire (même clé que les fichiers de validation, NUMDOS/NUMGES).
const FOLDER_LIENS_QUERY = `
    SELECT LIENID, NUMDOS, LIENURL, LIENNOM, CREUSR, CREDAT
    FROM dbo.FSALIENS
    WHERE NUMDOS = @NUMDOS AND NUMGES IS NULL
    ORDER BY LIENID;
`;

const VALIDATION_LIENS_QUERY = `
    SELECT LIENID, NUMDOS, NUMGES, LIENURL, LIENNOM, CREUSR, CREDAT
    FROM dbo.FSALIENS
    WHERE NUMDOS = @NUMDOS AND NUMGES IS NOT NULL
    ORDER BY LIENID;
`;

const FOLDER_VALIDATIONS_QUERY = `
    SELECT
        VALIDID     AS VAL_VALIDID,
        NUMDOS      AS VAL_NUMDOS,
        GES_GESID   AS VAL_GES_GESID,
        GES_NUMGES  AS VAL_GES_NUMGES,
        GES_NOMGES  AS VAL_GES_NOMGES,
        GES_VALGES  AS VAL_GES_VALGES,
        GES_CREGES  AS VAL_GES_CREGES,
        GES_SERVGES AS VAL_GES_SERVGES,
        GES_GESNAM  AS VAL_GES_GESNAM,
        CREUSR      AS VAL_GES_CREUSR,
        CREDAT      AS VAL_GES_CREDAT,
        VALTYPID    AS VAL_TYP_VALTYPID,
        VALTYPCOD   AS VAL_TYP_VALTYPCOD,
        VALTYPNOM   AS VAL_TYP_VALTYPNOM,
        VALNOT      AS VAL_VALNOT,
        CREDAT      AS VAL_CREDAT,
        CREUSR      AS VAL_CREUSR,
        -- Validation en alerte (sql/07_FSAVALID_VALALERT.alter.sql) : lue
        -- directement dans FSAVALID pour ne pas modifier la vue.
        ISNULL(alt.VALALERT, 0) AS VAL_VALALERT,
        -- Destinataire de l'alerte (sql/08_FSAVALID_VALALERT_TARGET.alter.sql)
        ISNULL(alt.VALALERTTGT, 'ALL') AS VAL_VALALERTTGT,
        alt.VALALERTSRV AS VAL_VALALERTSRV,
        ISNULL(alt.FOR_ME, 0) AS VAL_VALALERT_FORME,
        ISNULL(alt.FROM_ME, 0) AS VAL_VALALERT_FROMME
    FROM dbo.vw_FsaValidations AS vw
    OUTER APPLY (
        SELECT
            fv.VALALERT, fv.VALALERTTGT, fv.VALALERTSRV,
            CAST(CASE WHEN ${alertForMeSql("fv")} THEN 1 ELSE 0 END AS BIT) AS FOR_ME,
            CAST(CASE WHEN ${alertFromMySql("fv")} THEN 1 ELSE 0 END AS BIT) AS FROM_ME
        FROM dbo.FSAVALID AS fv
        WHERE fv.VALIDID = vw.VALIDID
    ) alt
    WHERE NUMDOS = @NUMDOS
    ORDER BY CREDAT;
`;

const FOLDER_VALIDATIONS_FILES_QUERY = `
    SELECT
        ID,
        FILECODE,
        APPCODE,
        ENTITYTYPE,
        ENTITYID,
        ORIGINALNAME,
        STOREDNAME,
        RELATIVEPATH,
        MIMETYPE,
        EXTENSION,
        COMPRESSED,
        ORIGINALSIZEBYTES,
        SIZEBYTES,
        CHECKSUMSHA256,
        STATUS,
        UPLOADEDBY,
        CREATEDAT,
        DELETEDAT
    FROM dbo.vw_ValidationFiles
    WHERE NUMDOS = @NUMDOS;
`;

/**
 * Détail complet d'un dossier. Remplace `EXEC usp_GetFolders_JSON`.
 *
 * Optimisation vs l'ancienne procédure : 4 requêtes simples et indexées
 * (header 1 ligne + 3 listes filles) plutôt qu'une seule requête à base de
 * sous-requêtes corrélées FOR JSON par ligne — un dossier avec beaucoup de
 * nomenclatures/PJ/validations ne fait plus exploser le travail du moteur
 * SQL sur la ligne d'en-tête. modules/fsa/utils.js recompose exactement la
 * même forme de JSON qu'avant à partir de ces 4 recordsets.
 *
 * NB (limite connue, cf. sql/02_views.sql) : les validations renvoient
 * toujours PJS: [] — FSAPJ n'a pas de colonne pour rattacher une pièce
 * jointe à une validation précise dans le schéma fourni.
 */
/**
 * @param {string} NUMDOS
 * @param {number|null} [USRID] - utilisateur courant : sert à savoir quelles
 *   alertes lui sont adressées (VAL_VALALERT_FORME). Sans lui, seules les
 *   alertes "tout le monde" le concernent.
 */
export async function getFsa(NUMDOS, USRID = null) {
  const inputs = { NUMDOS: { type: sql.VarChar(50), value: NUMDOS } };

  const [
    header,
    nomenclatures,
    pjs,
    liens,
    validations,
    validationsPjs,
    validationsLiens,
  ] = await Promise.all([
    runQuery({
      moduleUrl: import.meta.url,
      key: "fsa.getFsa.header",
      query: FOLDER_HEADER_QUERY,
      inputs,
      errorIfEmpty: "DATA_NOT_FOUND",
    }),
    runQuery({
      moduleUrl: import.meta.url,
      key: "fsa.getFsa.nomenclatures",
      query: FOLDER_NOMENCLATURES_QUERY,
      inputs,
    }),
    runQuery({
      moduleUrl: import.meta.url,
      key: "fsa.getFsa.pjs",
      query: FOLDER_PJS_QUERY,
      inputs,
    }),
    runQuery({
      moduleUrl: import.meta.url,
      key: "fsa.getFsa.liens",
      query: FOLDER_LIENS_QUERY,
      inputs,
    }),
    runQuery({
      moduleUrl: import.meta.url,
      key: "fsa.getFsa.validations",
      query: FOLDER_VALIDATIONS_QUERY,
      inputs: {
        ...inputs,
        USRID_VAL: { type: sql.Int, value: USRID ?? null },
      },
    }),
    runQuery({
      moduleUrl: import.meta.url,
      key: "fsa.getFsa.validations.files",
      query: FOLDER_VALIDATIONS_FILES_QUERY,
      inputs,
    }),
    runQuery({
      moduleUrl: import.meta.url,
      key: "fsa.getFsa.validations.liens",
      query: VALIDATION_LIENS_QUERY,
      inputs,
    }),
  ]);

  return {
    header: header.recordset,
    nomenclatures: nomenclatures.recordset,
    pjs: pjs.recordset,
    liens: liens.recordset,
    validations: validations.recordset,
    validationsPjs: validationsPjs.recordset,
    validationsLiens: validationsLiens.recordset,
  };
}

/* -------------------------------------------------------------------------- */
/*                                GESTIONNAIRES                               */
/* -------------------------------------------------------------------------- */

// Une ligne par (service, utilisateur habilité) — remplace vw_FsaGests.
// INNER JOIN volontaire sur FSAGES_UTILISATEURS/USERS : un service sans
// aucun utilisateur habilité ne ressortait déjà pas de l'ancienne vue
// (formatGestionnaires regroupe par USRID), on garde ce comportement.
//
// `includeWithoutUsers` : LEFT JOIN pour faire aussi ressortir les services
// FSAGES sans aucun utilisateur habilité (ex. créés par la reprise APP_FSA,
// étape 4.1, qui n'alimente pas FSAGES_UTILISATEURS). Sans ça, l'écran
// Paramètres > Gestionnaires les classe à tort en « Potentiels ».
function gestionnairesQuery(
  extraWhere = "",
  { includeWithoutUsers = false } = {},
) {
  const join = includeWithoutUsers ? "LEFT JOIN" : "INNER JOIN";
  return `
    SELECT
        g.GESID,
        g.NUMGES,
        g.NOMGES,
        g.VALGES,
        g.CREGES,
        g.SERVGES,
        g.CREUSR,
        g.CREDAT,
        g.MODUSR,
        g.MODDAT,
        gu.USRID,
        CONCAT(u.LSTNAM, ' ', u.FSTNAM) AS GESNAM
    FROM dbo.FSAGES g
    ${join} dbo.FSAGES_UTILISATEURS gu ON gu.GESID = g.GESID
    ${join} USERSMANAGER.dbo.USERS u ON u.USRID = gu.USRID
    ${extraWhere ? `WHERE ${extraWhere}` : ""}
    ORDER BY g.NOMGES;
  `;
}

export async function getGestionnaire(NUMGES) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: gestionnairesQuery("g.NUMGES = @NUMGES"),
    inputs: { NUMGES: { type: sql.VarChar(15), value: NUMGES } },
  });

  return result.recordset[0];
}

export async function getGestionnaires() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: gestionnairesQuery("", { includeWithoutUsers: true }),
  });

  return result.recordset;
}

/**
 * Postes (FSAGES) auxquels l'utilisateur est rattaché via
 * FSAGES_UTILISATEURS — y compris ceux qui ne sont pas son poste
 * USERSMANAGER (cas d'une personne qui en remplace une autre). Alimente le
 * sélecteur « Agir en tant que » du front.
 */
export async function getMyGestionnaires(USRID) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT DISTINCT g.NUMGES, g.NOMGES, g.SERVGES, g.VALGES, g.CREGES
      FROM dbo.FSAGES g
      INNER JOIN dbo.FSAGES_UTILISATEURS gu ON gu.GESID = g.GESID
      WHERE gu.USRID = @USRID
      ORDER BY g.NOMGES;
    `,
    inputs: { USRID: { type: sql.Int, value: USRID } },
  });

  return result.recordset;
}

/** L'utilisateur est-il rattaché au poste NUMGES (FSAGES_UTILISATEURS) ? */
export async function isUserInGestionnaire(USRID, NUMGES) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT TOP 1 g.SERVGES
      FROM dbo.FSAGES g
      INNER JOIN dbo.FSAGES_UTILISATEURS gu ON gu.GESID = g.GESID
      WHERE gu.USRID = @USRID AND g.NUMGES = @NUMGES;
    `,
    inputs: {
      USRID: { type: sql.Int, value: USRID },
      NUMGES: { type: sql.VarChar(15), value: NUMGES },
    },
  });

  return result.recordset.length > 0;
}

export async function getStatusGest(USRID) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: gestionnairesQuery("gu.USRID = @USRID"),
    inputs: { USRID: { type: sql.Int, value: USRID } },
  });

  return result.recordset;
}

export async function getGestionnairesByPosCod(NUMGES) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT
        CONCAT(umu.LSTNAM, ' ', umu.FSTNAM) AS GESNAM
        FROM [dbo].[FSAGES] AS g
        LEFT JOIN [USERSMANAGER].dbo.POSITIONS ump
        ON ump.POSCOD = g.NUMGES
        LEFT JOIN [USERSMANAGER].dbo.USERS umu
        ON umu.POSID = ump.POSID
        WHERE umu.USRID IS NOT NULL AND NUMGES = @NUMGES
        ORDER BY g.NOMGES
    `,
    inputs: { NUMGES: { type: sql.VarChar(15), value: NUMGES } },
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function getServices() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT
        [GESID],
        [NUMGES],
        [NOMGES],
        [VALGES],
        [CREGES],
        [SERVGES],
        CONCAT(umu.LSTNAM, ' ', umu.FSTNAM) AS GESNAM,
        g.[CREUSR] AS CREUSR,
        g.[CREDAT] AS CREDAT,
        [MODUSR],
        [MODDAT]
        FROM [dbo].[FSAGES] AS g
        LEFT JOIN [USERSMANAGER].dbo.Positions ump
        ON ump.POSCOD = g.NUMGES
        LEFT JOIN [USERSMANAGER].dbo.Users umu
        ON umu.POSID = ump.POSID
        WHERE g.VALGES = 1 AND umu.USRID IS NOT NULL;
    `,
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

/**
 * Remplace vw_FsaCanDeleteGest.
 * Hypothèse (à confirmer) : un service est supprimable s'il n'a aucun
 * dossier rattaché, aucune validation enregistrée, et aucune condition de
 * validation définie.
 */
export async function getCanDelGests() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT
        g.GESID, g.NUMGES, g.NOMGES, g.VALGES, g.CREGES, g.SERVGES,
        g.CREUSR, g.CREDAT, g.MODUSR, g.MODDAT,
        gu.USRID,
        CONCAT(u.LSTNAM, ' ', u.FSTNAM) AS GESNAM,
        CAST(CASE WHEN
            NOT EXISTS (SELECT 1 FROM dbo.FSAENT e WHERE e.NUMGES = g.NUMGES)
            AND NOT EXISTS (SELECT 1 FROM dbo.FSAVALID v WHERE v.NUMGES = g.NUMGES)
            AND NOT EXISTS (SELECT 1 FROM dbo.FSAVALCNDSET c WHERE c.NUMGES = g.NUMGES)
          THEN 1 ELSE 0 END AS BIT) AS CanDelete
      FROM dbo.FSAGES g
      INNER JOIN dbo.FSAGES_UTILISATEURS gu ON gu.GESID = g.GESID
      INNER JOIN USERSMANAGER.dbo.USERS u ON u.USRID = gu.USRID
      ORDER BY g.NOMGES;
    `,
  });

  return result.recordset;
}

/* -------------------------------------------------------------------------- */
/*                              MUST-VALIDATE / EMAILS                        */
/* -------------------------------------------------------------------------- */

export async function getGestsMustValidate() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      EXEC usp_UpdateFsaConditionResults;

      -- LATE identique pour toutes les lignes NUMGES d'un même (NUMDOS, SERVGES)
      -- (cf. vw_FsaServicesMustValidate : ne dépend que du service, pas du
      -- gestionnaire précis) — le DISTINCT sur les 3 colonnes ne réintroduit
      -- donc pas de doublons.
      SELECT DISTINCT NUMDOS, SERVGES, LATE
      FROM dbo.vw_FsaServicesMustValidate
      ORDER BY NUMDOS, SERVGES;
    `,
  });

  return result.recordset ?? [];
}

export async function getGestsMustValidateByNumDos(NUMDOS) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      EXEC usp_UpdateFsaConditionResults;

      SELECT DISTINCT NUMDOS, SERVGES, LATE
      FROM dbo.vw_FsaServicesMustValidate
      WHERE NUMDOS = @NUMDOS
      ORDER BY NUMDOS, SERVGES;
    `,
    inputs: { NUMDOS: { type: sql.VarChar(50), value: NUMDOS } },
  });

  return result.recordset ?? [];
}

export async function getValEmails(NUMDOS = null, NUMGES = null) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      EXEC usp_UpdateFsaConditionResults;

      SELECT DISTINCT
          u.EMAIL,
          CONCAT(u.LSTNAM, ' ', u.FSTNAM) AS GESNAM,
          r.NUMDOS
      FROM (
          SELECT DISTINCT
              s.NUMGES,
              s.NUMDOS
          FROM dbo.vw_FsaServicesMustValidate AS s
          LEFT JOIN dbo.vw_FsaValidations AS v
              ON v.GES_SERVGES = s.SERVGES
              AND v.NUMDOS = s.NUMDOS
          INNER JOIN dbo.FSAENT e
              ON e.NUMDOS = s.NUMDOS
          INNER JOIN dbo.vw_FsaCurrentStatus cs
              ON cs.NUMDOS = e.NUMDOS
          WHERE v.GES_NUMGES IS NULL
            AND e.DELETED = 0
            AND cs.CODETA = 'EAV'
            AND (@NUMDOS IS NULL OR s.NUMDOS = @NUMDOS)
            AND (@NUMGES IS NULL OR s.NUMGES = @NUMGES)
            -- Direction (NUMGES = 'DG') : relancée uniquement quand c'est la
            -- dernière validation obligatoire restante, i.e. aucun autre
            -- service obligatoire n'est encore en attente sur le dossier.
            AND (
              s.NUMGES <> 'DG'
              OR NOT EXISTS (
                SELECT 1
                FROM dbo.vw_FsaServicesMustValidate AS o
                LEFT JOIN dbo.vw_FsaValidations AS ov
                    ON ov.GES_SERVGES = o.SERVGES
                    AND ov.NUMDOS = o.NUMDOS
                WHERE o.NUMDOS = s.NUMDOS
                  AND o.SERVGES <> s.SERVGES
                  AND ov.GES_NUMGES IS NULL
              )
            )
      ) AS r
      INNER JOIN dbo.FSAGES g ON g.NUMGES = r.NUMGES
      INNER JOIN dbo.FSAGES_UTILISATEURS gu ON gu.GESID = g.GESID
      -- V_Users (et non USERS) : même source que l'ancienne requête d'origine
      -- (non reconstruite ici, c'était déjà une jointure explicite) — a
      -- priori une vue qui ne garde que les utilisateurs actifs/éligibles
      -- à recevoir des notifications.
      INNER JOIN USERSMANAGER.dbo.V_Users u ON u.USRID = gu.USRID
      ORDER BY r.NUMDOS;
    `,
    inputs: {
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      NUMGES: { type: sql.VarChar(15), value: NUMGES },
    },
  });

  return result.recordset;
}

/* -------------------------------------------------------------------------- */
/*                              RÉFÉRENTIELS SIMPLES                          */
/* -------------------------------------------------------------------------- */

export async function getStatus() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `SELECT STAID, CODETA, DESETA FROM dbo.FSASTA`,
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function getTypes() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `SELECT TYPID, TYPDOS, TYDOSN FROM dbo.FSATYP`,
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function getValTypes() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT VALTYPID, VALTYPCOD, VALTYPNOM
      FROM dbo.FSAVALTYP
      WHERE VALTYPCOD <> 'DEL'
    `,
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

/**
 * Remplace vw_FolderValidationsWithDelay.
 *
 * Une ligne par validation réellement enregistrée (dbo.FSAVALID, hors
 * VALTYPCOD = 'DEL'), aplatie avec les infos du dossier, du service
 * gestionnaire qui a validé (GES_*) et du type de décision (TYP_*) — c'est
 * le format attendu par entities/fsa/FsaVALDELAY.class.ts (FsaVALDELAYRaw)
 * côté front (StatisticsPage : délai moyen par service, export CSV
 * "STAT_FSA" via buildValidationDelayCsv).
 *
 * - DATETA = date de création du dossier (FSAENT.CREDAT), PAS la date de la
 *   validation elle-même (cf. VALDAT plus bas).
 * - CODETA/DESETA = statut *actuel* du dossier (dbo.vw_FsaCurrentStatus),
 *   pas le statut au moment de la validation.
 * - DEM = demandeur du dossier, résolu depuis FSAENT.NUMDEM (même montage
 *   que ENT_DEM_GESNAM dans getFsas()/getFsa() ci-dessus).
 * - GES_* = le service gestionnaire qui a émis CETTE validation
 *   (FSAVALID.NUMGES), pas le gestionnaire du dossier.
 * - VALDLY = délai de validation en jours = nombre de jours entre la mise
 *   en attente de validation du dossier (EAVDAT, cf. vw_FsaCurrentStatus)
 *   et la date de cette validation (FSAVALID.CREDAT) ; NULL si le dossier
 *   n'est jamais passé par le statut EAV.
 */
export async function getValDelays() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT
          e.NUMDOS                              AS NUMDOS,
          e.CREDAT                              AS DATETA,
          cs.CODETA                             AS CODETA,
          cs.DESETA                              AS DESETA,
          e.NOMDOS                              AS NOMDOS,
          CONCAT(udem.LSTNAM, ' ', udem.FSTNAM)  AS DEM,
          c.BPCNAM                              AS CLIENT,
          pr.DESMAR                             AS DESMAR,
          ve.VOLANN                             AS VOLANN,
          vl.VALIDID                            AS VALIDID,
          uval.USRID                            AS GES_USRID,
          g.GESID                               AS GES_GESID,
          g.NUMGES                              AS GES_NUMGES,
          g.NOMGES                              AS GES_NOMGES,
          g.SERVGES                             AS GES_SERVGES,
          CONCAT(uval.LSTNAM, ' ', uval.FSTNAM)  AS GES_GESNAM,
          vt.VALTYPID                           AS TYP_VALTYPID,
          vt.VALTYPCOD                          AS TYP_VALTYPCOD,
          vt.VALTYPNOM                          AS TYP_VALTYPNOM,
          vl.VALNOT                             AS VALNOT,
          vl.CREDAT                             AS VALDAT,
          vl.CREUSR                             AS VALUSR,
          DATEDIFF(DAY, cs.EAVDAT, vl.CREDAT)    AS VALDLY
      FROM dbo.FSAVALID AS vl
      INNER JOIN dbo.FSAENT AS e
          ON e.NUMDOS = vl.NUMDOS
      INNER JOIN dbo.FSAGES AS g
          ON g.NUMGES = vl.NUMGES
      LEFT JOIN dbo.FSAVALTYP AS vt
          ON vt.VALTYPCOD = vl.VALTYPCOD
      LEFT JOIN dbo.vw_FsaCurrentStatus AS cs
          ON cs.NUMDOS = e.NUMDOS
      LEFT JOIN dbo.FSACLIENTS AS c
          ON c.NUMDOS = e.NUMDOS
      LEFT JOIN dbo.FSAPRODUITS AS pr
          ON pr.NUMDOS = e.NUMDOS
      LEFT JOIN dbo.FSAVENTES AS ve
          ON ve.NUMDOS = e.NUMDOS
      -- Demandeur du dossier : FSAENT.NUMDEM -> FSAGES -> POSITIONS -> USERS
      -- (même montage que ENT_DEM_GESNAM dans getFsas()/getFsa()).
      LEFT JOIN dbo.FSAGES AS dem
          ON dem.NUMGES = e.NUMDEM
      -- TOP 1 : poste partagé par plusieurs utilisateurs (sinon doublons de
      -- validations) ; seuls les habilités du service demandeur
      -- (FSAGES_UTILISATEURS), en priorité le créateur du dossier.
      OUTER APPLY (
          SELECT TOP 1 u.LSTNAM, u.FSTNAM
          FROM USERSMANAGER.dbo.POSITIONS p
          INNER JOIN USERSMANAGER.dbo.USERS u        ON u.POSID = p.POSID
          INNER JOIN dbo.FSAGES_UTILISATEURS gu      ON gu.USRID = u.USRID
                                                    AND gu.GESID = dem.GESID
          WHERE p.POSCOD = e.NUMDEM
          ORDER BY
              CASE WHEN CONCAT(u.LSTNAM, ' ', u.FSTNAM) = e.CREUSR THEN 0 ELSE 1 END,
              u.USRID
      ) udem
      -- Utilisateur rattaché au service qui a validé : FSAGES.NUMGES ->
      -- POSITIONS -> USERS (même montage que GES_GESNAM dans
      -- dbo.vw_FsaValidations, complété ici avec le USRID brut).
      LEFT JOIN USERSMANAGER.dbo.POSITIONS AS posval
          ON posval.POSCOD = g.NUMGES
      LEFT JOIN USERSMANAGER.dbo.USERS AS uval
          ON uval.POSID = posval.POSID
      WHERE e.DELETED = 0
        AND vl.VALTYPCOD <> 'DEL'
      ORDER BY e.NUMDOS, vl.CREDAT ASC;
    `,
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function getConditionOperators() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT OPRID
          ,OPRCOD
          ,OPRLIB
          ,OPRDESC
      FROM FSAVALCNDOPR
    `,
    ttl: false,
  });

  return result.recordset;
}

export async function getViewFields() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT
          t.name AS TableName,
          CAST(ep_t.value AS nvarchar(4000)) AS TableDescription,
          c.name AS ColumnName,
          CAST(ep_c.value AS nvarchar(4000)) AS ColumnDescription
      FROM sys.tables AS t
      INNER JOIN sys.columns AS c
          ON c.object_id = t.object_id
      LEFT JOIN sys.extended_properties AS ep_t
          ON ep_t.major_id = t.object_id
          AND ep_t.minor_id = 0
          AND ep_t.name = N'MS_Description'
      LEFT JOIN sys.extended_properties AS ep_c
          ON ep_c.major_id = t.object_id
          AND ep_c.minor_id = c.column_id
          AND ep_c.name = N'MS_Description'
      WHERE t.schema_id = SCHEMA_ID(N'dbo')
      AND EXISTS (
          SELECT 1
          FROM sys.columns sc
          WHERE sc.object_id = t.object_id
          AND sc.name = 'NUMDOS'
      )
      ORDER BY
          t.name,
          c.column_id;
    `,
    ttl: false,
  });

  return result.recordset;
}

export async function getGestConditions() {
  // TABNAM était absent du SELECT : le front ne pouvait ni afficher la table
  // testée ni pré-remplir le formulaire de modification.
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT CNDID
          ,NUMGES
          ,TABNAM
          ,COLNAM
          ,OPRT
          ,VALTEST
          ,CAST(COALESCE(ACTIF, 1) AS BIT) AS ACTIF
          ,CREUSR
          ,CREDAT
          ,MODUSR
          ,MODDAT
      FROM FSAVALCNDSET
      ORDER BY NUMGES, CNDID
    `,
    ttl: false,
  });

  return result.recordset;
}

/** Une condition (ou undefined) — sert à vérifier son existence. */
export async function getGestCondition(CNDID) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT CNDID, NUMGES, TABNAM, COLNAM, OPRT, VALTEST,
             CAST(COALESCE(ACTIF, 1) AS BIT) AS ACTIF,
             CREUSR, CREDAT, MODUSR, MODDAT
      FROM FSAVALCNDSET
      WHERE CNDID = @CNDID
    `,
    inputs: { CNDID: { type: sql.Int, value: CNDID } },
  });

  return result.recordset?.[0];
}

/** Le gestionnaire existe-t-il dans FSAGES (FK de FSAVALCNDSET.NUMGES) ? */
export async function gestionnaireExists(NUMGES) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `SELECT 1 AS FOUND FROM FSAGES WHERE NUMGES = @NUMGES`,
    inputs: { NUMGES: { type: sql.VarChar(15), value: NUMGES } },
  });

  return !!result.recordset?.length;
}

/**
 * Ajoute une condition de validation à un gestionnaire. Pas de recalcul
 * ici : usp_UpdateFsaConditionResults est relancée à chaque lecture de
 * vw_FsaServicesMustValidate (cf. getGestsMustValidate & co).
 */
export async function postGestCondition(
  NUMGES,
  TABNAM,
  COLNAM,
  OPRT,
  VALTEST,
  ACTIF,
  CREUSR,
) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      INSERT INTO FSAVALCNDSET
        (NUMGES, TABNAM, COLNAM, OPRT, VALTEST, ACTIF, CREUSR, CREDAT)
      OUTPUT INSERTED.CNDID AS CNDID
      VALUES
        (@NUMGES, @TABNAM, @COLNAM, @OPRT, @VALTEST, @ACTIF, @CREUSR, SYSUTCDATETIME())
    `,
    inputs: {
      NUMGES: { type: sql.VarChar(15), value: NUMGES },
      TABNAM: { type: sql.VarChar(50), value: TABNAM },
      COLNAM: { type: sql.VarChar(50), value: COLNAM },
      OPRT: { type: sql.VarChar(20), value: OPRT },
      VALTEST: { type: sql.VarChar(255), value: VALTEST },
      ACTIF: { type: sql.Bit, value: ACTIF },
      CREUSR: { type: sql.VarChar(50), value: CREUSR },
    },
  });

  return result.recordset?.[0]?.CNDID;
}

export async function patchGestCondition(
  CNDID,
  TABNAM,
  COLNAM,
  OPRT,
  VALTEST,
  ACTIF,
  MODUSR,
) {
  // ACTIF absent (undefined → null) : on conserve la valeur en base.
  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      UPDATE FSAVALCNDSET
      SET TABNAM = @TABNAM,
          COLNAM = @COLNAM,
          OPRT = @OPRT,
          VALTEST = @VALTEST,
          ACTIF = COALESCE(@ACTIF, ACTIF),
          MODUSR = @MODUSR,
          MODDAT = SYSUTCDATETIME()
      WHERE CNDID = @CNDID
    `,
    inputs: {
      CNDID: { type: sql.Int, value: CNDID },
      TABNAM: { type: sql.VarChar(50), value: TABNAM },
      COLNAM: { type: sql.VarChar(50), value: COLNAM },
      OPRT: { type: sql.VarChar(20), value: OPRT },
      VALTEST: { type: sql.VarChar(255), value: VALTEST },
      ACTIF: { type: sql.Bit, value: ACTIF },
      MODUSR: { type: sql.VarChar(50), value: MODUSR },
    },
  });

  return true;
}

/**
 * Supprime une condition et ses résultats calculés (FSAVALCNDRESULT est
 * entièrement recalculée à la prochaine lecture, mais on évite qu'une
 * lecture intermédiaire voie encore la condition comme satisfaite).
 */
export async function deleteGestCondition(CNDID) {
  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      DELETE FROM FSAVALCNDRESULT WHERE CNDID = @CNDID;
      DELETE FROM FSAVALCNDSET WHERE CNDID = @CNDID;
    `,
    inputs: { CNDID: { type: sql.Int, value: CNDID } },
  });

  return true;
}

/* -------------------------------------------------------------------------- */
/*                             PARAMÈTRES APPLICATIFS                        */
/*                    (table "singleton" [dbo].[FSASETTINGS])                */
/* -------------------------------------------------------------------------- */

/**
 * FSASETTINGS ne contient qu'une seule ligne (SETID = 1, cf. contrainte
 * CK_FSASETTINGS_SINGLETON du script de création). Cette ligne est toujours
 * présente (insérée par le script de création de la table avec les mêmes
 * valeurs par défaut que DEFAULT_APP_SETTINGS côté front), mais on garde
 * errorIfEmpty par cohérence avec le reste du module (cf. getStatus/getTypes)
 * et par défense en profondeur si la ligne était un jour supprimée.
 */
export async function getSettings() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT SETID, VALDELAY, ARCDELAY, DELDELAY, PURDELAY,
             CREUSR, CREDAT, MODUSR, MODDAT
      FROM dbo.FSASETTINGS
      WHERE SETID = 1
    `,
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

/**
 * Mise à jour partielle de la ligne singleton (SETID = 1) : seuls les délais
 * effectivement fournis sont modifiés (COALESCE conserve la valeur en base
 * pour les autres). Chaque paramètre non fourni arrive ici à `undefined` ;
 * runQuery() le convertit en `null` (cf. core/utils/db.utils.js), ce qui
 * neutralise le COALESCE côté SQL — pas besoin de le faire à la main ici.
 * OUTPUT INSERTED.* renvoie directement la ligne à jour, en un aller-retour,
 * même pattern que patchGestionnaire (OUTPUT INSERTED.GESID) plus haut.
 */
export async function patchSettings(
  VALDELAY,
  ARCDELAY,
  DELDELAY,
  PURDELAY,
  MODUSR,
) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      UPDATE dbo.FSASETTINGS
      SET
          VALDELAY = COALESCE(@VALDELAY, VALDELAY),
          ARCDELAY = COALESCE(@ARCDELAY, ARCDELAY),
          DELDELAY = COALESCE(@DELDELAY, DELDELAY),
          PURDELAY = COALESCE(@PURDELAY, PURDELAY),
          MODUSR   = @MODUSR,
          MODDAT   = SYSDATETIME()
      OUTPUT
          INSERTED.SETID, INSERTED.VALDELAY, INSERTED.ARCDELAY, INSERTED.DELDELAY, INSERTED.PURDELAY,
          INSERTED.CREUSR, INSERTED.CREDAT, INSERTED.MODUSR, INSERTED.MODDAT
      WHERE SETID = 1
    `,
    inputs: {
      VALDELAY: { type: sql.Int, value: VALDELAY },
      ARCDELAY: { type: sql.Int, value: ARCDELAY },
      DELDELAY: { type: sql.Int, value: DELDELAY },
      PURDELAY: { type: sql.Int, value: PURDELAY },
      MODUSR: { type: sql.NVarChar(250), value: MODUSR },
    },
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

/* -------------------------------------------------------------------------- */
/*                                   POSTS                                    */
/* -------------------------------------------------------------------------- */

export async function postFsa(
  NUMDOSBAS,
  NOMDOS,
  TYPDOS,
  GESUSRID,
  NUMGES,
  NUMDEM,
  INNO,
  NOTDOS,
  CREUSR,
) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      BEGIN TRANSACTION;

        -- Définition des variables pour TYPDOS et NUMGES
        DECLARE @TYPDOS VARCHAR(15) = @TYPDOS_VAL;
        DECLARE @NUMGES VARCHAR(15) = @NUMGES_VAL;

        -- Création de la partie date au format yyMMddss (ex : 23032525 pour le 25 mars 2023 et 25 secondes)
        DECLARE @DatePart VARCHAR(8) = FORMAT(SYSUTCDATETIME(), 'yyMMddss');

        -- Insertion dans la table avec une valeur provisoire pour NUMDOS (ici une chaîne vide)
        INSERT INTO FSAENT (
            APPVRS,
            NUMDOS,
            NUMDOSBAS,
            NOMDOS,
            TYPDOS,
            GESUSRID,
            NUMGES,
            NUMDEM,
            INNO,
            NOTDOS,
            CREUSR,
            CREDAT,
            MODUSR,
            MODDAT
        )
        VALUES (
            @APPVRS,
            '',                             -- Valeur provisoire pour NUMDOS
            @NUMDOSBAS_VAL,
            @NOMDOS_VAL,
            @TYPDOS_VAL,
            @GESUSRID_VAL,
            @NUMGES_VAL,
            @NUMDEM_VAL,
            @INNO_VAL,
            @NOTDOS_VAL,
            @CREUSR_VAL,
            SYSUTCDATETIME(),
            @MODUSR_VAL,
            SYSUTCDATETIME()
        );

        -- Récupération de la valeur auto-incrémentée (ENTID)
        DECLARE @NewID INT = SCOPE_IDENTITY();

        -- Formattage du compteur sur 5 chiffres
        DECLARE @NewCounter VARCHAR(5) = RIGHT('00000' + CAST(@NewID AS VARCHAR(5)), 5);

        -- Assemblage du NUMDOS complet avec le compteur auto-incrémenté
        DECLARE @NUMDOS VARCHAR(50) = @TYPDOS + '/' + @NUMGES + '/' + @DatePart + '/' + @NewCounter;

        -- Mise à jour de l'enregistrement inséré avec le NUMDOS généré
        UPDATE FSAENT
        SET NUMDOS = @NUMDOS
        WHERE ENTID = @NewID;

        INSERT INTO FSAENTSTA (NUMDOS, CODETA, CREDAT) VALUES (@NUMDOS, 'BRO', SYSUTCDATETIME())

        COMMIT TRANSACTION;

        -- Retourne le NUMDOS généré
        SELECT @NUMDOS AS NUMDOS;
    `,
    inputs: {
      APPVRS: { type: sql.NVarChar(50), value: "1.0.2" },
      NUMDOSBAS_VAL: { type: sql.VarChar(50), value: NUMDOSBAS },
      NOMDOS_VAL: { type: sql.NVarChar(80), value: NOMDOS },
      TYPDOS_VAL: { type: sql.VarChar(15), value: TYPDOS },
      GESUSRID_VAL: { type: sql.Int, value: GESUSRID },
      NUMGES_VAL: { type: sql.VarChar(15), value: NUMGES },
      NUMDEM_VAL: { type: sql.NVarChar(15), value: NUMDEM },
      INNO_VAL: { type: sql.Bit, value: INNO },
      NOTDOS_VAL: { type: sql.NVarChar(250), value: NOTDOS },
      CREUSR_VAL: { type: sql.NVarChar(250), value: CREUSR },
      MODUSR_VAL: { type: sql.NVarChar(250), value: CREUSR },
    },
    errorIfEmpty: "DATA_NOT_FOUND",
  });

  return result.recordset;
}

export async function postValidation(
  NUMDOS,
  VALTYPCOD,
  VALNOT,
  NUMGES,
  CREUSR,
  VALALERT = false,
  alertTarget = {},
) {
  const target = alertTargetInputs(VALALERT, alertTarget);
  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      INSERT INTO FSAVALID
      (
        NUMDOS,
        NUMGES,
        VALTYPCOD,
        VALNOT,
        VALALERT,
        VALALERTTGT,
        VALALERTSRV,
        VALALERTUSR,
        CREDAT,
        CREUSR
      )
      VALUES
      (
        @NUMDOS,
        @NUMGES,
        @VALTYPCOD,
        @VALNOT,
        @VALALERT,
        @VALALERTTGT,
        @VALALERTSRV,
        @VALALERTUSR,
        SYSUTCDATETIME(),
        @CREUSR
      )
    `,
    inputs: {
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      VALTYPCOD: { type: sql.VarChar(15), value: VALTYPCOD },
      VALNOT: { type: sql.NVarChar(4000), value: VALNOT },
      VALALERT: { type: sql.Bit, value: VALALERT ? 1 : 0 },
      ...target,
      NUMGES: { type: sql.VarChar(15), value: NUMGES },
      CREUSR: { type: sql.NVarChar(250), value: CREUSR },
    },
  });

  return true;
}

/**
 * Colonnes "destinataire" d'une alerte (sql/08_FSAVALID_VALALERT_TARGET) :
 * remises à NULL quand la validation n'est pas (plus) en alerte.
 * @param {boolean} VALALERT
 * @param {{ VALALERTTGT?: string, VALALERTSRV?: string|null, USRID?: number }} alertTarget
 */
function alertTargetInputs(VALALERT, { VALALERTTGT, VALALERTSRV, USRID } = {}) {
  const tgt = VALALERT ? VALALERTTGT || "ALL" : null;
  return {
    VALALERTTGT: { type: sql.VarChar(10), value: tgt },
    VALALERTSRV: {
      type: sql.VarChar(50),
      value: tgt === "SERV" ? VALALERTSRV || null : null,
    },
    VALALERTUSR: { type: sql.Int, value: VALALERT ? (USRID ?? null) : null },
  };
}

/**
 * Adresses e-mail des membres de tous les services valideurs (FSAGES.VALGES),
 * requis ou non sur le dossier : alerte adressée à "tout le monde".
 */
export async function getValidatorServicesEmails() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT DISTINCT u.EMAIL
      FROM dbo.FSAGES g
      INNER JOIN dbo.FSAGES_UTILISATEURS gu ON gu.GESID = g.GESID
      INNER JOIN USERSMANAGER.dbo.V_Users u ON u.USRID = gu.USRID
      WHERE g.VALGES = 1
        AND NULLIF(LTRIM(RTRIM(u.EMAIL)), '') IS NOT NULL;
    `,
  });
  return (result.recordset ?? []).map((r) => r.EMAIL);
}

/**
 * Adresses e-mail des membres d'un service (FSAGES.SERVGES), pour prévenir
 * les destinataires d'une alerte. Même source que getValEmails (V_Users).
 */
export async function getServiceEmails(SERVGES) {
  if (!SERVGES) return [];
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT DISTINCT u.EMAIL
      FROM dbo.FSAGES g
      INNER JOIN dbo.FSAGES_UTILISATEURS gu ON gu.GESID = g.GESID
      INNER JOIN USERSMANAGER.dbo.V_Users u ON u.USRID = gu.USRID
      WHERE g.SERVGES = @SERVGES
        AND NULLIF(LTRIM(RTRIM(u.EMAIL)), '') IS NOT NULL;
    `,
    inputs: { SERVGES: { type: sql.VarChar(50), value: SERVGES } },
  });
  return (result.recordset ?? []).map((r) => r.EMAIL);
}

/**
 * Bascule l'état "alerte" d'une validation (sql/07_FSAVALID_VALALERT.alter.sql).
 * Seul un gestionnaire du même service que le valideur peut la modifier (même
 * règle que `canEdit` sur la ValidationCard côté front), et uniquement sur la
 * DERNIÈRE validation de ce service pour le dossier (celle affichée).
 * Renvoie false si rien n'a été mis à jour (droits / validation obsolète).
 */
export async function patchValidationAlert(
  NUMDOS,
  VALIDID,
  VALALERT,
  NUMGES,
  alertTarget = {},
) {
  if (!NUMDOS || !VALIDID || !NUMGES) throw new Error("MISSING_PARAMETERS");

  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      UPDATE v
         SET v.VALALERT = @VALALERT,
             v.VALALERTTGT = @VALALERTTGT,
             v.VALALERTSRV = @VALALERTSRV,
             v.VALALERTUSR = @VALALERTUSR
        FROM dbo.FSAVALID AS v
       INNER JOIN dbo.FSAGES AS gv ON gv.NUMGES = v.NUMGES
       INNER JOIN dbo.FSAGES AS gu ON gu.NUMGES = @NUMGES
                                  AND gu.SERVGES = gv.SERVGES
       WHERE v.VALIDID = @VALIDID
         AND v.NUMDOS = @NUMDOS
         AND v.VALTYPCOD NOT IN ('DEL', 'NONE')
         -- Mise en alerte : commentaire obligatoire (retrait toujours permis)
         AND (@VALALERT = 0 OR NULLIF(LTRIM(RTRIM(v.VALNOT)), '') IS NOT NULL)
         AND NOT EXISTS (
             SELECT 1
               FROM dbo.FSAVALID AS newer
              INNER JOIN dbo.FSAGES AS gn ON gn.NUMGES = newer.NUMGES
              WHERE newer.NUMDOS = v.NUMDOS
                AND gn.SERVGES = gv.SERVGES
                AND newer.VALIDID > v.VALIDID
         );
    `,
    inputs: {
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      VALIDID: { type: sql.Int, value: VALIDID },
      VALALERT: { type: sql.Bit, value: VALALERT ? 1 : 0 },
      ...alertTargetInputs(VALALERT, alertTarget),
      NUMGES: { type: sql.VarChar(15), value: NUMGES },
    },
  });

  return (result?.rowsAffected?.[0] ?? 0) > 0;
}

/**
 * Crée un service (FSAGES) + ses utilisateurs habilités
 * (FSAGES_UTILISATEURS, remplace FSAGES.ENBUSRS). ENBUSRS reste accepté en
 * entrée au même format qu'avant ("1;2;3") pour ne rien changer côté front
 * — c'est cette fonction qui absorbe la conversion vers la table de
 * jointure.
 */
export async function postGestionnaire(
  NUMGES,
  NOMGES,
  VALGES,
  CREGES,
  SERVGES,
  ENBUSRS,
  CREUSR,
) {
  const usrIds = parseEnbusrs(ENBUSRS);

  const db = getDbConnexion(import.meta.url);
  const transaction = new sql.Transaction(db);

  try {
    await transaction.begin();

    const requestInsert = new sql.Request(transaction);
    requestInsert.input("NUMGES", sql.VarChar(15), NUMGES);
    requestInsert.input("NOMGES", sql.NVarChar(50), NOMGES);
    requestInsert.input("VALGES", sql.Bit, VALGES);
    requestInsert.input("CREGES", sql.Bit, CREGES);
    requestInsert.input("SERVGES", sql.VarChar(50), SERVGES);
    requestInsert.input("CREUSR", sql.NVarChar(250), CREUSR);

    const insertGesResult = await requestInsert.query(`
      INSERT INTO FSAGES
        (NUMGES, NOMGES, VALGES, CREGES, SERVGES, CREUSR, CREDAT, MODUSR, MODDAT)
      OUTPUT INSERTED.GESID AS GESID
      VALUES
        (@NUMGES, @NOMGES, @VALGES, @CREGES, @SERVGES, @CREUSR, SYSUTCDATETIME(), @CREUSR, SYSUTCDATETIME())
    `);

    const GESID = insertGesResult.recordset[0]?.GESID;

    if (GESID && usrIds.length) {
      const requestUsers = new sql.Request(transaction);
      requestUsers.input("GESID", sql.Int, GESID);

      const values = usrIds.map((_, i) => `(@GESID, @USRID${i})`).join(",");

      usrIds.forEach((usrId, i) => {
        requestUsers.input(`USRID${i}`, sql.Int, usrId);
      });

      await requestUsers.query(`
        INSERT INTO FSAGES_UTILISATEURS (GESID, USRID) VALUES ${values};
      `);
    }

    await transaction.commit();
    return true;
  } catch (err) {
    await transaction.rollback();
    // 2601 / 2627 : violation d'unicité (UQ_FSAGES_NUMGES) → code déjà pris.
    if (err?.number === 2601 || err?.number === 2627) {
      throw new Error("FSA_GESTIONNAIRE_ALREADY_EXISTS");
    }
    throw err;
  }
}

/* -------------------------------------------------------------------------- */
/*                                 PATCHS                                     */
/* -------------------------------------------------------------------------- */

export async function patchFsaEnt(NUMDOS, NOMDOS, NOTDOS, EAV) {
  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      UPDATE FSAENT
      SET NOTDOS = @NOTDOS, NOMDOS = @NOMDOS
      WHERE NUMDOS = @NUMDOS;

      IF @EAV = 1
      BEGIN
          INSERT INTO FSAENTSTA (NUMDOS, CODETA, CREDAT)
          VALUES (@NUMDOS, 'EAV', SYSUTCDATETIME());
      END
    `,
    inputs: {
      NOMDOS: { type: sql.NVarChar(80), value: NOMDOS },
      NOTDOS: { type: sql.NVarChar(250), value: NOTDOS },
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      EAV: { type: sql.Bit, value: EAV },
    },
  });

  return true;
}

/* -------------------------------------------------------------------------- */
/*                                 DELETES                                    */
/* -------------------------------------------------------------------------- */

export async function deleteFsa(NUMDOS, DELETED) {
  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      UPDATE FSAENT
      SET DELETED = @DELETED
      WHERE NUMDOS = @NUMDOS
    `,
    inputs: {
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      DELETED: { type: sql.Bit, value: DELETED },
    },
  });

  return true;
}

/* -------------------------------------------------------------------------- */
/*                                  UPSERT                                    */
/* -------------------------------------------------------------------------- */

/**
 * Effectue un UPSERT (update si existe, sinon insert) sur FSAPRODUITS.
 * @param {string} NUMDOS - Numéro du dossier
 * @param {object} PRODUCT - Données du produit
 * @returns {Promise<boolean>} True si succès
 */
export async function upsertProduct(NUMDOS, PRODUCT) {
  if (!NUMDOS) throw new Error("MISSING_PARAMETERS");
  if (!PRODUCT || typeof PRODUCT !== "object")
    throw new Error("MISSING_PARAMETERS");

  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SET NOCOUNT ON;

      -- UPSERT sur FSAPRODUITS
      IF EXISTS (
          SELECT 1 FROM [dbo].[FSAPRODUITS] WHERE NUMDOS = @NUMDOS
      )
      BEGIN
          UPDATE [dbo].[FSAPRODUITS]
             SET [TCLCOD]  = @TCLCOD,
                 [CATNOM]  = @CATNOM,
                 [ITMREF]  = @ITMREF,
                 [ITMDES]  = @ITMDES,
                 [ITMFMT]  = @ITMFMT,
                 [DESFMT]  = @DESFMT,
                 [CENTFMT] = @CENTFMT,
                 [ITMMAR]  = @ITMMAR,
                 [DESMAR]  = @DESMAR,
                 [ITMGAM]  = @ITMGAM,
                 [DESGAM]  = @DESGAM,
                 [ITMAPP]  = @ITMAPP,
                 [DESAPP]  = @DESAPP,
                 [ITMCEP]  = @ITMCEP,
                 [DESCEP]  = @DESCEP,
                 [ITMCOU]  = @ITMCOU,
                 [DESCOU]  = @DESCOU,
                 [ITMQUA]  = @ITMQUA,
                 [DESQUA]  = @DESQUA,
                 [ITMTYP]  = @ITMTYP,
                 [DESTYP]  = @DESTYP,
                 [ITMSPT]  = @ITMSPT,
                 [DESSPT]  = @DESSPT,
                 [ITMMIL]  = @ITMMIL,
                 [CODCHADOM]  = @CODCHADOM,
                 [CHADOM]  = @CHADOM,
                 [CODDESALC]  = @CODDESALC,
                 [CODBOIS]  = @CODBOIS,
                 [MEDAIL]  = @MEDAIL,
                 [ITMCON]  = @ITMCON,
                 [ITMNOT]  = @ITMNOT
          OUTPUT INSERTED.PRODUITID AS PRODUITID
           WHERE NUMDOS = @NUMDOS;
      END
      ELSE
      BEGIN
          INSERT INTO [dbo].[FSAPRODUITS]
                     ([NUMDOS],[TCLCOD],[CATNOM],[ITMREF],[ITMDES],[ITMFMT],[DESFMT],
                      [CENTFMT],[ITMMAR],[DESMAR],[ITMGAM],[DESGAM],[ITMAPP],[DESAPP],
                      [ITMCEP],[DESCEP],[ITMCOU],[DESCOU],[ITMQUA],[DESQUA],[ITMTYP],
                      [DESTYP],[ITMMIL],[ITMCON],[ITMNOT])
          OUTPUT INSERTED.PRODUITID AS PRODUITID
          VALUES
                     (@NUMDOS,@TCLCOD,@CATNOM,@ITMREF,@ITMDES,@ITMFMT,@DESFMT,
                      @CENTFMT,@ITMMAR,@DESMAR,@ITMGAM,@DESGAM,@ITMAPP,@DESAPP,
                      @ITMCEP,@DESCEP,@ITMCOU,@DESCOU,@ITMQUA,@DESQUA,@ITMTYP,
                      @DESTYP,@ITMMIL,@ITMCON,@ITMNOT);
      END
    `,
    inputs: {
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      TCLCOD: { type: sql.NVarChar(15), value: PRODUCT.TCLCOD ?? null },
      CATNOM: { type: sql.NVarChar(50), value: PRODUCT.CATNOM ?? null },
      ITMREF: { type: sql.NVarChar(15), value: PRODUCT.ITMREF ?? null },
      ITMDES: { type: sql.NVarChar(255), value: PRODUCT.ITMDES ?? null },
      ITMFMT: { type: sql.NVarChar(15), value: PRODUCT.ITMFMT ?? null },
      DESFMT: { type: sql.NVarChar(50), value: PRODUCT.DESFMT ?? null },
      CENTFMT: { type: sql.Decimal(18, 6), value: PRODUCT.CENTFMT ?? null },
      ITMMAR: { type: sql.NVarChar(15), value: PRODUCT.ITMMAR ?? null },
      DESMAR: { type: sql.NVarChar(50), value: PRODUCT.DESMAR ?? null },
      ITMGAM: { type: sql.NVarChar(15), value: PRODUCT.ITMGAM ?? null },
      DESGAM: { type: sql.NVarChar(50), value: PRODUCT.DESGAM ?? null },
      ITMAPP: { type: sql.NVarChar(15), value: PRODUCT.ITMAPP ?? null },
      DESAPP: { type: sql.NVarChar(50), value: PRODUCT.DESAPP ?? null },
      ITMCEP: { type: sql.NVarChar(15), value: PRODUCT.ITMCEP ?? null },
      DESCEP: { type: sql.NVarChar(50), value: PRODUCT.DESCEP ?? null },
      ITMCOU: { type: sql.NVarChar(15), value: PRODUCT.ITMCOU ?? null },
      DESCOU: { type: sql.NVarChar(50), value: PRODUCT.DESCOU ?? null },
      ITMQUA: { type: sql.NVarChar(15), value: PRODUCT.ITMQUA ?? null },
      DESQUA: { type: sql.NVarChar(50), value: PRODUCT.DESQUA ?? null },
      ITMTYP: { type: sql.NVarChar(15), value: PRODUCT.ITMTYP ?? null },
      DESTYP: { type: sql.NVarChar(50), value: PRODUCT.DESTYP ?? null },
      ITMSPT: { type: sql.NVarChar(15), value: PRODUCT.ITMSPT ?? null },
      DESSPT: { type: sql.NVarChar(50), value: PRODUCT.DESSPT ?? null },
      ITMMIL: { type: sql.Int, value: PRODUCT.ITMMIL ?? null },
      CODCHADOM: { type: sql.NVarChar(15), value: PRODUCT.CODCHADOM ?? null },
      CHADOM: { type: sql.NVarChar(255), value: PRODUCT.CHADOM ?? null },
      CODDESALC: {
        type: sql.NVarChar(15),
        value: PRODUCT.CODDESALC ? "1" : "0",
      },
      CODBOIS: { type: sql.NVarChar(15), value: PRODUCT.CODBOIS ? "1" : "0" },
      MEDAIL: { type: sql.Bit, value: PRODUCT.MEDAIL ?? 0 },
      ITMCON: { type: sql.Decimal(18, 6), value: PRODUCT.ITMCON ?? null },
      ITMNOT: { type: sql.NVarChar(250), value: PRODUCT.ITMNOT ?? null },
    },
    errorIfEmpty: "DB_QUERY_ERROR",
  });

  return true;
}

/**
 * Effectue un UPSERT (update si existe, sinon insert) sur FSACLIENTS.
 * @param {string} NUMDOS - Numéro du dossier
 * @param {object} FSACLIENT - Données du client
 * @returns {Promise<boolean>} True si succès
 */
export async function upsertClient(NUMDOS, FSACLIENT) {
  if (!NUMDOS) throw new Error("MISSING_PARAMETERS");
  if (!FSACLIENT || typeof FSACLIENT !== "object")
    throw new Error("MISSING_PARAMETERS");

  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SET NOCOUNT ON;

      -- UPSERT sur FSACLIENTS
      IF EXISTS (
          SELECT 1 FROM [dbo].[FSACLIENTS] WHERE NUMDOS = @NUMDOS
      )
      BEGIN
          UPDATE [dbo].[FSACLIENTS]
             SET [CLIEXI]  = @CLIEXI,
                 [BPCNUM]  = @BPCNUM,
                 [BPCNAM]  = @BPCNAM,
                 [CLIPAY]  = @CLIPAY,
                 [CLIACT]  = @CLIACT,
                 [NOMACT]  = @NOMACT,
                 [CLICCON] = @CLICCON,
                 [CLINAM]  = @CLINAM,
                 [CLIMAIL] = @CLIMAIL,
                 [CLITEL]  = @CLITEL,
                 [CLINOT]  = @CLINOT
          OUTPUT INSERTED.CLIENTID AS CLIENTID
           WHERE NUMDOS = @NUMDOS;
      END
      ELSE
      BEGIN
          INSERT INTO [dbo].[FSACLIENTS]
                     ([NUMDOS],[CLIEXI],[BPCNUM],[BPCNAM],[CLIPAY],[CLIACT],
                      [NOMACT],[CLICCON],[CLINAM],[CLIMAIL],[CLITEL],[CLINOT])
          OUTPUT INSERTED.CLIENTID AS CLIENTID
          VALUES
                     (@NUMDOS,@CLIEXI,@BPCNUM,@BPCNAM,@CLIPAY,@CLIACT,
                      @NOMACT,@CLICCON,@CLINAM,@CLIMAIL,@CLITEL,@CLINOT);
      END
    `,
    inputs: {
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      CLIEXI: { type: sql.Bit, value: FSACLIENT.CLIEXI ?? 0 },
      BPCNUM: { type: sql.NVarChar(255), value: FSACLIENT.BPCNUM ?? null },
      BPCNAM: { type: sql.NVarChar(50), value: FSACLIENT.BPCNAM ?? null },
      // NB (bug V1.0.0) : la valeur persistée était déjà `CLIPAY.CLIPAY`
      // (objet imbriqué en entrée) — conservé à l'identique côté service,
      // le contrat d'entrée est documenté dans validators.js.
      CLIPAY: {
        type: sql.VarChar(15),
        value: FSACLIENT.CLIPAY?.CLIPAY ?? null,
      },
      CLIACT: { type: sql.NVarChar(15), value: FSACLIENT.CLIACT ?? null },
      NOMACT: { type: sql.NVarChar(200), value: FSACLIENT.NOMACT ?? null },
      CLICCON: { type: sql.NVarChar(255), value: FSACLIENT.CLICCON ?? null },
      CLINAM: { type: sql.NVarChar(250), value: FSACLIENT.CLINAM ?? null },
      CLIMAIL: { type: sql.NVarChar(250), value: FSACLIENT.CLIMAIL ?? null },
      CLITEL: { type: sql.NVarChar(50), value: FSACLIENT.CLITEL ?? null },
      CLINOT: { type: sql.NVarChar(250), value: FSACLIENT.CLINOT ?? null },
    },
    errorIfEmpty: "DB_QUERY_ERROR",
  });

  return true;
}

/**
 * Effectue un UPSERT (update si existe, sinon insert) sur FSAVENTES.
 * @param {string} NUMDOS - Numéro du dossier
 * @param {object} FSAVENTE - Données de la vente
 * @returns {Promise<boolean>} True si succès
 */
export async function upsertVente(NUMDOS, FSAVENTE) {
  if (!NUMDOS) throw new Error("MISSING_PARAMETERS");
  if (!FSAVENTE || typeof FSAVENTE !== "object")
    throw new Error("MISSING_PARAMETERS");

  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SET NOCOUNT ON;

      -- UPSERT sur FSAVENTES
      IF EXISTS (
          SELECT 1 FROM [dbo].[FSAVENTES] WHERE NUMDOS = @NUMDOS
      )
      BEGIN
          UPDATE [dbo].[FSAVENTES]
             SET [DATMAD] = @DATMAD,
                 [ONESHO] = @ONESHO,
                 [VOLANN] = @VOLANN,
                 [VOLANN1] = @VOLANN1,
                 [VOLANN2] = @VOLANN2,
                 [PRIANN] = @PRIANN,
                 [PRIANN1] = @PRIANN1,
                 [PRIANN2] = @PRIANN2,
                 [PVC] = @PVC,
                 [VENNOT] = @VENNOT,
                 [FRANCO] = @FRANCO,
                 [FDC] = @FDC,
                 [AFA] = @AFA,
                 [AFANOT] = @AFANOT,
                 [VOLTIR] = @VOLTIR
          OUTPUT INSERTED.VENTEID AS VENTEID
           WHERE NUMDOS = @NUMDOS;
      END
      ELSE
      BEGIN
          INSERT INTO [dbo].[FSAVENTES]
                     ([NUMDOS],[DATMAD],[ONESHO],[VOLANN],[VOLANN1],[VOLANN2],
                      [PRIANN],[PRIANN1],[PRIANN2],[PVC],[VENNOT],[FRANCO],
                      [FDC],[AFA],[AFANOT],[VOLTIR])
          OUTPUT INSERTED.VENTEID AS VENTEID
          VALUES
                     (@NUMDOS,@DATMAD,@ONESHO,@VOLANN,@VOLANN1,@VOLANN2,
                      @PRIANN,@PRIANN1,@PRIANN2,@PVC,@VENNOT,@FRANCO,
                      @FDC,@AFA,@AFANOT,@VOLTIR);
      END
    `,
    inputs: {
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      // DATMAD peut arriver en chaîne ISO (ex. duplication : FSAVENTES issu de
      // formatFsasJson → utcToParisIso) ; tedious exige un objet Date.
      DATMAD: { type: sql.DateTime, value: toSqlDate(FSAVENTE.DATMAD) },
      ONESHO: { type: sql.Bit, value: FSAVENTE.ONESHO ? 1 : 0 },
      VOLANN: { type: sql.Decimal(18, 6), value: FSAVENTE.VOLANN ?? null },
      VOLANN1: { type: sql.Decimal(18, 6), value: FSAVENTE.VOLANN1 ?? null },
      VOLANN2: { type: sql.Decimal(18, 6), value: FSAVENTE.VOLANN2 ?? null },
      PRIANN: { type: sql.Decimal(18, 6), value: FSAVENTE.PRIANN ?? null },
      PRIANN1: { type: sql.Decimal(18, 6), value: FSAVENTE.PRIANN1 ?? null },
      PRIANN2: { type: sql.Decimal(18, 6), value: FSAVENTE.PRIANN2 ?? null },
      PVC: { type: sql.Decimal(18, 6), value: FSAVENTE.PVC ?? null },
      VENNOT: { type: sql.NVarChar(250), value: FSAVENTE.VENNOT ?? null },
      FRANCO: { type: sql.Bit, value: FSAVENTE.FRANCO ? 1 : 0 },
      FDC: { type: sql.Bit, value: FSAVENTE.FDC ? 1 : 0 },
      AFA: { type: sql.Bit, value: FSAVENTE.AFA ? 1 : 0 },
      AFANOT: { type: sql.NVarChar(250), value: FSAVENTE.AFANOT ?? null },
      VOLTIR: { type: sql.Decimal(18, 6), value: FSAVENTE.VOLTIR ?? null },
    },
    errorIfEmpty: "DB_QUERY_ERROR",
  });

  return true;
}

/**
 * Supprime toutes les pièces jointes d'un NUMDOS puis insère les nouvelles,
 * dans une seule transaction. Conserve une gestion explicite de transaction
 * (sql.Transaction) car runQuery() ne couvre qu'une seule requête à la fois.
 *
 * NB (décision produit) : reste sur FSAPJ pour l'instant — pas de bascule
 * vers la table ATTACHMENTS partagée dans cette passe.
 *
 * @param {string} NUMDOS
 * @param {Array} FSAPJS
 * @returns {Promise<boolean>}
 */
export async function delsertPjs(NUMDOS, FSAPJS = []) {
  if (!NUMDOS) throw new Error("MISSING_PARAMETERS");
  if (!Array.isArray(FSAPJS)) throw new Error("MISSING_PARAMETERS");

  const db = getDbConnexion(import.meta.url);
  const transaction = new sql.Transaction(db);

  try {
    await transaction.begin();

    const requestDelete = new sql.Request(transaction);
    requestDelete.input("NUMDOS", sql.VarChar(50), NUMDOS);
    await requestDelete.query(
      `DELETE FROM [dbo].[FSAPJ] WHERE [NUMDOS] = @NUMDOS;`,
    );

    if (FSAPJS.length === 0) {
      await transaction.commit();
      return true;
    }

    const requestInsert = new sql.Request(transaction);
    requestInsert.input("NUMDOS", sql.VarChar(50), NUMDOS);

    const insertQuery = `
      INSERT INTO [dbo].[FSAPJ] (
        [NUMDOS],
        [PJC],
        [PJN],
        [PJL]
      ) VALUES
      ${FSAPJS.map((_, i) => `(@NUMDOS, @PJC${i}, @PJN${i}, @PJL${i})`).join(",")}
    ;`;

    FSAPJS.forEach((pj, i) => {
      requestInsert.input(`PJC${i}`, sql.NVarChar(50), generatePjc());
      requestInsert.input(`PJN${i}`, sql.NVarChar(255), pj.PJN ?? null);
      requestInsert.input(`PJL${i}`, sql.NVarChar(4000), pj.PJL ?? null);
    });

    await requestInsert.query(insertQuery);

    await transaction.commit();
    return true;
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}

/**
 * Supprime tous les liens externes d'un NUMDOS (du dossier, ou de la
 * pré-validation d'un gestionnaire si NUMGES est fourni) puis insère la
 * nouvelle liste, dans une seule transaction (même principe que delsertPjs).
 * Le front envoie toujours la liste complète.
 *
 * @param {string} NUMDOS
 * @param {Array<{LIENURL: string, LIENNOM?: string|null}>} FSALIENS
 * @param {string|null} CREUSR
 * @param {string|null} NUMGES - null = liens du dossier
 * @returns {Promise<boolean>}
 */
export async function delsertLiens(
  NUMDOS,
  FSALIENS = [],
  CREUSR = null,
  NUMGES = null,
) {
  if (!NUMDOS) throw new Error("MISSING_PARAMETERS");
  if (!Array.isArray(FSALIENS)) throw new Error("MISSING_PARAMETERS");

  const db = getDbConnexion(import.meta.url);
  const transaction = new sql.Transaction(db);

  try {
    await transaction.begin();

    const requestDelete = new sql.Request(transaction);
    requestDelete.input("NUMDOS", sql.VarChar(50), NUMDOS);
    requestDelete.input("NUMGES", sql.VarChar(15), NUMGES);
    await requestDelete.query(
      `DELETE FROM [dbo].[FSALIENS]
       WHERE [NUMDOS] = @NUMDOS
         AND ((@NUMGES IS NULL AND [NUMGES] IS NULL) OR [NUMGES] = @NUMGES);`,
    );

    if (FSALIENS.length === 0) {
      await transaction.commit();
      return true;
    }

    const requestInsert = new sql.Request(transaction);
    requestInsert.input("NUMDOS", sql.VarChar(50), NUMDOS);
    requestInsert.input("CREUSR", sql.NVarChar(50), CREUSR);
    requestInsert.input("NUMGES", sql.VarChar(15), NUMGES);

    const insertQuery = `
      INSERT INTO [dbo].[FSALIENS] ([NUMDOS], [NUMGES], [LIENURL], [LIENNOM], [CREUSR])
      VALUES
      ${FSALIENS.map((_, i) => `(@NUMDOS, @NUMGES, @LIENURL${i}, @LIENNOM${i}, @CREUSR)`).join(",")}
    ;`;

    FSALIENS.forEach((lien, i) => {
      requestInsert.input(`LIENURL${i}`, sql.NVarChar(2000), lien.LIENURL);
      requestInsert.input(
        `LIENNOM${i}`,
        sql.NVarChar(255),
        lien.LIENNOM ?? null,
      );
    });

    await requestInsert.query(insertQuery);

    await transaction.commit();
    return true;
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}

function generatePjc(length = 30) {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let result = "";
  const array = new Uint32Array(length);

  crypto.getRandomValues(array);

  for (let i = 0; i < length; i++) {
    result += chars[array[i] % chars.length];
  }

  return result;
}

// Colonnes FSAVENTES par année (0 = N, 1 = N+1, 2 = N+2). Liste blanche :
// les noms de colonnes sont interpolés dans la requête, jamais la saisie.
const PRIX_REVISE_COLUMNS = {
  0: { price: "PRIREV", note: "REVNOT" },
  1: { price: "PRIREV1", note: "REVNOT1" },
  2: { price: "PRIREV2", note: "REVNOT2" },
};

/**
 * Enregistre (ou efface, PRIREV = null) le tarif révisé d'une année.
 * Ne met à jour que si le dossier n'est ni en brouillon (BRO) ni archivé
 * (ARC), non supprimé, et que l'utilisateur en est le gestionnaire ou le
 * demandeur (ou DEV / SUPERADMIN via BYPASS).
 * @param {string} NUMDOS - Numéro du dossier
 * @param {0|1|2} ANNEE - Année (0 = N, 1 = N+1, 2 = N+2)
 * @param {number|null} PRIREV - Tarif révisé (null = supprimer la révision)
 * @param {string|null} REVNOT - Motif de la révision
 * @param {string} NUMGES - Poste de l'utilisateur connecté
 * @param {boolean} [BYPASS=false] - Ignore la règle gestionnaire/demandeur
 *   (profils DEV / SUPERADMIN, même règle que `FsaFolder.canRevisePrices` côté front)
 * @returns {Promise<boolean>} True si une ligne a été mise à jour
 */
export async function patchPrixRevise(
  NUMDOS,
  ANNEE,
  PRIREV,
  REVNOT,
  NUMGES,
  BYPASS = false,
) {
  const cols = PRIX_REVISE_COLUMNS[ANNEE];
  if (!NUMDOS || !cols || !NUMGES) throw new Error("MISSING_PARAMETERS");

  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      UPDATE ve
         SET ve.[${cols.price}] = @PRIREV,
             ve.[${cols.note}] = @REVNOT
        FROM dbo.FSAVENTES ve
       INNER JOIN dbo.FSAENT e ON e.NUMDOS = ve.NUMDOS
       INNER JOIN dbo.vw_FsaCurrentStatus cs ON cs.NUMDOS = e.NUMDOS
       WHERE ve.NUMDOS = @NUMDOS
         AND cs.CODETA NOT IN ('BRO', 'ARC')
         AND ISNULL(e.DELETED, 0) = 0
         AND (@BYPASS = 1 OR e.NUMGES = @NUMGES OR e.NUMDEM = @NUMGES);
    `,
    inputs: {
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      PRIREV: { type: sql.Decimal(18, 6), value: PRIREV ?? null },
      REVNOT: {
        type: sql.NVarChar(250),
        value: PRIREV == null ? null : REVNOT || null,
      },
      NUMGES: { type: sql.VarChar(50), value: NUMGES },
      BYPASS: { type: sql.Bit, value: BYPASS ? 1 : 0 },
    },
  });

  return (result?.rowsAffected?.[0] ?? 0) > 0;
}

// Gestionnaire FSAGES du service financier (cf. #MAP_VALIDEUR dans
// sql/FSA.reprise_APP_FSA.sql : 'CG' → 'DAF', Directeur adm. financier).
const FINANCE_NUMSRV = process.env.FSA_FINANCE_NUMSRV || "FINANCIER";

/**
 * Emails des valideurs du service financier : utilisateurs habilités
 * (FSAGES_UTILISATEURS) du gestionnaire FINANCE_NUMGES, s'il est bien
 * valideur (VALGES = 1). Destinataires de la notification de saisie d'un
 * tarif révisé (cf. controllers.patchFsaPrixRevise).
 * @returns {Promise<Array<{EMAIL: string, GESNAM: string}>>}
 */
export async function getFinanceValEmails() {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    query: `
      SELECT DISTINCT
          u.EMAIL,
          CONCAT(u.LSTNAM, ' ', u.FSTNAM) AS GESNAM
      FROM dbo.FSAGES g
      INNER JOIN dbo.FSAGES_UTILISATEURS gu ON gu.GESID = g.GESID
      -- V_Users : même source que getValEmails() (utilisateurs actifs).
      INNER JOIN USERSMANAGER.dbo.V_Users u ON u.USRID = gu.USRID
      WHERE u.SRVNAM = @NUMSRV
        AND g.VALGES = 1
        AND u.EMAIL IS NOT NULL
        AND u.EMAIL <> '';
    `,
    inputs: { NUMSRV: { type: sql.VarChar(15), value: FINANCE_NUMSRV } },
  });

  return result.recordset ?? [];
}

/**
 * Effectue un UPSERT sur les notes de dossier (FSAENT.NOTDOS).
 * @param {string} NUMDOS - Numéro du dossier
 * @param {string} NOTDOS - Note du dossier
 * @returns {Promise<boolean>} True si succès
 */
export async function upsertFsaNotes(NUMDOS, NOTDOS) {
  if (!NUMDOS) throw new Error("MISSING_PARAMETERS");

  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      UPDATE FSAENT
        SET NOTDOS = @NOTDOS
      WHERE NUMDOS = @NUMDOS
    `,
    inputs: {
      NUMDOS: { type: sql.VarChar(50), value: NUMDOS },
      NOTDOS: { type: sql.NVarChar(250), value: NOTDOS },
    },
  });

  return true;
}

/**
 * Met à jour un service (FSAGES) + remplace intégralement la liste de ses
 * utilisateurs habilités (FSAGES_UTILISATEURS). Même contrat d'entrée
 * qu'avant : ENBUSRS en chaîne "1;2;3".
 */
export async function patchGestionnaire(
  NUMGES,
  VALGES,
  CREGES,
  ENBUSRS,
  CREUSR,
) {
  if (!NUMGES) throw new Error("MISSING_PARAMETERS");

  const usrIds = parseEnbusrs(ENBUSRS);

  const db = getDbConnexion(import.meta.url);
  const transaction = new sql.Transaction(db);

  try {
    await transaction.begin();

    const requestUpdate = new sql.Request(transaction);
    requestUpdate.input("NUMGES", sql.VarChar(15), NUMGES);
    requestUpdate.input("VALGES", sql.Bit, VALGES);
    requestUpdate.input("CREGES", sql.Bit, CREGES);
    requestUpdate.input("CREUSR", sql.NVarChar(250), CREUSR);

    const updateResult = await requestUpdate.query(`
      UPDATE FSAGES
      SET
        [VALGES] = @VALGES,
        [CREGES] = @CREGES,
        [MODUSR] = @CREUSR,
        [MODDAT] = SYSUTCDATETIME()
      OUTPUT INSERTED.GESID AS GESID
      WHERE [NUMGES] = @NUMGES
    `);

    const GESID = updateResult.recordset[0]?.GESID;
    if (!GESID) {
      await transaction.commit();
      return true;
    }

    const requestDeleteUsers = new sql.Request(transaction);
    requestDeleteUsers.input("GESID", sql.Int, GESID);
    await requestDeleteUsers.query(
      `DELETE FROM FSAGES_UTILISATEURS WHERE GESID = @GESID;`,
    );

    if (usrIds.length) {
      const requestInsertUsers = new sql.Request(transaction);
      requestInsertUsers.input("GESID", sql.Int, GESID);

      const values = usrIds.map((_, i) => `(@GESID, @USRID${i})`).join(",");
      usrIds.forEach((usrId, i) => {
        requestInsertUsers.input(`USRID${i}`, sql.Int, usrId);
      });

      await requestInsertUsers.query(
        `INSERT INTO FSAGES_UTILISATEURS (GESID, USRID) VALUES ${values};`,
      );
    }

    await transaction.commit();
    return true;
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}

/* -------------------------------------------------------------------------- */
/*                                 DELSERT                                    */
/* -------------------------------------------------------------------------- */

/**
 * Supprime toutes les nomenclatures liées à un NUMDOS puis insère les
 * nouvelles, dans une seule transaction (même remarque que delsertPjs).
 * @param {string} NUMDOS - Numéro du dossier
 * @param {Array} NOMENCLATURE - Tableau des objets nomenclature
 * @returns {Promise<boolean>}
 */
export async function delsertNomenclature(NUMDOS, NOMENCLATURE = []) {
  if (!NUMDOS) throw new Error("MISSING_PARAMETERS");
  if (!Array.isArray(NOMENCLATURE)) throw new Error("MISSING_PARAMETERS");

  const db = getDbConnexion(import.meta.url);
  const transaction = new sql.Transaction(db);

  try {
    await transaction.begin();

    const requestDelete = new sql.Request(transaction);
    requestDelete.input("NUMDOS", sql.VarChar(50), NUMDOS);
    await requestDelete.query(
      `DELETE FROM [dbo].[FSANOMENCLATURES] WHERE [NUMDOS] = @NUMDOS;`,
    );

    if (NOMENCLATURE.length === 0) {
      await transaction.commit();
      return true;
    }

    const requestInsert = new sql.Request(transaction);
    requestInsert.input("NUMDOS", sql.VarChar(50), NUMDOS);

    const insertQuery = `
      INSERT INTO [dbo].[FSANOMENCLATURES] (
        [NUMDOS],
        [ITMCAT],
        [DESCAT],
        [ITMREF],
        [ITMDES],
        [BASQTY],
        [CPNITMREF],
        [CPNITMDES],
        [BOMUOM],
        [BOMSTUCOE],
        [BOMQTY],
        [LIKQTY],
        [STU],
        [ITMMIL],
        [ITMMILN],
        [NOTLINC],
        [NOTDOS]
      ) VALUES
      ${NOMENCLATURE.map(
        (_, i) => `
        (@NUMDOS,
         @ITMCAT${i}, @DESCAT${i}, @ITMREF${i}, @ITMDES${i},
         @BASQTY${i}, @CPNITMREF${i}, @CPNITMDES${i}, @BOMUOM${i},
         @BOMSTUCOE${i}, @BOMQTY${i}, @LIKQTY${i}, @STU${i},
         @ITMMIL${i}, @ITMMILN${i}, @NOTLINC${i}, @NOTDOS${i})`,
      ).join(",\n")}
      ;
    `;

    NOMENCLATURE.forEach((n, i) => {
      requestInsert.input(`ITMCAT${i}`, sql.NVarChar(255), n.ITMCAT ?? null);
      requestInsert.input(`DESCAT${i}`, sql.NVarChar(255), n.DESCAT ?? null);
      requestInsert.input(`ITMREF${i}`, sql.NVarChar(15), n.ITMREF ?? null);
      requestInsert.input(`ITMDES${i}`, sql.NVarChar(255), n.ITMDES ?? null);
      requestInsert.input(`BASQTY${i}`, sql.Decimal(18, 6), n.BASQTY ?? null);
      requestInsert.input(
        `CPNITMREF${i}`,
        sql.NVarChar(255),
        n.CPNITMREF ?? null,
      );
      requestInsert.input(
        `CPNITMDES${i}`,
        sql.NVarChar(255),
        n.CPNITMDES ?? null,
      );
      requestInsert.input(`BOMUOM${i}`, sql.NVarChar(10), n.BOMUOM ?? null);
      requestInsert.input(
        `BOMSTUCOE${i}`,
        sql.Decimal(18, 6),
        n.BOMSTUCOE ?? null,
      );
      requestInsert.input(`BOMQTY${i}`, sql.Decimal(18, 6), n.BOMQTY ?? null);
      requestInsert.input(`LIKQTY${i}`, sql.Decimal(18, 6), n.LIKQTY ?? null);
      requestInsert.input(`STU${i}`, sql.NVarChar(10), n.STU ?? null);
      requestInsert.input(`ITMMIL${i}`, sql.Int, n.ITMMIL ?? null);
      requestInsert.input(`ITMMILN${i}`, sql.Int, n.ITMMILN ?? null);
      requestInsert.input(`NOTLINC${i}`, sql.NVarChar(250), n.NOTLINC ?? null);
      requestInsert.input(`NOTDOS${i}`, sql.NVarChar(250), n.NOTDOS ?? null);
    });

    await requestInsert.query(insertQuery);

    await transaction.commit();
    return true;
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}

/**
 * Supprime un service (FSAGES) et ses utilisateurs habilités
 * (FSAGES_UTILISATEURS). Contrairement à FSAENT/FSACLIENTS/etc., la FK
 * FSAGES_UTILISATEURS → FSAGES n'a pas de ON DELETE CASCADE dans le script
 * fourni : on supprime explicitement les lignes filles d'abord.
 */
export async function deleteGestionnaire(NUMGES) {
  if (!NUMGES) throw new Error("MISSING_PARAMETERS");

  await runQuery({
    moduleUrl: import.meta.url,
    query: `
      DELETE gu
      FROM FSAGES_UTILISATEURS gu
      INNER JOIN FSAGES g ON g.GESID = gu.GESID
      WHERE g.NUMGES = @NUMGES;

      DELETE FROM FSAGES
      WHERE [NUMGES] = @NUMGES
    `,
    inputs: { NUMGES: { type: sql.VarChar(15), value: NUMGES } },
  });

  return true;
}

/**
 * "1;2;3" -> [1, 2, 3] (mêmes règles que le parsing front historique côté
 * modules/fsa/utils.js#formatGestionnaires : entiers positifs uniquement).
 */
function parseEnbusrs(str) {
  return (str ?? "")
    .split(";")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}
