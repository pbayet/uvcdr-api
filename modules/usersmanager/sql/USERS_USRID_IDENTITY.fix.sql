/* ============================================================================
   USERSMANAGER.dbo.USERS — rétablir IDENTITY(1,1) sur USRID

   Symptôme : création d'un utilisateur dans users-manager →
     "Cannot insert the value NULL into column 'USRID', table
      'USERSMANAGER.dbo.USERS'; column does not allow nulls."
   L'INSERT de upsertUser (modules/usersmanager/services.js) n'envoie jamais
   USRID : il compte sur IDENTITY(1,1), prévu par USERSMANGER.tables.sql.
   Une table recréée par un import / une copie (SELECT INTO, assistant
   d'import, script de données) perd cette propriété.

   Étape 1 (lecture seule) : diagnostic. Étape 2 : correction, uniquement si
   IS_IDENTITY = 0 ; tout est fait dans une transaction (annulée en cas
   d'erreur). La table n'est pas recopiée : ALTER TABLE ... SWITCH ne fait que
   déplacer les données (métadonnées), les USRID existants sont conservés.
   Faire une sauvegarde de la base avant de lancer l'étape 2.
============================================================================ */
USE [USERSMANAGER];
GO

/* ─── Étape 1 : diagnostic ──────────────────────────────────────────────── */
SELECT
  COLUMNPROPERTY(OBJECT_ID('dbo.USERS'), 'USRID', 'IsIdentity') AS IS_IDENTITY,
  IDENT_CURRENT('dbo.USERS')                                     AS IDENT_CURRENT,
  (SELECT MAX(USRID) FROM dbo.USERS)                             AS MAX_USRID,
  (SELECT COUNT(*) FROM dbo.USERS)                               AS NB_USERS;

-- Autres objets portés par USERS : les index non clustered (non uniques ou
-- uniques, hors contraintes) sont recréés à l'identique par l'étape 2 ; les
-- triggers, defaults et autres types d'index arrêtent le script.
SELECT 'TRIGGER' AS KIND, name FROM sys.triggers WHERE parent_id = OBJECT_ID('dbo.USERS')
UNION ALL
SELECT 'DEFAULT', name FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID('dbo.USERS')
UNION ALL
SELECT 'INDEX', name FROM sys.indexes
 WHERE object_id = OBJECT_ID('dbo.USERS') AND is_primary_key = 0 AND type > 0;
GO

/* ─── Étape 2 : correction ──────────────────────────────────────────────── */
SET XACT_ABORT ON;
SET NOCOUNT ON;

IF COLUMNPROPERTY(OBJECT_ID('dbo.USERS'), 'USRID', 'IsIdentity') = 1
BEGIN
  PRINT 'USERS.USRID est déjà IDENTITY : rien à faire.';
  RETURN;
END;

IF EXISTS (SELECT 1 FROM sys.triggers WHERE parent_id = OBJECT_ID('dbo.USERS'))
   OR EXISTS (SELECT 1 FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID('dbo.USERS'))
   OR EXISTS (SELECT 1 FROM sys.indexes
               WHERE object_id = OBJECT_ID('dbo.USERS') AND is_primary_key = 0 AND type > 0
                 AND (type <> 2 OR is_unique_constraint = 1 OR is_disabled = 1))
BEGIN
  RAISERROR('USERS porte des triggers / defaults / index particuliers : à traiter manuellement (cf. étape 1).', 16, 1);
  RETURN;
END;

BEGIN TRANSACTION;

-- 1. Clés étrangères touchant USERS (vers et depuis) : définition conservée
--    pour les recréer, puis suppression (SWITCH les interdit).
DECLARE @fks TABLE (DROP_SQL NVARCHAR(MAX), CREATE_SQL NVARCHAR(MAX));

INSERT INTO @fks (DROP_SQL, CREATE_SQL)
SELECT
  N'ALTER TABLE ' + QUOTENAME(SCHEMA_NAME(pt.schema_id)) + N'.' + QUOTENAME(pt.name)
    + N' DROP CONSTRAINT ' + QUOTENAME(fk.name),
  N'ALTER TABLE ' + QUOTENAME(SCHEMA_NAME(pt.schema_id)) + N'.' + QUOTENAME(pt.name)
    + N' WITH CHECK ADD CONSTRAINT ' + QUOTENAME(fk.name) + N' FOREIGN KEY ('
    + STUFF((SELECT N',' + QUOTENAME(c.name)
               FROM sys.foreign_key_columns fkc
               JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id
              WHERE fkc.constraint_object_id = fk.object_id
              ORDER BY fkc.constraint_column_id
              FOR XML PATH('')), 1, 1, N'')
    + N') REFERENCES ' + QUOTENAME(SCHEMA_NAME(rt.schema_id)) + N'.' + QUOTENAME(rt.name) + N' ('
    + STUFF((SELECT N',' + QUOTENAME(c.name)
               FROM sys.foreign_key_columns fkc
               JOIN sys.columns c ON c.object_id = fkc.referenced_object_id AND c.column_id = fkc.referenced_column_id
              WHERE fkc.constraint_object_id = fk.object_id
              ORDER BY fkc.constraint_column_id
              FOR XML PATH('')), 1, 1, N'')
    + N')'
