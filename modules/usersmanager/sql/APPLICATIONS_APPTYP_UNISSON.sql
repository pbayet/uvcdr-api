/* ═══════════════════════════════════════════════════════════════════════════
   USERSMANAGER — Type d'application (APPLICATIONS.APPTYP) et application
   « Unisson » (APPCOD UNS) pour régler l'accès à l'assistant IA

   APPTYP :
     - 'APP'     : application ouvrable (tuile du portail, « Changer
                   d'application » d'app-shell) — toutes les applications
                   existantes ;
     - 'SERVICE' : ne porte que des droits, n'est jamais listée à l'accueil
                   (GET /usersmanager/home/applications l'exclut).

   UNS (SERVICE) : niveau d'accès à l'assistant Unisson, toutes applications
   hôtes confondues (FSA, Ticketing…), réglé dans users-manager comme pour
   une application (directement ou par groupe). Lu par l'API dans
   core/services/ai.access.js. Désactiver l'application coupe l'assistant
   pour tout le monde.

   Reprise de l'existant : l'assistant était réservé aux DEV de FSA et de
   Ticketing. Ces utilisateurs reçoivent le droit DEV sur UNS (direct), pour
   qu'aucun accès ne se perde au déploiement.

   Script idempotent, à exécuter une fois par environnement sur la base
   USERSMANAGER (droits DDL), AVANT de déployer l'API qui lit APPTYP.
═══════════════════════════════════════════════════════════════════════════ */

USE [USERSMANAGER];
GO

SET ANSI_NULLS ON;
GO
SET QUOTED_IDENTIFIER ON;
GO

/* ─── 1. Colonne APPTYP ─────────────────────────────────────────────────── */
IF COL_LENGTH(N'dbo.APPLICATIONS', N'APPTYP') IS NULL
BEGIN
  ALTER TABLE [dbo].[APPLICATIONS]
    ADD [APPTYP] [varchar](10) NOT NULL
      CONSTRAINT [DF_APPLICATIONS_APPTYP] DEFAULT ('APP');
END
GO

IF OBJECT_ID(N'dbo.CK_APPLICATIONS_APPTYP', N'C') IS NULL
BEGIN
  ALTER TABLE [dbo].[APPLICATIONS] WITH CHECK
    ADD CONSTRAINT [CK_APPLICATIONS_APPTYP] CHECK ([APPTYP] IN ('APP', 'SERVICE'));
END
GO

/* ─── 2. Application « Unisson » (service) ─────────────────────────────── */
IF NOT EXISTS (SELECT 1 FROM [dbo].[APPLICATIONS] WHERE [APPCOD] = N'UNS')
BEGIN
  INSERT INTO [dbo].[APPLICATIONS]
    ([APPCOD], [APPNAM], [APPDES], [ACTIVE], [MNTCE], [APPTYP], [CREDAT], [UPDDAT])
  VALUES
    (N'UNS', N'Unisson',
     N'Assistant IA intégré aux applications. Le niveau d''accès donné ici ouvre l''assistant dans toutes les applications où il est disponible.',
     1, 0, 'SERVICE', SYSDATETIME(), SYSDATETIME());
END
ELSE
BEGIN
  UPDATE [dbo].[APPLICATIONS] SET [APPTYP] = 'SERVICE' WHERE [APPCOD] = N'UNS';
END
GO

/* ─── 3. Reprise : DEV de FSA ou de Ticketing → DEV sur Unisson ─────────── */
DECLARE @UNS int = (SELECT [APPID] FROM [dbo].[APPLICATIONS] WHERE [APPCOD] = N'UNS');
DECLARE @DEV int = (SELECT TOP (1) [PRMID] FROM [dbo].[PERMISSIONS] WHERE [PRMNAM] = N'DEV' ORDER BY [PRMLVL]);

IF @UNS IS NOT NULL AND @DEV IS NOT NULL
BEGIN
  INSERT INTO [dbo].[PRMUSR] ([USRID], [APPID], [PRMID])
  SELECT DISTINCT up.[USRID], @UNS, @DEV
  FROM [dbo].[V_UserPermissions] up
  WHERE up.[APPCOD] IN (N'FSA', N'TCK')
    AND up.[PRMID] = @DEV
    AND NOT EXISTS (
      SELECT 1 FROM [dbo].[PRMUSR] x
      WHERE x.[USRID] = up.[USRID] AND x.[APPID] = @UNS
    );
END
GO
