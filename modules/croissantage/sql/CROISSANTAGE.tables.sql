/* ═══════════════════════════════════════════════════════════════
   CROISSANTAGE — journal des postes laissés déverrouillés
   Base : CROISSANTAGE — module API : modules/croissantage

   La page de sensibilisation (application IIS /croissantage, authentification
   Windows) appelle son relais enregistrer.ashx à son ouverture, qui transmet
   le compte Windows à POST /api/croissantage/relay/events : une ligne par
   poste « croissanté ». (POST /public/events reste possible, sans compte.)

   Tables :
     CRSEVENTS   un croissantage = une ligne (date, poste, IP, compte, navigateur)

   Vues :
     V_CRSEVENTS    journal lisible (date / heure séparées), pour SSMS ou Excel
     V_CRSPARPOSTE  nombre de croissantages et dernier passage par poste
     V_CRSPARUTILISATEUR  idem par utilisateur

   Script idempotent : relançable sans erreur (objets créés s'ils n'existent pas).
═══════════════════════════════════════════════════════════════ */

USE [master];
GO

IF DB_ID(N'CROISSANTAGE') IS NULL
BEGIN
    CREATE DATABASE [CROISSANTAGE];
END
GO

ALTER DATABASE [CROISSANTAGE] SET RECOVERY SIMPLE;
GO

USE [CROISSANTAGE];
GO

SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

/* Compte applicatif de l'API (cf. DB_USER dans config/env/<environnement>.env) */
IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'UVCDR_User')
   AND NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'UVCDR_User')
BEGIN
    CREATE USER [UVCDR_User] FOR LOGIN [UVCDR_User];
    ALTER ROLE [db_datareader] ADD MEMBER [UVCDR_User];
    ALTER ROLE [db_datawriter] ADD MEMBER [UVCDR_User];
END
GO

