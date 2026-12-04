/* ═══════════════════════════════════════════════════════════════
   FSA — Conditions de validation (FSAVALCNDSET) : corrections proposées
   À EXÉCUTER MANUELLEMENT (non lancé par l'API ni par le déploiement).

   Constaté en lisant la base (déc. 2026), en préparant la gestion des
   conditions depuis Paramètres > Gestionnaires :

   1. usp_UpdateFsaConditionResults déclare @NUMGES VARCHAR(10) alors que
      FSAVALCNDSET.NUMGES / FSAVALCNDRESULT.NUMGES sont en VARCHAR(15) : un
      code gestionnaire de plus de 10 caractères est tronqué, ses résultats
      ne correspondent plus à aucun gestionnaire → ses conditions ne sont
      jamais satisfaites.

   2. La procédure n'accepte pas l'opérateur '!=' (pourtant proposé par
      FSAVALCNDOPR) : la condition est ignorée en silence. C'est le cas
      aujourd'hui de la condition CNDID 19 (RQA, FSAPRODUITS.ITMCEP != 'N').
      On le traduit en '<>' (équivalent SQL Server).
      → Une fois ce script passé, ajouter '!=' à SUPPORTED_CONDITION_OPERATORS
        dans modules/fsa/controllers.js.

   3. vw_FsaServicesMustValidate considère « avec conditions » un
      gestionnaire dont toutes les conditions sont désactivées (ACTIF = 0) :
      la procédure ne les évalue pas, donc ce gestionnaire n'est plus requis
      sur aucun dossier. On ne tient compte que des conditions actives :
      un gestionnaire dont toutes les conditions sont désactivées redevient
      requis sur tous les dossiers, comme un gestionnaire sans condition.
═══════════════════════════════════════════════════════════════ */

/* ── 1 & 2 : procédure de recalcul ─────────────────────────── */
CREATE OR ALTER PROCEDURE [dbo].[usp_UpdateFsaConditionResults]
AS
BEGIN
    SET NOCOUNT ON;

    PRINT '=== Démarrage du recalcul des conditions ===';

    TRUNCATE TABLE dbo.FSAVALCNDRESULT;

    DECLARE
        @CNDID   INT,
        @NUMGES  VARCHAR(15),   -- était VARCHAR(10) : troncature (cf. 1)
        @TABNAM  SYSNAME,
        @COLNAM  SYSNAME,
        @OPRT    NVARCHAR(20),
        @VALTEST NVARCHAR(255),
        @sql     NVARCHAR(MAX);

    DECLARE cond_cursor CURSOR LOCAL FAST_FORWARD FOR
        SELECT
            CNDID,
            NUMGES,
            TABNAM,
            COLNAM,
            OPRT,
            VALTEST
        FROM dbo.FSAVALCNDSET
        WHERE ACTIF = 1;

    OPEN cond_cursor;

    FETCH NEXT FROM cond_cursor
    INTO @CNDID, @NUMGES, @TABNAM, @COLNAM, @OPRT, @VALTEST;

    WHILE @@FETCH_STATUS = 0
    BEGIN
        PRINT N'Traitement de la condition ' + CAST(@CNDID AS NVARCHAR(10)) + N'...';

        -- '!=' (FSAVALCNDOPR) → '<>' (cf. 2)
        IF @OPRT = N'!=' SET @OPRT = N'<>';

        IF @OPRT NOT IN (N'=', N'<>', N'>', N'>=', N'<', N'<=', N'LIKE', N'IN', N'NOT IN', N'IS NULL', N'IS NOT NULL')
        BEGIN
            PRINT N'❌ Opérateur non autorisé pour la condition ' + CAST(@CNDID AS NVARCHAR(10)) + N' : ' + @OPRT;
            GOTO NextCondition;
        END;

        SET @sql = N'
            INSERT INTO dbo.FSAVALCNDRESULT (NUMDOS, NUMGES, CNDID, IsSatisfied)
            SELECT
                t.NUMDOS,
                @p_NUMGES,
                @p_CNDID,
                1
            FROM ' + QUOTENAME(@TABNAM) + N' AS t
            WHERE 1 = 1
              AND ' + QUOTENAME(@COLNAM) + N' ' + @OPRT + N' ' +
              CASE
                  WHEN @OPRT IN (N'IN', N'NOT IN') THEN N'(' + @VALTEST + N')'
                  WHEN @OPRT LIKE N'IS%' THEN N''  -- IS NULL / IS NOT NULL
                  ELSE N'''' + REPLACE(@VALTEST, N'''', N'''''') + N''''
              END + N'
            GROUP BY
                t.NUMDOS;
        ';

        BEGIN TRY
            EXEC sp_executesql
                @sql,
                N'@p_NUMGES VARCHAR(15), @p_CNDID INT',
                @p_NUMGES = @NUMGES,
                @p_CNDID  = @CNDID;
        END TRY
        BEGIN CATCH
            PRINT N'❌ Erreur sur condition ' + CAST(@CNDID AS NVARCHAR(10)) + N' : ' + ERROR_MESSAGE();
        END CATCH;

        NextCondition:
        FETCH NEXT FROM cond_cursor
        INTO @CNDID, @NUMGES, @TABNAM, @COLNAM, @OPRT, @VALTEST;
    END;

    CLOSE cond_cursor;
    DEALLOCATE cond_cursor;

    PRINT N'✅ Recalcul terminé avec succès.';
END;
GO

/* ── 3 : seules les conditions actives comptent ─────────────── */
CREATE OR ALTER VIEW dbo.vw_FsaServicesMustValidate
AS
SELECT
    e.NUMDOS,
    g.NUMGES,
    g.SERVGES,
    CAST(
        CASE
            WHEN done.HasValidated IS NULL
             AND fcs.EAVDAT IS NOT NULL
             AND DATEADD(DAY, COALESCE(s.VALDELAY, 15), fcs.EAVDAT) < SYSUTCDATETIME()
            THEN 1
            ELSE 0
        END
    AS BIT) AS LATE
FROM dbo.FSAENT e
INNER JOIN dbo.vw_FsaCurrentStatusRaw fcs
    ON fcs.NUMDOS = e.NUMDOS
   AND fcs.CODETA NOT IN ('ARC', 'BRO')
CROSS JOIN dbo.FSAGES g
LEFT OUTER JOIN dbo.FSASETTINGS s
    ON s.SETID = 1
OUTER APPLY (
    SELECT TOP (1) 1 AS HasValidated
    FROM dbo.FSAVALID AS v
    INNER JOIN dbo.FSAGES AS vg ON vg.NUMGES = v.NUMGES
    WHERE v.NUMDOS = e.NUMDOS
      AND vg.SERVGES = g.SERVGES
      AND v.VALTYPCOD <> 'DEL'
) AS done
WHERE e.DELETED = 0
  AND g.VALGES = 1
  AND (
        NOT EXISTS (
            SELECT 1 FROM dbo.FSAVALCNDSET c
            WHERE c.NUMGES = g.NUMGES
              AND c.ACTIF = 1          -- ajouté (cf. 3)
        )
        OR EXISTS (
            SELECT 1 FROM dbo.FSAVALCNDRESULT r
            WHERE r.NUMDOS = e.NUMDOS
              AND r.NUMGES = g.NUMGES
              AND r.IsSatisfied = 1
        )
      );
GO
