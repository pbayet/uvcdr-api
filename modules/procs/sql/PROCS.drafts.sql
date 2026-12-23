/* ═══════════════════════════════════════════════════════════════
   PROCS — Brouillons de version

   PROCVERSIONS :
     STATE    DRAFT    : déposée, invisible des lecteurs, à valider ;
              VALID    : validée ou déposée directement (défaut, et état de
                         toutes les versions existantes) ;
              REJECTED : refusée, conservée pour la traçabilité.
     FILEUSR  rédacteur qui a déposé le fichier actuel (dépôt ou dernier
              remplacement) : ce n'est pas lui qui valide. NULL : CREUSR.
     VALUSR / VALDAT : auteur et date de la validation ou du refus.
   Un seul brouillon par fiche (UX_PROCVERSIONS_DRAFT).

   À exécuter sur chaque environnement après PROCS.applications.sql et AVANT
   de déployer l'API qui lit ces colonnes. Script idempotent.
═══════════════════════════════════════════════════════════════ */

USE [PROCS];
GO

SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF COL_LENGTH(N'dbo.PROCVERSIONS', N'STATE') IS NULL
    ALTER TABLE dbo.PROCVERSIONS ADD STATE VARCHAR(10) NOT NULL
        CONSTRAINT DF_PROCVERSIONS_STATE DEFAULT ('VALID')
        CONSTRAINT CK_PROCVERSIONS_STATE CHECK (STATE IN ('DRAFT', 'VALID', 'REJECTED'));
GO

IF COL_LENGTH(N'dbo.PROCVERSIONS', N'FILEUSR') IS NULL
    ALTER TABLE dbo.PROCVERSIONS ADD FILEUSR INT NULL;
GO

IF COL_LENGTH(N'dbo.PROCVERSIONS', N'VALUSR') IS NULL
    ALTER TABLE dbo.PROCVERSIONS ADD VALUSR INT NULL;
GO

IF COL_LENGTH(N'dbo.PROCVERSIONS', N'VALDAT') IS NULL
    ALTER TABLE dbo.PROCVERSIONS ADD VALDAT DATETIME2(0) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_PROCVERSIONS_DRAFT' AND object_id = OBJECT_ID(N'dbo.PROCVERSIONS'))
    CREATE UNIQUE NONCLUSTERED INDEX UX_PROCVERSIONS_DRAFT ON dbo.PROCVERSIONS (PRCID)
        WHERE STATE = 'DRAFT';
GO
