import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildRawUserRow } from "../../../helpers/fixtures.js";

vi.mock("../../../../modules/usersmanager/services.js");
vi.mock("../../../../config/websocket/wsManager.js", () => ({
  broadcastToAll: vi.fn(),
  broadcastToUsers: vi.fn(),
}));
vi.mock("../../../../modules/files/services.js", () => ({
  deleteFileByEntity: vi.fn().mockResolvedValue(true),
  deleteFileByCode: vi.fn().mockResolvedValue(true),
}));

const services = await import("../../../../modules/usersmanager/services.js");
const filesServices = await import("../../../../modules/files/services.js");
const { broadcastToAll } = await import("../../../../config/websocket/wsManager.js");
const controllers = await import("../../../../modules/usersmanager/controllers.js");
const { clearCache } = await import("../../../../core/utils/request.utils.js");
const { verifyPasswordLinkToken, matchesCurrentPassword } = await import(
  "../../../../core/utils/passwordLink.utils.js"
);

function buildReq({ payload = { data: { id: 1 }, application: "TICKETING" }, body = {}, query = {} } = {}) {
  return { method: "POST", payload, body, query, params: {}, headers: {} };
}

describe("modules/usersmanager/controllers :: getMe", () => {
  it("retourne directement les données du payload JWT (sans appel base)", () => {
    const req = { payload: { data: { id: 1, EMAIL: "a@b.com" } } };
    expect(controllers.getMe(req)).toEqual({ id: 1, EMAIL: "a@b.com" });
  });

  it("retourne null si aucun payload", () => {
    expect(controllers.getMe({})).toBeNull();
  });
});

describe("modules/usersmanager/controllers :: getUsers (cache)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCache();
  });

  it("met en cache le résultat tant que force n'est pas demandé", async () => {
    services.getUsers.mockResolvedValue([buildRawUserRow()]);

    await controllers.getUsers(buildReq());
    await controllers.getUsers(buildReq());

    expect(services.getUsers).toHaveBeenCalledOnce();
  });

  it("bypasse le cache si force=true", async () => {
    services.getUsers.mockResolvedValue([buildRawUserRow()]);

    await controllers.getUsers(buildReq({ body: { force: "true" } }));
    await controllers.getUsers(buildReq({ body: { force: "true" } }));

    expect(services.getUsers).toHaveBeenCalledTimes(2);
  });
});

describe("modules/usersmanager/controllers :: getUser", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejette si aucun de email/id/poscod n'est fourni (validation zod)", async () => {
    await expect(controllers.getUser(buildReq({ body: {} }))).rejects.toThrow();
  });

  it("recherche par email et lève USER_NOT_FOUND si absent", async () => {
    services.getUserByEmail.mockResolvedValue([]);
    await expect(controllers.getUser(buildReq({ body: { email: "x@x.com" } }))).rejects.toThrow(
      "USER_NOT_FOUND",
    );
  });

  it("retourne l'utilisateur formaté trouvé par email", async () => {
    services.getUserByEmail.mockResolvedValue([buildRawUserRow({ EMAIL: "trouve@test.com" })]);
    const result = await controllers.getUser(buildReq({ body: { email: "trouve@test.com" } }));
    expect(result.EMAIL).toBe("trouve@test.com");
  });
});

