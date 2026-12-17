/* =============================================================================
   Délais automatiques du ticketing

   SERVICES — réglés par les ADMIN et plus membres du service, pour tous les
   tickets dont c'est le service principal :
     AUTOCLSDAYS -> jours avant la clôture automatique d'un ticket résolu
                    (0 = jamais, défaut)
     DEFCLSDAYS  -> jours avant la clôture définitive d'un ticket
                    clôturé/annulé (0 = jamais, défaut 30)

   USERSETTINGS — propres à chaque utilisateur :
     MAILGRPMIN  -> minutes de regroupement des mails de SES demandes
                    (0 = envoi immédiat, défaut 2)
     REMINDMIN   -> minutes entre deux rappels des tickets non vus
                    (0 = aucun rappel, défaut 5)
     AUTOSAVEMS  -> millisecondes d'inactivité avant l'enregistrement
                    automatique de la fiche ticket (défaut 1500)

   Lecture / écriture : modules/ticketing/services.js (getServiceDelays,
   updateServiceDelays, getUserSettings, upsertUserSettings). Tant que ce
   script n'est pas passé, l'API utilise les valeurs par défaut et refuse
   seulement l'enregistrement de ces délais.

   Supprime aussi USERSETTINGS.AUTOCLSDAYS et DEFCLSDAYS, créées par une
   première version de ce script (USERSETTINGS_delais.alter.sql) : ces délais
   sont désormais portés par SERVICES.

   À exécuter sur la base TICKETING. Script rejouable.
   ============================================================================= */
SET ANSI_NULLS ON;
GO
SET QUOTED_IDENTIFIER ON;
GO

IF COL_LENGTH(N'dbo.SERVICES', N'AUTOCLSDAYS') IS NULL
    ALTER TABLE [dbo].[SERVICES] ADD [AUTOCLSDAYS] INT NOT NULL
        CONSTRAINT [DF_SERVICES_AUTOCLSDAYS] DEFAULT (0)
        CONSTRAINT [CK_SERVICES_AUTOCLSDAYS] CHECK ([AUTOCLSDAYS] BETWEEN 0 AND 365);
GO
IF COL_LENGTH(N'dbo.SERVICES', N'DEFCLSDAYS') IS NULL
    ALTER TABLE [dbo].[SERVICES] ADD [DEFCLSDAYS] INT NOT NULL
        CONSTRAINT [DF_SERVICES_DEFCLSDAYS] DEFAULT (30)
        CONSTRAINT [CK_SERVICES_DEFCLSDAYS] CHECK ([DEFCLSDAYS] BETWEEN 0 AND 365);
GO
IF COL_LENGTH(N'dbo.USERSETTINGS', N'MAILGRPMIN') IS NULL
    ALTER TABLE [dbo].[USERSETTINGS] ADD [MAILGRPMIN] INT NOT NULL
        CONSTRAINT [DF_USERSETTINGS_MAILGRPMIN] DEFAULT (2)
        CONSTRAINT [CK_USERSETTINGS_MAILGRPMIN] CHECK ([MAILGRPMIN] BETWEEN 0 AND 60);
GO
IF COL_LENGTH(N'dbo.USERSETTINGS', N'REMINDMIN') IS NULL
    ALTER TABLE [dbo].[USERSETTINGS] ADD [REMINDMIN] INT NOT NULL
        CONSTRAINT [DF_USERSETTINGS_REMINDMIN] DEFAULT (5)
        CONSTRAINT [CK_USERSETTINGS_REMINDMIN] CHECK ([REMINDMIN] BETWEEN 0 AND 240);
GO
IF COL_LENGTH(N'dbo.USERSETTINGS', N'AUTOSAVEMS') IS NULL
    ALTER TABLE [dbo].[USERSETTINGS] ADD [AUTOSAVEMS] INT NOT NULL
        CONSTRAINT [DF_USERSETTINGS_AUTOSAVEMS] DEFAULT (1500)
        CONSTRAINT [CK_USERSETTINGS_AUTOSAVEMS] CHECK ([AUTOSAVEMS] BETWEEN 500 AND 30000);
GO

/* ── Colonnes abandonnées (contraintes d'abord, sinon DROP COLUMN échoue) ── */
IF COL_LENGTH(N'dbo.USERSETTINGS', N'AUTOCLSDAYS') IS NOT NULL
BEGIN
    ALTER TABLE [dbo].[USERSETTINGS] DROP CONSTRAINT IF EXISTS [DF_USERSETTINGS_AUTOCLSDAYS];
    ALTER TABLE [dbo].[USERSETTINGS] DROP CONSTRAINT IF EXISTS [CK_USERSETTINGS_AUTOCLSDAYS];
    ALTER TABLE [dbo].[USERSETTINGS] DROP COLUMN [AUTOCLSDAYS];
END;
GO
IF COL_LENGTH(N'dbo.USERSETTINGS', N'DEFCLSDAYS') IS NOT NULL
BEGIN
    ALTER TABLE [dbo].[USERSETTINGS] DROP CONSTRAINT IF EXISTS [DF_USERSETTINGS_DEFCLSDAYS];
    ALTER TABLE [dbo].[USERSETTINGS] DROP CONSTRAINT IF EXISTS [CK_USERSETTINGS_DEFCLSDAYS];
    ALTER TABLE [dbo].[USERSETTINGS] DROP COLUMN [DEFCLSDAYS];
END;
GO
