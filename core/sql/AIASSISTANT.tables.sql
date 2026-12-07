/* =============================================================================
   AIASSISTANT — Base commune de l'assistant IA Unisson (toutes applications)

   AICONV / AIMSG : historique des conversations. Une conversation (AICONV)
   appartient à UN utilisateur (USRID, USERSMANAGER) d'UNE application
   (APPCOD, ex. 'FSA') ; ses messages (AIMSG) sont supprimés avec elle
   (ON DELETE CASCADE).

   AIGUARD : réponses du modèle écartées par le garde-fou d'un module
   (reviewReply, cf. core/services/ai.agent.js), pour analyser ses erreurs.
   Chaque ligne est rattachée à la réponse finalement affichée (AIMSG,
   ROLE = 'assistant') et supprimée avec elle (même conservation que la
   conversation).
   - ACTION  : retry (modèle relancé), replace (réponse remplacée), call
               (outil appelé par le serveur), fallback (réponse de repli).
   - CONTENT : réponse écartée, telle que le modèle l'a écrite.
   - DETAIL  : consigne de relance, appel d'outil (JSON) ou texte de
               remplacement.

   AIKNOW : connaissances complémentaires de l'assistant (personnes et
   services, vocabulaire maison, règles…), tirées de l'analyse des
   conversations (module « Enrichir Unisson » de la page Statistiques de
   users-manager : export CSV + prompt, le LLM rédige les INSERT). Non
   purgée : elle n'est pas liée à la conservation de l'historique.
   - APPCOD   : application concernée (AICONV.APPCOD, ex. 'TCK'), NULL =
                toutes les applications.
   - CATEGORY : PERSONNE, SERVICE, VOCABULAIRE, REGLE, PROCEDURE, AUTRE.
   - SUBJECT  : ce sur quoi porte la connaissance (« Cédric », « compta »…).
   - CONTENT  : la connaissance, rédigée pour être donnée telle quelle au
                modèle (une ou deux phrases).
   - SOURCE   : justification (conversations d'origine, extrait…).
   - ACTIVE   : 0 = écartée sans être supprimée.

   - CONVID  : identifiant généré par le chat (@uvcdr/unisson, crypto.randomUUID).
   - TITLE   : première question, tronquée (~80 caractères).
   - PREVIEW : début de la dernière réponse, sans Markdown (liste de l'historique).
   - UPDDAT  : date du dernier échange (UTC), sert au tri et à la conservation.

   Connexion : config/db/aiassistant.db.config.js (DB_NAME_AIASSISTANT,
   DB_APP_CODE_AIASSISTANT, hôte et identifiants SQL mutualisés).
   Écriture / lecture / purge : core/services/ai.history.service.js
   (instance par application, ex. modules/fsa/assistant/history.js).
   Durée de conservation : AI_HISTORY_RETENTION_DAYS (défaut 30 jours, cf.
   core/config/aiHistory.config.js).

   Index :
   - IX_AICONV_USRID_APPCOD_UPDDAT : liste des conversations d'un utilisateur,
     triée par date ;
   - IX_AICONV_UPDDAT              : purge des conversations inactives ;
   - IX_AIMSG_CONVID_MSGID         : messages d'une conversation, dans l'ordre.
   - IX_AIGUARD_MSGID              : réponses écartées d'un message.
   - IX_AIGUARD_CREDAT             : analyse par période.
   - IX_AIKNOW_APPCOD_ACTIVE       : connaissances d'une application.

   Script rejouable : crée la base si besoin, puis les tables si elles
   n'existent pas. L'utilisateur SQL de l'API (DB_USER) doit ensuite avoir
   les droits de lecture / écriture sur la base (db_datareader,
   db_datawriter).
   ============================================================================= */
IF DB_ID(N'AIASSISTANT') IS NULL
    CREATE DATABASE [AIASSISTANT];
GO

USE [AIASSISTANT];
GO

SET ANSI_NULLS ON;
GO
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID(N'dbo.AICONV', N'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[AICONV](
        [CONVID]  [uniqueidentifier] NOT NULL,
        [APPCOD]  [varchar](20) NOT NULL,
        [USRID]   [int] NOT NULL,
        [TITLE]   [nvarchar](120) NOT NULL,
        [PREVIEW] [nvarchar](200) NULL,
        [CREDAT]  [datetime2](3) NOT NULL CONSTRAINT [DF_AICONV_CREDAT] DEFAULT (SYSUTCDATETIME()),
        [UPDDAT]  [datetime2](3) NOT NULL CONSTRAINT [DF_AICONV_UPDDAT] DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT [PK_AICONV] PRIMARY KEY CLUSTERED ([CONVID] ASC)
    );

    CREATE NONCLUSTERED INDEX [IX_AICONV_USRID_APPCOD_UPDDAT]
        ON [dbo].[AICONV] ([USRID], [APPCOD], [UPDDAT] DESC)
        INCLUDE ([TITLE], [PREVIEW]);

    CREATE NONCLUSTERED INDEX [IX_AICONV_UPDDAT]
        ON [dbo].[AICONV] ([UPDDAT])
        INCLUDE ([APPCOD]);

    EXEC sys.sp_addextendedproperty
        @name = N'MS_Description',
        @value = N'Conversations de l''assistant IA Unisson (une par utilisateur et application, toutes applications)',
        @level0type = N'SCHEMA', @level0name = N'dbo',
        @level1type = N'TABLE',  @level1name = N'AICONV';