describe("modules/usersmanager/controllers :: upsertUser", () => {
  beforeEach(() => vi.clearAllMocks());

  it("valide le payload, met à jour groupes/permissions/subordonnés puis renvoie l'utilisateur", async () => {
    services.upsertUser.mockResolvedValue(7);
    services.delsertUserGroups.mockResolvedValue(undefined);
    services.delsertUserPermissions.mockResolvedValue(undefined);
    services.delsertUserSubordinates.mockResolvedValue(undefined);
    services.getUserById.mockResolvedValue([buildRawUserRow({ USRID: 7 })]);

    const req = buildReq({
      body: {
        LSTNAM: "Dupont",
        FSTNAM: "Jean",
        EMAIL: "jean.dupont@test.com",
        GRPIDS: [1, 2],
        PERMISSIONS: [{ APPCOD: "TICKETING", PRMID: 3 }],
      },
    });

    const result = await controllers.upsertUser(req);

    expect(services.upsertUser).toHaveBeenCalled();
    // USRID absent du payload (création) : les relations utilisent l'id renvoyé par upsertUser
    expect(services.delsertUserGroups).toHaveBeenCalledWith(7, JSON.stringify([1, 2]));
    expect(services.delsertUserPermissions).toHaveBeenCalled();
    expect(result.EMAIL).toBeDefined();
  });

  it("enregistre les copies mails (MAILCOPIES) sur l'utilisateur", async () => {
    services.upsertUser.mockResolvedValue(7);
    services.delsertUserMailCopies.mockResolvedValue(7);
    services.getUserById.mockResolvedValue([buildRawUserRow({ USRID: 7 })]);

    await controllers.upsertUser(
      buildReq({
        body: { USRID: 7, LSTNAM: "D", FSTNAM: "J", EMAIL: "j@test.com", MAILCOPIES: "[3,4]" },
      }),
    );

    expect(services.delsertUserMailCopies).toHaveBeenCalledWith(7, JSON.stringify([3, 4]));
  });

  it("vide les copies mails si MAILCOPIES est un tableau vide, sans y toucher s'il est absent", async () => {
    services.upsertUser.mockResolvedValue(7);
    services.getUserById.mockResolvedValue([buildRawUserRow({ USRID: 7 })]);

    await controllers.upsertUser(
      buildReq({ body: { USRID: 7, LSTNAM: "D", FSTNAM: "J", EMAIL: "j@test.com", MAILCOPIES: [] } }),
    );
    expect(services.delsertUserMailCopies).toHaveBeenCalledWith(7, "");

    services.delsertUserMailCopies.mockClear();
    await controllers.upsertUser(
      buildReq({ body: { USRID: 7, LSTNAM: "D", FSTNAM: "J", EMAIL: "j@test.com" } }),
    );
    expect(services.delsertUserMailCopies).not.toHaveBeenCalled();
  });

  it("supprime le fichier associé si ENTITYNAME est fourni", async () => {
    services.upsertUser.mockResolvedValue(7);
    services.getUserById.mockResolvedValue([buildRawUserRow({ USRID: 7 })]);

    const req = buildReq({
      body: { LSTNAM: "D", FSTNAM: "J", EMAIL: "j@test.com", ENTITYNAME: "users" },
    });

    await controllers.upsertUser(req);

    expect(filesServices.deleteFileByEntity).toHaveBeenCalledWith("users", "undefined");
  });

  it("rejette un email invalide avant tout appel service", async () => {
    const req = buildReq({ body: { LSTNAM: "D", FSTNAM: "J", EMAIL: "invalide" } });
    await expect(controllers.upsertUser(req)).rejects.toThrow();
    expect(services.upsertUser).not.toHaveBeenCalled();
  });
});

