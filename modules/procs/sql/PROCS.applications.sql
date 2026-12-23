/* ═══════════════════════════════════════════════════════════════
   PROCS — Applications UNIS

   1. PROCEDURES.APPID / APPRESTRICT : application UNIS à laquelle la fiche
      est affiliée (USERSMANAGER.dbo.APPLICATIONS.APPID, facultative) et
      affichage réservé, ou non, aux personnes qui ont un droit sur elle.
   2. PROCCATEGORIES.SYSCODE / APPID : catégories système, créées et
      renommées par l'API, ni supprimables ni déplaçables :
        APPROOT  « Applications UNIS » (une seule, catégorie principale)
        APP      une par application UNIS active (APPID), sous la précédente ;
                 on y ajoute librement des sous-catégories.
      Les lignes elles-mêmes sont créées par l'API (services.syncAppCategories)
      à la première lecture des catégories, puis à chaque nouvelle application.
      Une catégorie déjà créée à la main sous le même nom est reprise ici.

   À exécuter sur chaque environnement après PROCS.tables.sql et AVANT de
   déployer l'API qui lit ces colonnes. Script idempotent.
═══════════════════════════════════════════════════════════════ */

USE [PROCS];
GO

SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

/* ─── 1. Fiches ─────────────────────────────────────────────────── */
IF COL_LENGTH(N'dbo.PROCEDURES', N'APPID') IS NULL
    ALTER TABLE dbo.PROCEDURES ADD APPID INT NULL;
GO

IF COL_LENGTH(N'dbo.PROCEDURES', N'APPRESTRICT') IS NULL
    ALTER TABLE dbo.PROCEDURES ADD APPRESTRICT BIT NOT NULL
        CONSTRAINT DF_PROCEDURES_APPRESTRICT DEFAULT (0);
GO

/* ─── 2. Catégories système ─────────────────────────────────────── */
IF COL_LENGTH(N'dbo.PROCCATEGORIES', N'SYSCODE') IS NULL
    ALTER TABLE dbo.PROCCATEGORIES ADD SYSCODE VARCHAR(10) NULL
        CONSTRAINT CK_PROCCATEGORIES_SYSCODE CHECK (SYSCODE IN ('APPROOT', 'APP'));
GO

IF COL_LENGTH(N'dbo.PROCCATEGORIES', N'APPID') IS NULL
    ALTER TABLE dbo.PROCCATEGORIES ADD APPID INT NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_PROCCATEGORIES_APPROOT' AND object_id = OBJECT_ID(N'dbo.PROCCATEGORIES'))
    CREATE UNIQUE NONCLUSTERED INDEX UX_PROCCATEGORIES_APPROOT ON dbo.PROCCATEGORIES (SYSCODE)
        WHERE SYSCODE = 'APPROOT';
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_PROCCATEGORIES_APPID' AND object_id = OBJECT_ID(N'dbo.PROCCATEGORIES'))
    CREATE UNIQUE NONCLUSTERED INDEX UX_PROCCATEGORIES_APPID ON dbo.PROCCATEGORIES (APPID)
        WHERE APPID IS NOT NULL;
GO

/* ─── 3. Reprise des catégories déjà créées à la main ───────────── */
IF NOT EXISTS (SELECT 1 FROM dbo.PROCCATEGORIES WHERE SYSCODE = 'APPROOT')
    UPDATE dbo.PROCCATEGORIES SET SYSCODE = 'APPROOT', NAME = N'Applications UNIS'
    WHERE CATID = (
        SELECT MIN(CATID) FROM dbo.PROCCATEGORIES
        WHERE PARENTID IS NULL AND NAME COLLATE French_CI_AI = N'Applications UNIS'
    );
GO

WITH reprise AS (
    SELECT c.SYSCODE, c.APPID, a.APPID AS NEWAPPID,
           ROW_NUMBER() OVER (PARTITION BY a.APPID ORDER BY c.CATID) AS RN,
           ROW_NUMBER() OVER (PARTITION BY c.CATID ORDER BY a.APPID) AS RNC
    FROM dbo.PROCCATEGORIES AS c
    INNER JOIN dbo.PROCCATEGORIES AS r ON r.CATID = c.PARENTID AND r.SYSCODE = 'APPROOT'
    INNER JOIN USERSMANAGER.dbo.APPLICATIONS AS a
        ON a.APPNAM COLLATE French_CI_AI = c.NAME COLLATE French_CI_AI
    WHERE c.SYSCODE IS NULL AND a.ACTIVE = 1 AND a.APPTYP = 'APP' AND a.APPCOD NOT IN (N'HOME', N'BAS')
      AND NOT EXISTS (SELECT 1 FROM dbo.PROCCATEGORIES AS x WHERE x.APPID = a.APPID)
)
UPDATE reprise SET SYSCODE = 'APP', APPID = NEWAPPID
WHERE RN = 1 AND RNC = 1;
GO