/* ───────────────────────────────────────────
   CRSEVENTS — un croissantage
   EVTDAT : heure de Paris (calculée par SQL Server, pas par le poste)
   POSTE  : nom court du poste (DNS inverse), NULL si introuvable
   DNSNAM : nom DNS complet
   IPADDR : adresse IP du poste (IPv4 ou IPv6)
   USRAGT : navigateur (User-Agent)
   USRWIN : compte Windows transmis par IIS (DOMAINE\identifiant), NULL sans relais
   USREMAIL / USRNAM : email et nom complet retrouvés dans l'AD (LDAP)
   MAILDAT / MAILTO  : email « c'est moi qui paie les croissants » envoyé au nom
                       de USREMAIL depuis la page (date, destinataires) — un seul
                       par croissantage
─────────────────────────────────────────── */
IF OBJECT_ID(N'dbo.CRSEVENTS', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.CRSEVENTS (
        EVTID   INT IDENTITY(1,1) NOT NULL,
        EVTDAT  DATETIME2(0)   NOT NULL
            CONSTRAINT DF_CRSEVENTS_EVTDAT
            DEFAULT (CAST(SYSDATETIMEOFFSET() AT TIME ZONE 'Romance Standard Time' AS DATETIME2(0))),
        POSTE   NVARCHAR(64)   NULL,
        DNSNAM  NVARCHAR(255)  NULL,
        IPADDR  VARCHAR(45)    NULL,
        USRAGT  NVARCHAR(512)  NULL,
        CONSTRAINT PK_CRSEVENTS PRIMARY KEY CLUSTERED (EVTID)
    );
END
GO

/* Colonnes utilisateur (ajoutées en v2.22 : migration des bases existantes) */
IF COL_LENGTH(N'dbo.CRSEVENTS', N'USRWIN') IS NULL
    ALTER TABLE dbo.CRSEVENTS ADD USRWIN NVARCHAR(128) NULL;
IF COL_LENGTH(N'dbo.CRSEVENTS', N'USREMAIL') IS NULL
    ALTER TABLE dbo.CRSEVENTS ADD USREMAIL NVARCHAR(254) NULL;
IF COL_LENGTH(N'dbo.CRSEVENTS', N'USRNAM') IS NULL
    ALTER TABLE dbo.CRSEVENTS ADD USRNAM NVARCHAR(128) NULL;
GO

/* Email d'annonce des croissants (ajouté en v2.23) */
IF COL_LENGTH(N'dbo.CRSEVENTS', N'MAILDAT') IS NULL
    ALTER TABLE dbo.CRSEVENTS ADD MAILDAT DATETIME2(0) NULL;
IF COL_LENGTH(N'dbo.CRSEVENTS', N'MAILTO') IS NULL
    ALTER TABLE dbo.CRSEVENTS ADD MAILTO NVARCHAR(4000) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_CRSEVENTS_EVTDAT' AND object_id = OBJECT_ID(N'dbo.CRSEVENTS'))
    CREATE INDEX IX_CRSEVENTS_EVTDAT ON dbo.CRSEVENTS (EVTDAT DESC);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_CRSEVENTS_IPADDR' AND object_id = OBJECT_ID(N'dbo.CRSEVENTS'))
    CREATE INDEX IX_CRSEVENTS_IPADDR ON dbo.CRSEVENTS (IPADDR, EVTDAT DESC);
GO

/* ───────────────────────────────────────────
   Vues de consultation
─────────────────────────────────────────── */
CREATE OR ALTER VIEW dbo.V_CRSEVENTS AS
SELECT
    e.EVTID,
    CONVERT(CHAR(10), e.EVTDAT, 103)  AS [Date],
    CONVERT(CHAR(8),  e.EVTDAT, 108)  AS [Heure],
    ISNULL(e.POSTE, N'(inconnu)')     AS [Poste],
    e.DNSNAM                          AS [Nom DNS complet],
    e.IPADDR                          AS [Adresse IP],
    e.USRNAM                          AS [Utilisateur],
    e.USREMAIL                        AS [Email],
    e.USRWIN                          AS [Compte Windows],
    e.USRAGT                          AS [Navigateur],
    e.MAILDAT                         AS [Email croissants envoyé le],
    e.MAILTO                          AS [Email croissants destinataires],
    e.EVTDAT
FROM dbo.CRSEVENTS AS e;
GO

CREATE OR ALTER VIEW dbo.V_CRSPARPOSTE AS
SELECT
    ISNULL(e.POSTE, N'(inconnu)')  AS [Poste],
    COUNT(*)                       AS [Croissantages],
    MIN(e.EVTDAT)                  AS [Premier],
    MAX(e.EVTDAT)                  AS [Dernier],
    MAX(e.IPADDR)                  AS [Derniere IP]
FROM dbo.CRSEVENTS AS e
GROUP BY ISNULL(e.POSTE, N'(inconnu)');
GO

CREATE OR ALTER VIEW dbo.V_CRSPARUTILISATEUR AS
SELECT
    COALESCE(e.USRNAM, e.USRWIN, N'(inconnu)')  AS [Utilisateur],
    MAX(e.USREMAIL)                             AS [Email],
    COUNT(*)                                    AS [Croissantages],
    MIN(e.EVTDAT)                               AS [Premier],
    MAX(e.EVTDAT)                               AS [Dernier],
    MAX(e.POSTE)                                AS [Dernier poste]
FROM dbo.CRSEVENTS AS e
GROUP BY COALESCE(e.USRNAM, e.USRWIN, N'(inconnu)');
GO

/* Exemples :
   SELECT * FROM dbo.V_CRSEVENTS ORDER BY EVTDAT DESC;
   SELECT * FROM dbo.V_CRSPARPOSTE ORDER BY [Croissantages] DESC;
   SELECT * FROM dbo.V_CRSPARUTILISATEUR ORDER BY [Croissantages] DESC;
   -- Fin de campagne (RGPD) : TRUNCATE TABLE dbo.CRSEVENTS;
*/