describe("modules/usersmanager/controllers :: upsertUser (mot de passe externe)", () => {
  const base = { LSTNAM: "Martin", FSTNAM: "Léa", EMAIL: "lea.martin@ext.com" };

  beforeEach(() => {
    vi.clearAllMocks();
    services.upsertUser.mockResolvedValue(7);
    services.getUserById.mockResolvedValue([buildRawUserRow({ USRID: 7 })]);
    services.setUserPasswordHash.mockResolvedValue(undefined);
    services.sendExternalAccessMail.mockResolvedValue({ messageId: "x" });
    process.env.BASE_RECIPIENT_EMAIL = "dev@test.com";
  });

  it("création d'un externe : envoie un mot de passe TEMPORAIRE puis enregistre son hash", async () => {
    process.env.DOMAIN = "https://apps.test";
    const before = Date.now();
    const result = await controllers.upsertUser(buildReq({ body: { ...base, ISEXT: true } }));

    expect(services.getUserCredentialState).not.toHaveBeenCalled();
    expect(services.setUserPasswordHash).toHaveBeenCalledOnce();
    const [usrid, hash, postUSRID, options] = services.setUserPasswordHash.mock.calls[0];
    expect(usrid).toBe(7);
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(postUSRID).toBe(1);
    // Expire par défaut 7 jours plus tard.
    const days = (options.expiresAt.getTime() - before) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);

    const mail = services.sendExternalAccessMail.mock.calls[0][0];
    expect(mail.data.LOGIN).toBe(base.EMAIL);
    expect(mail.data.TEMP_PASSWORD).toHaveLength(12);
    // Lien /login/password/<jeton> lié à ce mot de passe (cf. passwordLink.utils).
    const prefix = "https://apps.test/login/password/";
    expect(mail.data.ACTION_URL.startsWith(prefix)).toBe(true);
    const link = verifyPasswordLinkToken(decodeURIComponent(mail.data.ACTION_URL.slice(prefix.length)));
    expect(link.USRID).toBe(7);
    expect(link.mode).toBe("mail"); // la page demandera le mot de passe temporaire
    expect(matchesCurrentPassword(link, hash)).toBe(true);
    expect(mail.data.NOTICES_HTML).toContain("temporaire");
    expect(JSON.stringify(result)).not.toContain(mail.data.TEMP_PASSWORD);
    expect(result.PASSWORD).toMatchObject({ status: "GENERATED", email: base.EMAIL });
    expect(result.PASSWORD.expiresAt).toBe(options.expiresAt.toISOString());
  });

  it("passage interne → externe : génère le mot de passe", async () => {
    services.getUserCredentialState.mockResolvedValue({ ISEXT: false, HASPSW: false });
    const result = await controllers.upsertUser(
      buildReq({ body: { ...base, USRID: 7, ISEXT: true } }),
    );
    expect(services.sendExternalAccessMail).toHaveBeenCalledOnce();
    expect(result.PASSWORD.status).toBe("GENERATED");
  });

  it("externe disposant déjà d'un mot de passe : rien n'est régénéré", async () => {
    services.getUserCredentialState.mockResolvedValue({ ISEXT: true, HASPSW: true });
    const result = await controllers.upsertUser(
      buildReq({ body: { ...base, USRID: 7, ISEXT: true } }),
    );
    expect(services.setUserPasswordHash).not.toHaveBeenCalled();
    expect(services.sendExternalAccessMail).not.toHaveBeenCalled();
    expect(result.PASSWORD.status).toBe("UNCHANGED");
  });

  it("passage externe → interne : supprime le hash", async () => {
    services.getUserCredentialState.mockResolvedValue({ ISEXT: true, HASPSW: true });
    const result = await controllers.upsertUser(
      buildReq({ body: { ...base, USRID: 7, ISEXT: false } }),
    );
    expect(services.setUserPasswordHash).toHaveBeenCalledWith(7, null, 1);
    expect(services.sendExternalAccessMail).not.toHaveBeenCalled();
    expect(result.PASSWORD.status).toBe("REMOVED");
  });

  it("échec du mail : rien n'est enregistré, le prochain enregistrement retentera", async () => {
    services.sendExternalAccessMail.mockRejectedValue(new Error("SMTP down"));
    const result = await controllers.upsertUser(buildReq({ body: { ...base, ISEXT: true } }));

    expect(services.setUserPasswordHash).not.toHaveBeenCalled();
    expect(result.PASSWORD.status).toBe("MAIL_FAILED");
  });
});