FROM sys.foreign_keys fk
JOIN sys.tables pt ON pt.object_id = fk.parent_object_id
JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
WHERE fk.referenced_object_id = OBJECT_ID('dbo.USERS')
   OR fk.parent_object_id     = OBJECT_ID('dbo.USERS');

DECLARE @sql NVARCHAR(MAX);
DECLARE c CURSOR LOCAL FAST_FORWARD FOR SELECT DROP_SQL FROM @fks;
OPEN c; FETCH NEXT FROM c INTO @sql;
WHILE @@FETCH_STATUS = 0 BEGIN EXEC sp_executesql @sql; FETCH NEXT FROM c INTO @sql; END;
CLOSE c; DEALLOCATE c;

-- 2. Table identique, avec IDENTITY sur USRID (cf. USERSMANGER.tables.sql).
CREATE TABLE [dbo].[USERS_IDENTITY](
  [USRID]  [int] IDENTITY(1,1) NOT NULL,
  [ADID]   [nvarchar](255) NULL,
  [LSTNAM] [nvarchar](255) NULL,
  [FSTNAM] [nvarchar](255) NULL,
  [EMAIL]  [nvarchar](255) NULL,
  [PHNNUM] [nvarchar](255) NULL,
  [PSWHSH] [nvarchar](255) NULL,
  [POSID]  [int] NULL,
  [ISEXT]  [bit] NULL,
  [ACTIVE] [bit] NULL,
  [CREDAT] [datetime] NULL,
  [UPDDAT] [datetime] NULL,
  [CREUSR] [int] NULL,
  [UPDUSR] [int] NULL,
  CONSTRAINT [PK_USERS_USRID] PRIMARY KEY CLUSTERED ([USRID] ASC)
) ON [PRIMARY];

-- 2 bis. Mêmes index non clustered que USERS (SWITCH l'exige) : colonnes
--        clés et leur ordre, colonnes incluses, filtre. Les noms d'index sont
--        propres à chaque table : pas de conflit avec ceux de USERS.
DECLARE @idx TABLE (CREATE_SQL NVARCHAR(MAX));

INSERT INTO @idx (CREATE_SQL)
SELECT
  N'CREATE ' + CASE WHEN i.is_unique = 1 THEN N'UNIQUE ' ELSE N'' END
    + N'NONCLUSTERED INDEX ' + QUOTENAME(i.name) + N' ON [dbo].[USERS_IDENTITY] ('
    + STUFF((SELECT N',' + QUOTENAME(c.name) + CASE WHEN ic.is_descending_key = 1 THEN N' DESC' ELSE N' ASC' END
               FROM sys.index_columns ic
               JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
              WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
              ORDER BY ic.key_ordinal
              FOR XML PATH('')), 1, 1, N'')
    + N')'
    + ISNULL(N' INCLUDE (' + STUFF((SELECT N',' + QUOTENAME(c.name)
               FROM sys.index_columns ic
               JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
              WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 1
              ORDER BY ic.index_column_id
              FOR XML PATH('')), 1, 1, N'') + N')', N'')
    + CASE WHEN i.has_filter = 1 THEN N' WHERE ' + i.filter_definition ELSE N'' END
FROM sys.indexes i
WHERE i.object_id = OBJECT_ID('dbo.USERS') AND i.type = 2 AND i.is_primary_key = 0;

DECLARE c3 CURSOR LOCAL FAST_FORWARD FOR SELECT CREATE_SQL FROM @idx;
OPEN c3; FETCH NEXT FROM c3 INTO @sql;
WHILE @@FETCH_STATUS = 0 BEGIN PRINT @sql; EXEC sp_executesql @sql; FETCH NEXT FROM c3 INTO @sql; END;
CLOSE c3; DEALLOCATE c3;

-- 3. Déplacement des données (métadonnées seulement), puis remplacement.
--    Échoue proprement si les colonnes de USERS diffèrent de celles ci-dessus.
ALTER TABLE [dbo].[USERS] SWITCH TO [dbo].[USERS_IDENTITY];
DROP TABLE [dbo].[USERS];
EXEC sp_rename 'dbo.USERS_IDENTITY', 'USERS';

-- 4. Le prochain USRID repart après le plus grand existant.
DBCC CHECKIDENT ('dbo.USERS', RESEED);

-- 5. Clés étrangères recréées à l'identique.
DECLARE c2 CURSOR LOCAL FAST_FORWARD FOR SELECT CREATE_SQL FROM @fks;
OPEN c2; FETCH NEXT FROM c2 INTO @sql;
WHILE @@FETCH_STATUS = 0 BEGIN EXEC sp_executesql @sql; FETCH NEXT FROM c2 INTO @sql; END;
CLOSE c2; DEALLOCATE c2;

COMMIT TRANSACTION;

SELECT
  COLUMNPROPERTY(OBJECT_ID('dbo.USERS'), 'USRID', 'IsIdentity') AS IS_IDENTITY,
  IDENT_CURRENT('dbo.USERS')                                     AS IDENT_CURRENT,
  (SELECT COUNT(*) FROM dbo.USERS)                               AS NB_USERS;
GO
