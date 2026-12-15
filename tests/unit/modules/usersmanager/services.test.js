import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../../core/utils/db.utils.js", () => ({
  runQuery: vi.fn(),
}));

const { runQuery } = await import("../../../../core/utils/db.utils.js");
const services = await import("../../../../modules/usersmanager/services.js");

describe("modules/usersmanager/services :: lectures simples", () => {
  beforeEach(() => runQuery.mockReset());

  it("getUsers exécute sp_GetUsers_JSON et renvoie le recordset", async () => {
    runQuery.mockResolvedValue({ recordset: [{ USRID: 1 }] });
    await expect(services.getUsers()).resolves.toEqual([{ USRID: 1 }]);
    expect(runQuery.mock.calls[0][0].query).toContain("sp_GetUsers_JSON");
  });

  it("getUserByEmail transmet l'email en paramètre EML", async () => {
    runQuery.mockResolvedValue({ recordset: [{ USRID: 1 }] });
    await services.getUserByEmail("jean@test.com");
    expect(runQuery.mock.calls[0][0].inputs.EML.value).toBe("jean@test.com");
  });

  it("getApplications sans APPID sélectionne toutes les applications", async () => {
    runQuery.mockResolvedValue({ recordset: [{ APPID: 1 }, { APPID: 2 }] });
    const apps = await services.getApplications();
    expect(apps).toHaveLength(2);
    expect(runQuery.mock.calls[0][0].inputs.APPID.value).toBeUndefined();
  });

  it("getApplications avec APPID filtre sur une seule application", async () => {
    runQuery.mockResolvedValue({ recordset: [{ APPID: 5 }] });
    await services.getApplications(5);
    expect(runQuery.mock.calls[0][0].query).toContain("WHERE APPID = @APPID");
    expect(runQuery.mock.calls[0][0].inputs.APPID.value).toBe(5);
  });

  it("getPermission filtre par PRMLVL", async () => {
    runQuery.mockResolvedValue({ recordset: [{ PRMID: 3, PRMLVL: 4 }] });
    const result = await services.getPermission(4);
    expect(result).toEqual([{ PRMID: 3, PRMLVL: 4 }]);
    expect(runQuery.mock.calls[0][0].inputs.PRMLVL.value).toBe(4);
  });
});

describe("modules/usersmanager/services :: getHomeApplications (logique pure, sans DB)", () => {
  it("lève USER_NOT_FOUND si aucun utilisateur fourni", async () => {
    await expect(services.getHomeApplications(null)).rejects.toThrow("USER_NOT_FOUND");
  });

  it("ne garde que la permission la plus élevée (PRMLVL le plus bas) par application", async () => {
    const user = {
      PERMISSIONS: [
        { APPCOD: "TICKETING", PRMLVL: 4 },
        { APPCOD: "TICKETING", PRMLVL: 1 },
        { APPCOD: "AUTRE", PRMLVL: 2 },
      ],
    };

    const result = await services.getHomeApplications(user);
    const ticketingEntry = result.find((r) => r.APPCOD === "TICKETING");
    expect(ticketingEntry.PRMLVL).toBe(1);
    expect(result).toHaveLength(2);
  });

  it("ignore les permissions avec un niveau <= 0 ou non numérique", async () => {
    const user = {
      PERMISSIONS: [
        { APPCOD: "A", PRMLVL: 0 },
        { APPCOD: "B", PRMLVL: -1 },
        { APPCOD: "C", PRMLVL: "invalide" },
        { APPCOD: "D", PRMLVL: 2 },
      ],
    };

    const result = await services.getHomeApplications(user);
    expect(result.map((r) => r.APPCOD)).toEqual(["D"]);
  });

  it("exclut les services (ex. Unisson) de l'accueil", async () => {
    const user = {
      PERMISSIONS: [
        { APPCOD: "FSA", PRMLVL: 4 },
        { APPCOD: "UNS", PRMLVL: 1 },
      ],
    };

    const result = await services.getHomeApplications(user, ["UNS"]);
    expect(result.map((r) => r.APPCOD)).toEqual(["FSA"]);
  });

  it("trie le résultat par APPCOD", async () => {
    const user = { PERMISSIONS: [{ APPCOD: "Z", PRMLVL: 1 }, { APPCOD: "A", PRMLVL: 1 }] };
    const result = await services.getHomeApplications(user);
    expect(result.map((r) => r.APPCOD)).toEqual(["A", "Z"]);
  });
});