describe("modules/usersmanager/controllers :: resetExternalUserPassword", () => {
  const manager = { data: { id: 1 }, permissionLevel: 1 };
  const external = { USRID: 7, EMAIL: "lea.martin@ext.com", FSTNAM: "Léa", LSTNAM: "Martin" };

  beforeEach(() => {
    vi.clearAllMocks();
    services.getActiveExternalUser.mockResolvedValue(external);
    services.setUserPasswordHash.mockResolvedValue(undefined);
    services.sendExternalAccessMail.mockResolvedValue({ messageId: "x" });
    process.env.BASE_RECIPIENT_EMAIL = "dev@test.com";
  });

  it("refuse un non-gestionnaire", async () => {
    const req = buildReq({ payload: { data: { id: 2 }, permissionLevel: 4, permission: "USER" }, body: { USRID: 7 } });
    await expect(controllers.resetExternalUserPassword(req)).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
    expect(services.sendExternalAccessMail).not.toHaveBeenCalled();
  });

  it("DATA_NOT_FOUND si l'utilisateur n'est pas un externe actif", async () => {
    services.getActiveExternalUser.mockResolvedValue(null);
    await expect(
      controllers.resetExternalUserPassword(buildReq({ payload: manager, body: { USRID: 7 } })),
    ).rejects.toThrow("DATA_NOT_FOUND");
  });

  it("envoie un nouveau mot de passe temporaire (mail de réinitialisation)", async () => {
    const result = await controllers.resetExternalUserPassword(
      buildReq({ payload: manager, body: { USRID: 7 } }),
    );

    const mail = services.sendExternalAccessMail.mock.calls[0][0];
    expect(mail.to).toBe("dev@test.com"); // hors production
    expect(mail.subject).toContain("Réinitialisation");
    const [usrid, hash, postUSRID, options] = services.setUserPasswordHash.mock.calls[0];
    expect([usrid, postUSRID]).toEqual([7, 1]);
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(options.expiresAt).toBeInstanceOf(Date);
    expect(result).toMatchObject({ USRID: 7, PASSWORD: { status: "GENERATED" } });
  });

  it("échec du mail : l'ancien mot de passe est conservé", async () => {
    services.sendExternalAccessMail.mockRejectedValue(new Error("SMTP down"));
    const result = await controllers.resetExternalUserPassword(
      buildReq({ payload: manager, body: { USRID: 7 } }),
    );
    expect(services.setUserPasswordHash).not.toHaveBeenCalled();
    expect(result.PASSWORD.status).toBe("MAIL_FAILED");
  });
});

describe("modules/usersmanager/controllers :: getLastVersionDetails", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lève MISSING_PARAMETERS si USRID ou application absents du payload", async () => {
    await expect(controllers.getLastVersionDetails({ payload: { data: {} } })).rejects.toThrow(
      "MISSING_PARAMETERS",
    );
  });

  it("lève DATA_NOT_FOUND si aucune version n'est trouvée", async () => {
    services.getLastVersionDetails.mockResolvedValue([]);
    await expect(controllers.getLastVersionDetails(buildReq())).rejects.toThrow("DATA_NOT_FOUND");
  });
});

