/* ═══════════════════════════════════════════════════════════════════════════
   USERSMANAGER — Mot de passe temporaire des utilisateurs externes
   Module API : modules/usersmanager (syncExternalUserPassword,
   resetExternalUserPassword) et core/middlewares/auth.middleware.js
   (loginMiddleware, changeExternalPasswordMiddleware).

   Le mot de passe généré par l'API et envoyé par mail (création d'un externe,
   passage interne → externe, réinitialisation depuis users-manager) est
   TEMPORAIRE :
     - PSWTMP = 1 : la connexion est refusée (PASSWORD_CHANGE_REQUIRED) tant
       que l'utilisateur n'a pas choisi son propre mot de passe sur la page
       /login/password ;
     - PSWEXP     : au-delà de cette date, le mot de passe temporaire ne permet
       plus rien (TEMP_PASSWORD_EXPIRED) : un gestionnaire doit le
       réinitialiser.
   Un mot de passe choisi par l'utilisateur : PSWTMP = 0, PSWEXP = NULL.

   Script idempotent, à exécuter une fois par environnement sur la base
   USERSMANAGER avec un compte disposant des droits DDL.
═══════════════════════════════════════════════════════════════════════════ */

USE [USERSMANAGER];
GO

-- À la création de la colonne seulement (le script reste rejouable sans
-- écraser un mot de passe déjà choisi) : les mots de passe envoyés avant
-- cette évolution sont considérés comme temporaires, sans date d'expiration
-- pour ne bloquer personne. SQL dynamique : la colonne n'existe pas encore
-- à la compilation du lot.
IF COL_LENGTH(N'dbo.USERS', N'PSWTMP') IS NULL
BEGIN
  ALTER TABLE [dbo].[USERS]
    ADD [PSWTMP] [bit] NOT NULL
      CONSTRAINT [DF_USERS_PSWTMP] DEFAULT (0);

  EXEC (N'UPDATE [dbo].[USERS] SET [PSWTMP] = 1
          WHERE [ISEXT] = 1 AND NULLIF([PSWHSH], N'''') IS NOT NULL;');
END
GO

IF COL_LENGTH(N'dbo.USERS', N'PSWEXP') IS NULL
BEGIN
  ALTER TABLE [dbo].[USERS] ADD [PSWEXP] [datetime] NULL;
END
GO