END
GO

IF OBJECT_ID(N'dbo.AIMSG', N'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[AIMSG](
        [MSGID]   [bigint] IDENTITY(1,1) NOT NULL,
        [CONVID]  [uniqueidentifier] NOT NULL,
        [ROLE]    [varchar](10) NOT NULL,
        [CONTENT] [nvarchar](max) NOT NULL,
        [CREDAT]  [datetime2](3) NOT NULL CONSTRAINT [DF_AIMSG_CREDAT] DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT [PK_AIMSG] PRIMARY KEY CLUSTERED ([MSGID] ASC),
        CONSTRAINT [CK_AIMSG_ROLE] CHECK ([ROLE] IN ('user', 'assistant')),
        CONSTRAINT [FK_AIMSG_AICONV_CONVID] FOREIGN KEY ([CONVID])
            REFERENCES [dbo].[AICONV] ([CONVID]) ON DELETE CASCADE
    );

    CREATE NONCLUSTERED INDEX [IX_AIMSG_CONVID_MSGID]
        ON [dbo].[AIMSG] ([CONVID], [MSGID]);

    EXEC sys.sp_addextendedproperty
        @name = N'MS_Description',
        @value = N'Messages des conversations de l''assistant IA Unisson',
        @level0type = N'SCHEMA', @level0name = N'dbo',
        @level1type = N'TABLE',  @level1name = N'AIMSG';
END
GO

IF OBJECT_ID(N'dbo.AIGUARD', N'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[AIGUARD](
        [GRDID]   [bigint] IDENTITY(1,1) NOT NULL,
        [MSGID]   [bigint] NOT NULL,
        [ACTION]  [varchar](10) NOT NULL,
        [CONTENT] [nvarchar](max) NOT NULL,
        [DETAIL]  [nvarchar](max) NULL,
        [CREDAT]  [datetime2](3) NOT NULL CONSTRAINT [DF_AIGUARD_CREDAT] DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT [PK_AIGUARD] PRIMARY KEY CLUSTERED ([GRDID] ASC),
        CONSTRAINT [CK_AIGUARD_ACTION] CHECK ([ACTION] IN ('retry', 'replace', 'call', 'fallback')),
        CONSTRAINT [FK_AIGUARD_AIMSG_MSGID] FOREIGN KEY ([MSGID])
            REFERENCES [dbo].[AIMSG] ([MSGID]) ON DELETE CASCADE
    );

    CREATE NONCLUSTERED INDEX [IX_AIGUARD_MSGID]
        ON [dbo].[AIGUARD] ([MSGID]);

    CREATE NONCLUSTERED INDEX [IX_AIGUARD_CREDAT]
        ON [dbo].[AIGUARD] ([CREDAT])
        INCLUDE ([ACTION]);

    EXEC sys.sp_addextendedproperty
        @name = N'MS_Description',
        @value = N'Réponses de l''assistant IA Unisson écartées par le garde-fou (rattachées à la réponse affichée)',
        @level0type = N'SCHEMA', @level0name = N'dbo',
        @level1type = N'TABLE',  @level1name = N'AIGUARD';
END
GO

IF OBJECT_ID(N'dbo.AIKNOW', N'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[AIKNOW](
        [KNWID]    [int] IDENTITY(1,1) NOT NULL,
        [APPCOD]   [varchar](20) NULL,
        [CATEGORY] [varchar](20) NOT NULL,
        [SUBJECT]  [nvarchar](200) NOT NULL,
        [CONTENT]  [nvarchar](2000) NOT NULL,
        [SOURCE]   [nvarchar](1000) NULL,
        [ACTIVE]   [bit] NOT NULL CONSTRAINT [DF_AIKNOW_ACTIVE] DEFAULT (1),
        [CREDAT]   [datetime2](3) NOT NULL CONSTRAINT [DF_AIKNOW_CREDAT] DEFAULT (SYSUTCDATETIME()),
        [UPDDAT]   [datetime2](3) NOT NULL CONSTRAINT [DF_AIKNOW_UPDDAT] DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT [PK_AIKNOW] PRIMARY KEY CLUSTERED ([KNWID] ASC),
        CONSTRAINT [CK_AIKNOW_CATEGORY] CHECK ([CATEGORY] IN ('PERSONNE', 'SERVICE', 'VOCABULAIRE', 'REGLE', 'PROCEDURE', 'AUTRE'))
    );

    CREATE NONCLUSTERED INDEX [IX_AIKNOW_APPCOD_ACTIVE]
        ON [dbo].[AIKNOW] ([APPCOD], [ACTIVE])
        INCLUDE ([CATEGORY], [SUBJECT]);

    EXEC sys.sp_addextendedproperty
        @name = N'MS_Description',
        @value = N'Connaissances complémentaires de l''assistant IA Unisson, tirées de l''analyse des conversations',
        @level0type = N'SCHEMA', @level0name = N'dbo',
        @level1type = N'TABLE',  @level1name = N'AIKNOW';
END
GO