describe("modules/usersmanager/controllers :: getAppVersions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("exige APPCOD", async () => {
    await expect(controllers.getAppVersions(buildReq({ query: {} }))).rejects.toThrow();
  });

  it("regroupe les lignes par version (VID), dans l'ordre renvoyé", async () => {
    const base = { APPCOD: "USRMAN", CREUSR_ID: 1, CREUSR_LNAME: "B", CREUSR_FNAME: "P" };
    services.getAppVersions.mockResolvedValue([
      { ...base, VID: 2, VNUM: "1.3.1", CID: 10, CTYPE: "ADDED", CTITLE: "a" },
      { ...base, VID: 2, VNUM: "1.3.1", CID: 11, CTYPE: "FIX", CTITLE: "b" },
      { ...base, VID: 1, VNUM: "1.3.0", CID: null },
    ]);
    services.getAppVersionDocuments.mockResolvedValue({ rows: [], appDocLinks: new Map() });

    const result = await controllers.getAppVersions(buildReq({ query: { APPCOD: "USRMAN" } }));

    expect(services.getAppVersions).toHaveBeenCalledWith("USRMAN");
    expect(result.map((v) => v.VID)).toEqual([2, 1]);
    expect(result[0].CHANGES).toHaveLength(2);
    expect(result[1].CHANGES).toHaveLength(0);
    expect(result[0].EFFECTIVE_DOCUMENTS).toEqual([]);
  });

  it("ajoute les modes opératoires (repli sur la version antérieure)", async () => {
    const base = { APPCOD: "USRMAN", CREUSR_ID: 1, CID: null };
    services.getAppVersions.mockResolvedValue([
      { ...base, VID: 2, VNUM: "1.3.1" },
      { ...base, VID: 1, VNUM: "1.3.0" },
    ]);
    services.getAppVersionDocuments.mockResolvedValue({
      rows: [
        { VID: 1, APPCOD: "USRMAN", VNUM: "1.3.0", DID: 9, DOCNAM: "Guide", DOCLNK: "g.pdf", ORDNUM: 0, PRMID: null },
      ],
      appDocLinks: new Map(),
    });

    const result = await controllers.getAppVersions(buildReq({ query: { APPCOD: "USRMAN" } }));

    expect(services.getAppVersionDocuments).toHaveBeenCalledWith(["USRMAN"]);
    expect(result[0].DOCUMENTS).toEqual([]);
    expect(result[0].EFFECTIVE_DOCS_VNUM).toBe("1.3.0");
    expect(result[0].EFFECTIVE_DOCUMENTS[0].DOCNAM).toBe("Guide");
  });
});

describe("modules/usersmanager/controllers :: setLastVersion / deleteAppVersion", () => {
  beforeEach(() => vi.clearAllMocks());

  it("transmet le VID (modification d'une version existante)", async () => {
    services.insertAppVersion.mockResolvedValue({ VID: 5, VNUM: "1.0.1", CHANGES: [] });

    await controllers.setLastVersion(
      buildReq({ body: { VID: "5", APPCOD: "USRMAN", VNUM: "1.0.1", CHANGES: "[]" } }),
    );

    expect(services.insertAppVersion).toHaveBeenCalledWith(1, "USRMAN", "1.0.1", null, null, [], 5, null);
  });

  it("VID absent : création / mise à jour par APPCOD + VNUM (comportement historique)", async () => {
    services.insertAppVersion.mockResolvedValue({ VID: 6, VNUM: "2.0.0", CHANGES: [] });

    await controllers.setLastVersion(buildReq({ body: { APPCOD: "USRMAN", VNUM: "2.0.0" } }));

    expect(services.insertAppVersion).toHaveBeenCalledWith(1, "USRMAN", "2.0.0", null, null, [], null, null);
  });

  it("transmet les modes opératoires (tableau vide = suppression)", async () => {
    services.insertAppVersion.mockResolvedValue({ VID: 6, VNUM: "2.0.0", CHANGES: [] });

    await controllers.setLastVersion(
      buildReq({
        body: {
          APPCOD: "USRMAN",
          VNUM: "2.0.0",
          DOCUMENTS: JSON.stringify([{ DOCNAM: " Guide ", DOCLNK: "g.pdf", PRMIDS: ["2"] }]),
        },
      }),
    );
    expect(services.insertAppVersion.mock.calls[0][7]).toEqual([
      { DOCNAM: "Guide", DOCLNK: "g.pdf", PRMIDS: [2] },
    ]);

    await controllers.setLastVersion(
      buildReq({ body: { APPCOD: "USRMAN", VNUM: "2.0.0", DOCUMENTS: "[]" } }),
    );
    expect(services.insertAppVersion.mock.calls[1][7]).toEqual([]);
  });

  it("supprime la version demandée", async () => {
    services.deleteAppVersion.mockResolvedValue(true);

    await expect(controllers.deleteAppVersion(buildReq({ body: { VID: 7 } }))).resolves.toBe(true);
    expect(services.deleteAppVersion).toHaveBeenCalledWith(7);
  });

  it("deleteAppVersion exige VID", async () => {
    await expect(controllers.deleteAppVersion(buildReq({ body: {} }))).rejects.toThrow();
  });
});

