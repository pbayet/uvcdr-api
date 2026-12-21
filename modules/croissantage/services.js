import sql from "mssql";
import { runQuery } from "../../core/utils/db.utils.js";

/* ═══════════════════════════════════════════════════════════════
   CROISSANTAGE — Services
   Table (cf. sql/CROISSANTAGE.tables.sql) : CRSEVENTS

   Dates renvoyées en texte (heure de Paris, sans fuseau) pour éviter
   toute conversion UTC par le pilote mssql : "AAAA-MM-JJTHH:MM:SS".
═══════════════════════════════════════════════════════════════ */

const SQL_NOW_PARIS =
  "CAST(SYSDATETIMEOFFSET() AT TIME ZONE 'Romance Standard Time' AS DATETIME2(0))";

/**
 * Enregistre un croissantage, sauf si la même IP (et le même compte Windows,
 * s'il est connu) a déjà été enregistrée il y a moins de `dedupMinutes`
 * minutes (rechargements, onglets multiples).
 * Renvoie { EVTID, EVTDAT, duplicate }.
 */
export async function createEvent(
  {
    POSTE,
    DNSNAM,
    IPADDR,
    USRAGT,
    USRWIN = null,
    USREMAIL = null,
    USRNAM = null,
  },
  { dedupMinutes = 2 } = {},
) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    inputs: {
      POSTE: { type: sql.NVarChar(64), value: POSTE },
      DNSNAM: { type: sql.NVarChar(255), value: DNSNAM },
      IPADDR: { type: sql.VarChar(45), value: IPADDR },
      USRAGT: { type: sql.NVarChar(512), value: USRAGT },
      USRWIN: { type: sql.NVarChar(128), value: USRWIN },
      USREMAIL: { type: sql.NVarChar(254), value: USREMAIL },
      USRNAM: { type: sql.NVarChar(128), value: USRNAM },
      DEDUP: { type: sql.Int, value: dedupMinutes },
    },
    query: `
DECLARE @NOW DATETIME2(0) = ${SQL_NOW_PARIS};

DECLARE @PREV INT = (
  SELECT TOP 1 EVTID FROM dbo.CRSEVENTS
  WHERE @IPADDR IS NOT NULL AND IPADDR = @IPADDR
    AND ISNULL(USRWIN, N'') = ISNULL(@USRWIN, N'')
    AND EVTDAT >= DATEADD(MINUTE, -@DEDUP, @NOW)
  ORDER BY EVTDAT DESC
);

IF @PREV IS NULL
BEGIN
  INSERT INTO dbo.CRSEVENTS (EVTDAT, POSTE, DNSNAM, IPADDR, USRAGT, USRWIN, USREMAIL, USRNAM)
  VALUES (@NOW, @POSTE, @DNSNAM, @IPADDR, @USRAGT, @USRWIN, @USREMAIL, @USRNAM);
  SET @PREV = SCOPE_IDENTITY();
  SELECT @PREV AS EVTID, CONVERT(VARCHAR(19), @NOW, 126) AS EVTDAT, CAST(0 AS BIT) AS DUPLICATE;
END
ELSE
  SELECT EVTID, CONVERT(VARCHAR(19), EVTDAT, 126) AS EVTDAT, CAST(1 AS BIT) AS DUPLICATE
  FROM dbo.CRSEVENTS WHERE EVTID = @PREV;
`,
  });

  const row = result.recordset[0];
  return { EVTID: row.EVTID, EVTDAT: row.EVTDAT, duplicate: !!row.DUPLICATE };
}

/** Journal (plus récent d'abord), filtrable par période et par poste. */
export async function getEvents({ FROM, TO, POSTE, USER, LIMIT = 1000 } = {}) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    inputs: {
      FROM: { type: sql.Date, value: FROM ?? null },
      TO: { type: sql.Date, value: TO ?? null },
      POSTE: { type: sql.NVarChar(64), value: POSTE ?? null },
      USER: { type: sql.NVarChar(254), value: USER ?? null },
      LIMIT: { type: sql.Int, value: LIMIT },
    },
    query: `
SELECT TOP (@LIMIT)
  EVTID,
  CONVERT(VARCHAR(19), EVTDAT, 126) AS EVTDAT,
  POSTE, DNSNAM, IPADDR, USRWIN, USREMAIL, USRNAM, USRAGT
FROM dbo.CRSEVENTS
WHERE (@FROM  IS NULL OR EVTDAT >= @FROM)
  AND (@TO    IS NULL OR EVTDAT <  DATEADD(DAY, 1, CAST(@TO AS DATETIME2(0))))
  AND (@POSTE IS NULL OR POSTE = @POSTE)
  AND (@USER  IS NULL OR USRWIN = @USER OR USREMAIL = @USER OR USRNAM = @USER)
ORDER BY EVTDAT DESC, EVTID DESC;
`,
  });
  return result.recordset;
}

/** Synthèse par poste : nombre de croissantages, premier / dernier passage. */
export async function getStatsByPoste({ FROM, TO } = {}) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    inputs: {
      FROM: { type: sql.Date, value: FROM ?? null },
      TO: { type: sql.Date, value: TO ?? null },
    },
    query: `
SELECT
  POSTE,
  COUNT(*) AS NB,
  CONVERT(VARCHAR(19), MIN(EVTDAT), 126) AS FIRSTDAT,
  CONVERT(VARCHAR(19), MAX(EVTDAT), 126) AS LASTDAT,
  MAX(IPADDR) AS IPADDR
FROM dbo.CRSEVENTS
WHERE (@FROM IS NULL OR EVTDAT >= @FROM)
  AND (@TO   IS NULL OR EVTDAT <  DATEADD(DAY, 1, CAST(@TO AS DATETIME2(0))))
GROUP BY POSTE
ORDER BY NB DESC, LASTDAT DESC;
`,
  });
  return result.recordset;
}

/** Synthèse par utilisateur (compte Windows) : nombre, premier / dernier passage. */
export async function getStatsByUser({ FROM, TO } = {}) {
  const result = await runQuery({
    moduleUrl: import.meta.url,
    inputs: {
      FROM: { type: sql.Date, value: FROM ?? null },
      TO: { type: sql.Date, value: TO ?? null },
    },
    query: `
SELECT
  USRWIN,
  MAX(USRNAM)   AS USRNAM,
  MAX(USREMAIL) AS USREMAIL,
  COUNT(*) AS NB,
  CONVERT(VARCHAR(19), MIN(EVTDAT), 126) AS FIRSTDAT,
  CONVERT(VARCHAR(19), MAX(EVTDAT), 126) AS LASTDAT,
  MAX(POSTE) AS POSTE
FROM dbo.CRSEVENTS
WHERE (@FROM IS NULL OR EVTDAT >= @FROM)
  AND (@TO   IS NULL OR EVTDAT <  DATEADD(DAY, 1, CAST(@TO AS DATETIME2(0))))
GROUP BY USRWIN
ORDER BY NB DESC, LASTDAT DESC;
`,
  });
  return result.recordset;
}