describe("modules/usersmanager/services :: écritures", () => {
  beforeEach(() => runQuery.mockReset());

  it("upsertApplication ne touche pas à la maintenance sans valeur (MNTCE NULL)", async () => {
    runQuery.mockResolvedValue({ recordset: [{ APPID: 9 }] });
    await expect(
      services.upsertApplication(1, 9, "FAQ", "FAQ", null, null, null, null, null, true, null, undefined),
    ).resolves.toBe(9);

    const { query, inputs } = runQuery.mock.calls[0][0];
    expect(inputs.MNTCE.value).toBeNull();
    expect(query).toContain("A.MNTCE  = ISNULL(@MNTCE, A.MNTCE)");
    expect(query).toContain("ISNULL(@MNTCE, 0)");
  });

  it("postLoginStats transmet SUCCESS/EMAIL/APPCOD et retourne true", async () => {
    runQuery.mockResolvedValue({ recordset: [] });
    await expect(services.postLoginStats(true, "a@b.com", "TICKETING")).resolves.toBe(true);

    const { inputs } = runQuery.mock.calls[0][0];
    expect(inputs.SUCCESS.value).toBe(true);
    expect(inputs.EMAIL.value).toBe("a@b.com");
    expect(inputs.APPCOD.value).toBe("TICKETING");
  });

  it("upsertUser retourne l'USRID renvoyé par la requête", async () => {
    runQuery.mockResolvedValue({ recordset: [{ USRID: 42 }] });

    const result = await services.upsertUser(null, "Dupont", "Jean", "jean@test.com", null, true, false, 1, 99);

    expect(result).toBe(42);
    const { inputs } = runQuery.mock.calls[0][0];
    expect(inputs.LSTNAM.value).toBe("Dupont");
    expect(inputs.postUSRID.value).toBe(99);
  });

  it("postActivityStats insère une requête SQL valide (pas de token parasite) avec tous les champs", async () => {
    runQuery.mockResolvedValue({ recordset: [] });

    await expect(
      services.postActivityStats(
        "POST",
        "/api/ticketing",
        "Création d'un ticket",
        "TICKETING",
        "jean@test.com",
        "127.0.0.1",
        42,
        '{"TITLE":"Test"}',
        true,
      ),
    ).resolves.toBe(true);

    const { query, inputs } = runQuery.mock.calls[0][0];

    // Regression test du bug "@USEREMAIL,w" (coquille cassant le INSERT) :
    // chaque paramètre nommé doit être suivi d'une virgule ou d'une
    // parenthèse fermante, jamais d'un caractère parasite.
    expect(query).not.toMatch(/@USEREMAIL\s*,\s*\w/);
    expect(query).toContain("INSERT INTO USERSACTIVITY");

    expect(inputs.METHOD.value).toBe("POST");
    expect(inputs.ROUTE.value).toBe("/api/ticketing");
    expect(inputs.COMMENT.value).toBe("Création d'un ticket");
    expect(inputs.APPCOD.value).toBe("TICKETING");
    expect(inputs.USEREMAIL.value).toBe("jean@test.com");
    expect(inputs.IPADRESS.value).toBe("127.0.0.1");
    expect(inputs.DURATIONMS.value).toBe(42);
    expect(inputs.PARAMS.value).toBe('{"TITLE":"Test"}');
    expect(inputs.SUCCESS.value).toBe(true);
    expect(inputs.DEVEMAIL.value).toBeNull();
    expect(query).toContain("@DEVEMAIL");
  });

  it("postActivityStats tronque les champs plus longs que leur colonne SQL", async () => {
    runQuery.mockResolvedValue({ recordset: [] });

    await services.postActivityStats(
      "POST",
      "/api/ticketing",
      "x".repeat(400), // COMMENT: NVarChar(300)
      "TICKETING",
      "jean@test.com",
      "127.0.0.1",
      1,
      null,
      true,
    );

    const { inputs } = runQuery.mock.calls[0][0];
    expect(inputs.COMMENT.value).toHaveLength(300);
  });

  it("setLastVersionDetailsOpened et patchServicePosition transmettent leurs paramètres", async () => {
    runQuery.mockResolvedValue({ recordset: [] });

    await services.setLastVersionDetailsOpened(1, 10);
    expect(runQuery.mock.calls[0][0].inputs).toHaveProperty("USRID");
    expect(runQuery.mock.calls[0][0].inputs).toHaveProperty("VID");

    runQuery.mockReset().mockResolvedValue({ recordset: [] });
    await services.patchServicePosition("SUP", 1, 99);
    expect(runQuery).toHaveBeenCalledOnce();
  });
});