describe("modules/usersmanager/controllers :: journal d'activité global", () => {
  const devPayload = { data: { id: 1 }, permissionLevel: 1 };

  it("refuse un non-développeur (ACCESS_DENIED_WO_LOGOUT)", async () => {
    const req = { ...buildReq({ payload: { data: { id: 1 }, permissionLevel: 3 } }), method: "GET" };
    await expect(controllers.getGeneralActivity(req)).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
    await expect(controllers.getActivityParams({ ...req, query: { LOG_ID: "1" } })).rejects.toThrow(
      "ACCESS_DENIED_WO_LOGOUT",
    );
  });

  it("transmet les filtres validés au service et convertit EVENT_DATE", async () => {
    services.getGeneralActivity.mockResolvedValue([
      { LOG_ID: "1", EVENT_DATE: new Date("2026-06-01T10:00:00Z"), DEVEMAIL: "dev@b.com" },
    ]);
    const req = {
      ...buildReq({ payload: devPayload, query: { FROM: "2026-01-01", DEVONLY: "1", SOURCE: "ACTIVITY", LIMIT: "100" } }),
      method: "GET",
    };
    const res = await controllers.getGeneralActivity(req);
    const args = services.getGeneralActivity.mock.calls[0][0];
    expect(args.from).toBeInstanceOf(Date);
    expect(args).toMatchObject({ devOnly: true, source: "ACTIVITY", limit: 100 });
    expect(res[0].EVENT_DATE).toBe("2026-06-01T12:00:00+02:00");
    expect(res[0].DEVEMAIL).toBe("dev@b.com");
  });

  it("rejette une LIMIT hors bornes", async () => {
    const req = { ...buildReq({ payload: devPayload, query: { LIMIT: "999999" } }), method: "GET" };
    await expect(controllers.getGeneralActivity(req)).rejects.toThrow();
  });
});

describe("modules/usersmanager/controllers :: statistiques d'activité", () => {
  it("refuse un profil non gestionnaire", async () => {
    const req = { ...buildReq({ payload: { data: { id: 1 }, permission: "USER", permissionLevel: 4 } }), method: "GET" };
    await expect(controllers.getActivityStats(req)).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
  });

  it("accepte un gestionnaire, applique 30 jours par défaut et renvoie des dates locales sans fuseau", async () => {
    services.getActivityStats.mockResolvedValue({
      totals: { ACTIONS: 1 },
      daily: [{ DAY: new Date("2026-11-12T00:00:00Z"), ACTIONS: 1 }],
      byHour: [],
      byApp: [],
      topUsers: [{ EMAIL: "a@b.com", LAST_EVENT: new Date("2026-11-12T17:11:07Z") }],
      topActions: [],
      failedLogins: [],
      byDev: [],
      lastLogins: [{ EMAIL: "a@b.com", LAST_LOGIN: null }],
    });
    const req = { ...buildReq({ payload: { data: { id: 1 }, permission: "ADMIN", permissionLevel: 3 } }), method: "GET" };
    const res = await controllers.getActivityStats(req);
    const { from, to } = services.getActivityStats.mock.calls[0][0];
    expect(Math.round((to - from) / 86_400_000)).toBe(30);
    expect(res.daily[0].DAY).toBe("2026-11-12");
    expect(res.topUsers[0].LAST_EVENT).toBe("2026-11-12T17:11:07");
    expect(res.lastLogins[0].LAST_LOGIN).toBeNull();
  });
});

describe("modules/usersmanager/controllers :: temps réel (broadcastUsersManager)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    broadcastToAll.mockImplementation(() => {});
  });

  const userBody = { LSTNAM: "D", FSTNAM: "J", EMAIL: "j@test.com" };

  it("upsertUser : created sans USRID, updated sinon, payload réduit à l'identifiant", async () => {
    services.upsertUser.mockResolvedValue(7);
    services.getUserById.mockResolvedValue([buildRawUserRow({ USRID: 7 })]);

    await controllers.upsertUser(buildReq({ body: userBody }));
    expect(broadcastToAll).toHaveBeenLastCalledWith({
      type: "usersmanager.user.created",
      payload: { USRID: 7 },
    });

    await controllers.upsertUser(buildReq({ body: { ...userBody, USRID: 7 } }));
    expect(broadcastToAll).toHaveBeenLastCalledWith({
      type: "usersmanager.user.updated",
      payload: { USRID: 7 },
    });
  });

  it("n'émet rien si l'écriture échoue", async () => {
    services.upsertUser.mockRejectedValue(new Error("SQL"));
    await expect(controllers.upsertUser(buildReq({ body: userBody }))).rejects.toThrow("SQL");
    expect(broadcastToAll).not.toHaveBeenCalled();
  });

  it("une erreur de diffusion ne fait pas échouer l'enregistrement", async () => {
    broadcastToAll.mockImplementation(() => {
      throw new Error("ws down");
    });
    services.upsertUser.mockResolvedValue(7);
    services.getUserById.mockResolvedValue([buildRawUserRow({ USRID: 7 })]);

    const result = await controllers.upsertUser(buildReq({ body: { ...userBody, USRID: 7 } }));
    expect(result).toBeDefined();
  });

  it("upsertGroup : usersmanager.group.updated { GRPID } après les permissions", async () => {
    services.upsertGroup.mockResolvedValue(3);
    services.delsertGroupPermissions.mockResolvedValue(undefined);
    services.getGroups.mockResolvedValue([{ GRPID: 3, GRPNAM: "G" }]);

    await controllers.upsertGroup(buildReq({ body: { GRPID: 3, GRPNAM: "G" } }));

    expect(broadcastToAll).toHaveBeenCalledWith({
      type: "usersmanager.group.updated",
      payload: { GRPID: 3 },
    });
  });

  it("upsertService / upsertPosition : created avec l'identifiant renvoyé", async () => {
    services.upsertService.mockResolvedValue(12);
    services.getServicesAll.mockResolvedValue([{ SRVID: 12 }]);
    await controllers.upsertService(buildReq({ body: { SRVCOD: "S", SRVNAM: "Service" } }));
    expect(broadcastToAll).toHaveBeenLastCalledWith({
      type: "usersmanager.service.created",
      payload: { SRVID: 12 },
    });

    services.upsertPosition.mockResolvedValue(40);
    services.getPositions.mockResolvedValue([{ POSID: 40 }]);
    await controllers.upsertPosition(
      buildReq({ body: { POSNAM: "Poste", POSCOD: "P", POSLVL: 1, SRVCOD: "S" } }),
    );
    expect(broadcastToAll).toHaveBeenLastCalledWith({
      type: "usersmanager.position.created",
      payload: { POSID: 40 },
    });
  });

  it("patchServicePosition : usersmanager.position.updated { POSID }", async () => {
    services.patchServicePosition.mockResolvedValue(undefined);
    await controllers.patchServicePosition(buildReq({ body: { SRVCOD: "S", POSID: 40 } }));
    expect(broadcastToAll).toHaveBeenCalledWith({
      type: "usersmanager.position.updated",
      payload: { POSID: 40 },
    });
  });

  it("upsertApplication : usersmanager.application.updated { APPID }", async () => {
    services.upsertApplication.mockResolvedValue(9);
    services.getApplications.mockResolvedValue([{ APPID: 9 }]);
    await controllers.upsertApplication(
      buildReq({ body: { APPID: 9, APPCOD: "USRMAN", APPNAM: "Users" } }),
    );
    expect(broadcastToAll).toHaveBeenCalledWith({
      type: "usersmanager.application.updated",
      payload: { APPID: 9 },
    });
    // MNTCE absent : jamais remise à 0 (MNTCE NULL).
    expect(services.upsertApplication.mock.calls.at(-1)[10]).toBeNull();
  });

  it("upsertApplication : MNTCE transmis (booléen ou chaîne)", async () => {
    services.upsertApplication.mockResolvedValue(9);
    services.getApplications.mockResolvedValue([{ APPID: 9 }]);
    await controllers.upsertApplication(
      buildReq({ body: { APPID: 9, APPCOD: "USRMAN", APPNAM: "Users", MNTCE: true } }),
    );
    expect(services.upsertApplication.mock.calls.at(-1)[10]).toBe(true);
    await controllers.upsertApplication(
      buildReq({ body: { APPID: 9, APPCOD: "USRMAN", APPNAM: "Users", MNTCE: "false" } }),
    );
    expect(services.upsertApplication.mock.calls.at(-1)[10]).toBe(false);
  });

  it("versions : updated { VID, APPCOD } et deleted { VID }", async () => {
    services.insertAppVersion.mockResolvedValue({ VID: 6, VNUM: "2.0.0", CHANGES: [] });
    await controllers.setLastVersion(buildReq({ body: { APPCOD: "USRMAN", VNUM: "2.0.0" } }));
    expect(broadcastToAll).toHaveBeenLastCalledWith({
      type: "usersmanager.version.updated",
      payload: { VID: 6, APPCOD: "USRMAN" },
    });

    services.deleteAppVersion.mockResolvedValue(true);
    await controllers.deleteAppVersion(buildReq({ body: { VID: 6 } }));
    expect(broadcastToAll).toHaveBeenLastCalledWith({
      type: "usersmanager.version.deleted",
      payload: { VID: 6 },
    });
  });

  it("préférences personnelles (thème, notes de version lues) : rien n'est diffusé", async () => {
    services.setUserTheme.mockResolvedValue(true);
    services.getUserThemes.mockResolvedValue([]);
    services.setLastVersionDetailsOpened.mockResolvedValue(undefined);

    await controllers.setTheme(buildReq({ body: { THEME: "dark" } }));
    await controllers.setLastVersionDetailsOpened(buildReq({ body: { VID: 6 } }));

    expect(broadcastToAll).not.toHaveBeenCalled();
  });
});