describe("modules/usersmanager/services :: journal d'activité (DEVEMAIL)", () => {
  beforeEach(() => runQuery.mockReset().mockResolvedValue({ recordset: [] }));

  it("getGeneralActivity sans filtre : deux branches TOP (@LIMIT), sans PARAMS, avec DEVEMAIL/HAS_PARAMS", async () => {
    await services.getGeneralActivity();
    const { query, inputs } = runQuery.mock.calls[0][0];
    expect(query).toContain("[USERSACTIVITY]");
    expect(query).toContain("[LOGINHISTORY]");
    expect(query).toContain("UNION ALL");
    expect(query).toContain("DEVEMAIL");
    expect(query).toContain("HAS_PARAMS");
    expect(query).not.toMatch(/\bPARAMS,/);
    expect(query).not.toContain("WHERE");
    expect(inputs.LIMIT.value).toBe(5000);
  });

  it("getGeneralActivity applique période, email et devOnly sur les deux branches", async () => {
    const from = new Date("2026-01-01T00:00:00Z");
    await services.getGeneralActivity({ from, email: "a@b.com", devOnly: true, limit: 10 });
    const { query, inputs } = runQuery.mock.calls[0][0];
    expect(query).toContain("CREDAT >= @FROM");
    expect(query).toContain("LOGIN_DATE >= @FROM");
    expect(query).toContain("USEREMAIL = @EMAIL");
    expect(query.match(/DEVEMAIL IS NOT NULL/g)).toHaveLength(2);
    expect(inputs.FROM.value).toBe(from);
    expect(inputs.LIMIT.value).toBe(10);
  });

  it("getGeneralActivity source=ACTIVITY ne lit pas LOGINHISTORY, devEmail prime sur devOnly", async () => {
    await services.getGeneralActivity({ source: "ACTIVITY", devEmail: "dev@b.com", devOnly: true });
    const { query, inputs } = runQuery.mock.calls[0][0];
    expect(query).not.toContain("LOGINHISTORY");
    expect(query).toContain("DEVEMAIL = @DEVEMAIL");
    expect(query).not.toContain("DEVEMAIL IS NOT NULL");
    expect(inputs.DEVEMAIL.value).toBe("dev@b.com");
  });

  it("getActivityParams lit PARAMS par ID et renvoie null si absent", async () => {
    await expect(services.getActivityParams(42)).resolves.toBeNull();
    expect(runQuery.mock.calls[0][0].inputs.LOG_ID.value).toBe(42);
  });

  it("postLoginStats n'insère DEVEMAIL que s'il est fourni", async () => {
    await services.postLoginStats(true, "a@b.com", "FSA");
    expect(runQuery.mock.calls[0][0].query).not.toContain("DEVEMAIL");

    await services.postLoginStats(true, "a@b.com", "FSA", "dev@b.com");
    expect(runQuery.mock.calls[1][0].query).toContain("DEVEMAIL");
    expect(runQuery.mock.calls[1][0].inputs.DEVEMAIL.value).toBe("dev@b.com");
  });
});

describe("modules/usersmanager/services :: toParisWallClock", () => {
  it("convertit un instant UTC en heure murale de Paris (hiver +1h, été +2h)", () => {
    expect(services.toParisWallClock(new Date("2026-11-12T15:00:00Z")).toISOString()).toBe("2026-11-12T16:00:00.000Z");
    expect(services.toParisWallClock(new Date("2026-07-01T15:00:00Z")).toISOString()).toBe("2026-07-01T17:00:00.000Z");
  });
});

describe("modules/usersmanager/services :: upsertService", () => {
  beforeEach(() => runQuery.mockReset());

  it("génère SRVID (MAX + 1 sous verrou) quand la colonne n'est pas IDENTITY", async () => {
    runQuery.mockResolvedValue({ recordset: [{ SRVID: 12 }] });

    await expect(services.upsertService(1, -1, "INFO", "Informatique", null)).resolves.toBe(12);

    const { query, inputs } = runQuery.mock.calls[0][0];
    expect(query).toContain("COLUMNPROPERTY(OBJECT_ID('dbo.SERVICES'), 'SRVID', 'IsIdentity')");
    expect(query).toContain("MAX(TRY_CAST(S.SRVID AS INT))");
    expect(query).toContain("WITH (UPDLOCK, HOLDLOCK)");
    expect(query).toMatch(/INSERT INTO SERVICES \(\[SRVID\]/);
    expect(inputs.SRVID.value).toBe(-1);
  });
});