describe("modules/usersmanager/controllers :: thèmes en impersonation", () => {
  beforeEach(() => vi.clearAllMocks());

  const devPayload = {
    data: { id: 42 },
    application: "TICKETING",
    devToken: "true",
    devEmail: "dev@test.com",
  };

  it("hors impersonation : thèmes de l'utilisateur du token", async () => {
    services.getUserThemes.mockResolvedValue([{ APPID: null, THEME: "dark" }]);

    const result = await controllers.getThemes(buildReq());

    expect(services.getUserByEmail).not.toHaveBeenCalled();
    expect(services.getUserThemes).toHaveBeenCalledWith(1);
    expect(result.DEFAULT).toBe("dark");
  });

  it("GET : en impersonation, thèmes du dev et non du compte simulé", async () => {
    services.getUserByEmail.mockResolvedValue([
      buildRawUserRow({ USRID: 7, EMAIL: "dev@test.com" }),
    ]);
    services.getUserThemes.mockResolvedValue([]);

    await controllers.getThemes(buildReq({ payload: devPayload }));

    expect(services.getUserByEmail).toHaveBeenCalledWith("dev@test.com");
    expect(services.getUserThemes).toHaveBeenCalledWith(7);
  });

  it("POST : en impersonation, la modification s'applique au dev", async () => {
    services.getUserByEmail.mockResolvedValue([
      buildRawUserRow({ USRID: 7, EMAIL: "dev@test.com" }),
    ]);
    services.setUserTheme.mockResolvedValue(true);
    services.getUserThemes.mockResolvedValue([]);

    await controllers.setTheme(
      buildReq({ payload: devPayload, body: { THEME: "dark" } }),
    );

    expect(services.setUserTheme).toHaveBeenCalledWith(7, null, "dark");
    expect(services.getUserThemes).toHaveBeenCalledWith(7);
  });
});
