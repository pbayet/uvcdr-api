import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../../core/services/ldap.service.js", () => ({
  ldapAuthenticate: vi.fn(),
}));
vi.mock("../../../modules/usersmanager/services.js", () => ({
  getUserByEmail: vi.fn(),
  postLoginStats: vi.fn(),
  getExternalUserPassword: vi.fn(),
  setUserPasswordHash: vi.fn(),
  getActiveExternalUser: vi.fn(),
}));
vi.mock("../../../modules/declcav/services.js", () => ({
  getCavesPW: vi.fn(),
  getCave: vi.fn(),
}));

const { ldapAuthenticate } = await import("../../../core/services/ldap.service.js");
const usersmanagerServices = await import("../../../modules/usersmanager/services.js");
const declcavServices = await import("../../../modules/declcav/services.js");
const authMiddlewares = await import("../../../core/middlewares/auth.middleware.js");
const { clearCache } = await import("../../../core/utils/request.utils.js");
const { buildRawUserRow } = await import("../../helpers/fixtures.js");
const { hashPassword } = await import("../../../core/utils/passwords.utils.js");
const jwtUtils = await import("../../../core/utils/jwt.utils.js");
const { createPasswordLinkToken, verifyPasswordLinkToken, matchesCurrentPassword } = await import(
  "../../../core/utils/passwordLink.utils.js"
);

function buildReq({ body = {}, headers = {}, ip = "127.0.0.1" } = {}) {
  return { method: "POST", body, headers, ip, params: {}, query: {} };
}

function buildRes() {
  return { status: vi.fn().mockReturnThis(), json: vi.fn() };
}

describe("core/middlewares/auth.middleware :: checkPermissions", () => {
  it("lève ACCESS_DENIED si aucune permission n'est fournie", () => {
    expect(() => authMiddlewares.checkPermissions(null, "TICKETING")).toThrow("ACCESS_DENIED");
  });

  it("retourne l'accès standard par défaut pour HOME/BAS ou appcode absent", () => {
    const perm = authMiddlewares.checkPermissions([], "HOME");
    expect(perm.PRMNAM).toBe("USER");
    expect(perm.PRMLVL).toBe(4);
    expect(authMiddlewares.checkPermissions([], undefined).PRMNAM).toBe("USER");
  });

  it("sélectionne la permission avec le PRMLVL le plus bas pour l'appcode demandé", () => {
    const permissions = [
      { APPCOD: "TICKETING", PERMISSION: { PRMNAM: "ADMIN", PRMLVL: 1 } },
      { APPCOD: "TICKETING", PERMISSION: { PRMNAM: "USER", PRMLVL: 4 } },
      { APPCOD: "AUTRE", PERMISSION: { PRMNAM: "ADMIN", PRMLVL: 0 } },
    ];
    expect(authMiddlewares.checkPermissions(permissions, "TICKETING").PRMNAM).toBe("ADMIN");
  });

  it("ignore les permissions avec PRMLVL -1 et lève ACCESS_DENIED s'il n'en reste aucune", () => {
    const permissions = [{ APPCOD: "TICKETING", PERMISSION: { PRMNAM: "NONE", PRMLVL: -1 } }];
    expect(() => authMiddlewares.checkPermissions(permissions, "TICKETING")).toThrow("ACCESS_DENIED");
  });
});

describe("core/middlewares/auth.middleware :: loginMiddleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // loginMiddleware appelle toujours `postLoginStats(...).catch(() => {})`
    // dans son `finally` : le mock doit renvoyer une Promise (sinon `.catch`
    // sur `undefined` lève une TypeError qui masquerait l'assertion réelle).
    usersmanagerServices.postLoginStats.mockResolvedValue(undefined);
    usersmanagerServices.getExternalUserPassword.mockResolvedValue(null);
  });

  it("lève MISSING_PARAMETERS si email/password absents", async () => {
    const req = buildReq({ body: {} });
    const res = buildRes();
    const next = vi.fn();

    await authMiddlewares.loginMiddleware(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(next.mock.calls[0][0].message).toBe("MISSING_PARAMETERS");
    expect(usersmanagerServices.postLoginStats).toHaveBeenCalledWith(false, undefined, undefined);
  });

  it("lève INVALID_CREDENTIALS si le LDAP ne renvoie aucun utilisateur", async () => {
    vi.useFakeTimers();
    ldapAuthenticate.mockResolvedValue(null);

    const req = buildReq({ body: { email: "inconnu@union-vignerons.com", password: "x", appcode: "TICKETING" } });
    const res = buildRes();
    const next = vi.fn();

    const promise = authMiddlewares.loginMiddleware(req, res, next);
    await vi.runAllTimersAsync();
    await promise;
    vi.useRealTimers();

    expect(next.mock.calls[0][0].message).toBe("INVALID_CREDENTIALS");
  });

  it("lève USER_NOT_FOUND si le LDAP authentifie mais l'utilisateur applicatif est introuvable", async () => {
    vi.useFakeTimers();
    ldapAuthenticate.mockResolvedValue({ dn: "CN=test", mail: "ghost@union-vignerons.com" });
    usersmanagerServices.getUserByEmail.mockResolvedValue([]);

    const req = buildReq({ body: { email: "ghost@union-vignerons.com", password: "x", appcode: "TICKETING" } });
    const res = buildRes();
    const next = vi.fn();

    const promise = authMiddlewares.loginMiddleware(req, res, next);
    await vi.runAllTimersAsync();
    await promise;
    vi.useRealTimers();

    expect(next.mock.calls[0][0].message).toBe("USER_NOT_FOUND");
  });

  it("connecte l'utilisateur et renvoie un JWT en cas de succès", async () => {
    const email = "succes@union-vignerons.com";
    ldapAuthenticate.mockResolvedValue({ dn: "CN=succes", mail: email });
    usersmanagerServices.getUserByEmail.mockResolvedValue([buildRawUserRow({ EMAIL: email, appcode: "TICKETING" })]);
    usersmanagerServices.postLoginStats.mockResolvedValue(undefined);

    const req = buildReq({ body: { email, password: "x", appcode: "TICKETING" } });
    const res = buildRes();
    const next = vi.fn();

    await authMiddlewares.loginMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const [token] = res.json.mock.calls[0];
    expect(typeof token).toBe("string");
    expect(usersmanagerServices.postLoginStats).toHaveBeenCalledWith(true, email, "TICKETING");
  });

  it("bloque temporairement après trop de tentatives échouées (anti-bruteforce)", async () => {
    vi.useFakeTimers();
    const email = "bruteforce@union-vignerons.com";
    ldapAuthenticate.mockResolvedValue(null); // toujours en échec

    for (let i = 0; i < 5; i++) {
      const req = buildReq({ body: { email, password: "x", appcode: "TICKETING" }, ip: "10.0.0.1" });
      const res = buildRes();
      const next = vi.fn();
      const promise = authMiddlewares.loginMiddleware(req, res, next);
      await vi.runAllTimersAsync();
      await promise;
    }

    // La 6e tentative doit être bloquée AVANT même d'appeler le LDAP
    ldapAuthenticate.mockClear();
    const req = buildReq({ body: { email, password: "x", appcode: "TICKETING" }, ip: "10.0.0.1" });
    const res = buildRes();
    const next = vi.fn();
    const promise = authMiddlewares.loginMiddleware(req, res, next);
    await vi.runAllTimersAsync();
    await promise;
    vi.useRealTimers();

    expect(next.mock.calls[0][0].message).toBe("ACCOUNT_TEMPORARILY_BLOCKED");
    expect(ldapAuthenticate).not.toHaveBeenCalled();
  });
});

describe("core/middlewares/auth.middleware :: loginMiddleware (utilisateur externe / PSWHSH)", () => {
  const email = "lea.martin@prestataire.fr";
  const password = "Mdp-Externe-42!";

  beforeEach(async () => {
    vi.clearAllMocks();
    usersmanagerServices.postLoginStats.mockResolvedValue(undefined);
    usersmanagerServices.getExternalUserPassword.mockResolvedValue({
      USRID: 7,
      PSWHSH: await hashPassword(password),
    });
    usersmanagerServices.getUserByEmail.mockResolvedValue([
      buildRawUserRow({ USRID: 7, EMAIL: email, ISEXT: 1, appcode: "TICKETING" }),
    ]);
  });

  it("authentifie un externe via USERS.PSWHSH sans appeler le LDAP", async () => {
    const res = buildRes();
    const next = vi.fn();

    await authMiddlewares.loginMiddleware(
      buildReq({ body: { email, password, appcode: "TICKETING" }, ip: "10.0.0.7" }),
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(ldapAuthenticate).not.toHaveBeenCalled();
    expect(usersmanagerServices.getExternalUserPassword).toHaveBeenCalledWith(email);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(typeof res.json.mock.calls[0][0]).toBe("string");
  });

  it("mauvais mot de passe : retombe sur le LDAP et renvoie INVALID_CREDENTIALS", async () => {
    // Pas de fake timers : verifyPassword (Argon2, natif) resterait bloqué
    // (cf. test cave équivalent) — on accepte le vrai délai anti-bruteforce.
    ldapAuthenticate.mockResolvedValue(null);
    const next = vi.fn();

    await authMiddlewares.loginMiddleware(
      buildReq({ body: { email, password: "mauvais", appcode: "TICKETING" }, ip: "10.0.0.8" }),
      buildRes(),
      next,
    );

    expect(ldapAuthenticate).toHaveBeenCalledOnce();
    expect(next.mock.calls[0][0].message).toBe("INVALID_CREDENTIALS");
  });
});

describe("core/middlewares/auth.middleware :: mot de passe externe temporaire", () => {
  const email = "temp.user@prestataire.fr";
  const password = "Temp-Mdp-123";
  let hash;

  beforeEach(async () => {
    vi.clearAllMocks();
    usersmanagerServices.postLoginStats.mockResolvedValue(undefined);
    usersmanagerServices.setUserPasswordHash.mockResolvedValue(undefined);
    hash ??= await hashPassword(password);
  });

  const tempUser = (expiresInMs) => ({
    USRID: 9,
    EMAIL: email,
    FSTNAM: "Temp",
    LSTNAM: "User",
    PSWHSH: hash,
    PSWTMP: true,
    PSWEXP: expiresInMs == null ? null : new Date(Date.now() + expiresInMs),
  });

  const linkFor = (user, expiresInMs = 3_600_000, mode = "mail") =>
    createPasswordLinkToken({
      USRID: user.USRID,
      PSWHSH: user.PSWHSH,
      expiresAt: new Date(Date.now() + expiresInMs),
      mode,
    });

  it("login avec le mot de passe temporaire : PASSWORD_CHANGE_REQUIRED + lien, sans session", async () => {
    const user = tempUser(3_600_000);
    usersmanagerServices.getExternalUserPassword.mockResolvedValue(user);
    const res = buildRes();
    const next = vi.fn();

    await authMiddlewares.loginMiddleware(
      buildReq({ body: { email, password, appcode: "TICKETING" }, ip: "10.0.1.1" }),
      res,
      next,
    );

    const err = next.mock.calls[0][0];
    expect(err.message).toBe("PASSWORD_CHANGE_REQUIRED");
    expect(res.json).not.toHaveBeenCalled();
    expect(ldapAuthenticate).not.toHaveBeenCalled();
    // Lien "login" (mot de passe temporaire déjà vérifié) pour cet
    // utilisateur et ce mot de passe, valable 15 min au plus.
    const link = verifyPasswordLinkToken(err.data.token);
    expect(link.USRID).toBe(9);
    expect(link.mode).toBe("login");
    expect(matchesCurrentPassword(link, hash)).toBe(true);
    expect(link.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    expect(link.expiresAt.getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
  });

  it("login avec un mot de passe temporaire expiré : TEMP_PASSWORD_EXPIRED, sans lien", async () => {
    usersmanagerServices.getExternalUserPassword.mockResolvedValue(tempUser(-1000));
    const next = vi.fn();

    await authMiddlewares.loginMiddleware(
      buildReq({ body: { email, password, appcode: "TICKETING" }, ip: "10.0.1.2" }),
      buildRes(),
      next,
    );

    expect(next.mock.calls[0][0].message).toBe("TEMP_PASSWORD_EXPIRED");
    expect(next.mock.calls[0][0].data).toBeUndefined();
  });

  it("vérification du lien : renvoie email, nom et expiration", async () => {
    const user = tempUser(3_600_000);
    usersmanagerServices.getActiveExternalUser.mockResolvedValue(user);
    const res = buildRes();
    const next = vi.fn();

    await authMiddlewares.checkPasswordLinkMiddleware(
      buildReq({ body: { token: linkFor(user) } }),
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(usersmanagerServices.getActiveExternalUser).toHaveBeenCalledWith(9);
    expect(res.json.mock.calls[0][0]).toMatchObject({
      EMAIL: email,
      FULLNAME: "Temp User",
      REQUIRES_CURRENT_PASSWORD: true,
    });
  });

  it("lien émis pour un ancien mot de passe (changé ou réinitialisé) : INVALID_PASSWORD_LINK", async () => {
    const user = tempUser(3_600_000);
    const token = linkFor(user);
    usersmanagerServices.getActiveExternalUser.mockResolvedValue({ ...user, PSWHSH: "$argon2id$autre" });
    const next = vi.fn();

    await authMiddlewares.checkPasswordLinkMiddleware(buildReq({ body: { token } }), buildRes(), next);

    expect(next.mock.calls[0][0].message).toBe("INVALID_PASSWORD_LINK");
  });

  it("lien expiré ou falsifié : INVALID_PASSWORD_LINK", async () => {
    const user = tempUser(3_600_000);
    usersmanagerServices.getActiveExternalUser.mockResolvedValue(user);

    for (const token of [linkFor(user, -1000), `${linkFor(user)}x`, "n'importe quoi"]) {
      const next = vi.fn();
      await authMiddlewares.checkPasswordLinkMiddleware(buildReq({ body: { token } }), buildRes(), next);
      expect(next.mock.calls[0][0].message).toBe("INVALID_PASSWORD_LINK");
    }
  });

  it("un jeton de session ne vaut pas lien", async () => {
    const next = vi.fn();
    const sessionToken = jwtUtils.generateJWT({ data: { id: 9, email }, permission: "USER" });

    await authMiddlewares.checkPasswordLinkMiddleware(
      buildReq({ body: { token: sessionToken } }),
      buildRes(),
      next,
    );

    expect(next.mock.calls[0][0].message).toBe("INVALID_PASSWORD_LINK");
  });

  it("lien du mail : exige le mot de passe temporaire", async () => {
    const user = tempUser(3_600_000);
    usersmanagerServices.getActiveExternalUser.mockResolvedValue(user);
    const next = vi.fn();

    await authMiddlewares.changeExternalPasswordMiddleware(
      buildReq({ body: { token: linkFor(user), newPassword: "MonNouveauMdp2026" }, ip: "10.0.2.1" }),
      buildRes(),
      next,
    );

    expect(next.mock.calls[0][0].message).toBe("MISSING_PARAMETERS");
    expect(usersmanagerServices.setUserPasswordHash).not.toHaveBeenCalled();
  });

  it("lien du mail : mauvais mot de passe temporaire → WRONG_CURRENT_PASSWORD", async () => {
    const user = tempUser(3_600_000);
    usersmanagerServices.getActiveExternalUser.mockResolvedValue(user);
    const next = vi.fn();

    await authMiddlewares.changeExternalPasswordMiddleware(
      buildReq({
        body: { token: linkFor(user), password: "mauvais", newPassword: "MonNouveauMdp2026" },
        ip: "10.0.2.2",
      }),
      buildRes(),
      next,
    );

    expect(next.mock.calls[0][0].message).toBe("WRONG_CURRENT_PASSWORD");
    expect(usersmanagerServices.setUserPasswordHash).not.toHaveBeenCalled();
  });

  it("lien du mail + bon mot de passe temporaire : enregistre le nouveau", async () => {
    const user = tempUser(3_600_000);
    usersmanagerServices.getActiveExternalUser.mockResolvedValue(user);
    const next = vi.fn();

    await authMiddlewares.changeExternalPasswordMiddleware(
      buildReq({ body: { token: linkFor(user), password, newPassword: "MonNouveauMdp2026" }, ip: "10.0.2.3" }),
      buildRes(),
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(usersmanagerServices.setUserPasswordHash).toHaveBeenCalledOnce();
  });

  it("lien de connexion : pas de mot de passe temporaire à ressaisir", async () => {
    const user = tempUser(3_600_000);
    usersmanagerServices.getActiveExternalUser.mockResolvedValue(user);
    const res = buildRes();
    const next = vi.fn();

    await authMiddlewares.changeExternalPasswordMiddleware(
      buildReq({ body: { token: linkFor(user, 600_000, "login"), newPassword: "MonNouveauMdp2026" } }),
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const [usrid, newHash, postUSRID, options] = usersmanagerServices.setUserPasswordHash.mock.calls[0];
    expect(usrid).toBe(9);
    expect(newHash).toMatch(/^\$argon2id\$/);
    expect(postUSRID).toBeNull();
    expect(options).toBeUndefined(); // pas d'expiresAt → PSWTMP = 0
  });

  it("changement par lien : mot de passe trop faible refusé", async () => {
    const user = tempUser(3_600_000);
    usersmanagerServices.getActiveExternalUser.mockResolvedValue(user);

    for (const newPassword of ["court", "toutenminuscule2026", "SANSCHIFFRESici"]) {
      const next = vi.fn();
      await authMiddlewares.changeExternalPasswordMiddleware(
        buildReq({ body: { token: linkFor(user, 600_000, "login"), newPassword } }),
        buildRes(),
        next,
      );
      expect(next.mock.calls[0][0].message).toBe("PASSWORD_TOO_WEAK");
    }
    expect(usersmanagerServices.setUserPasswordHash).not.toHaveBeenCalled();
  });

  it("changement par lien : nouveau mot de passe identique à l'actuel refusé", async () => {
    const current = "MotDePasseActuel2026";
    const user = { ...tempUser(3_600_000), PSWHSH: await hashPassword(current) };
    usersmanagerServices.getActiveExternalUser.mockResolvedValue(user);
    const next = vi.fn();

    await authMiddlewares.changeExternalPasswordMiddleware(
      buildReq({ body: { token: linkFor(user, 600_000, "login"), newPassword: current } }),
      buildRes(),
      next,
    );

    expect(next.mock.calls[0][0].message).toBe("PASSWORD_REUSED");
    expect(usersmanagerServices.setUserPasswordHash).not.toHaveBeenCalled();
  });
});

describe("core/middlewares/auth.middleware :: loginMiddleware (cave / appcode DCLING)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usersmanagerServices.postLoginStats.mockResolvedValue(undefined);
    usersmanagerServices.getExternalUserPassword.mockResolvedValue(null);
  });

  it("authentifie une cave via CAVE.PASSHSH sans jamais appeler le LDAP", async () => {
    const hash = await hashPassword("MotDePasseCave1!");
    declcavServices.getCavesPW.mockResolvedValue([{ ID: 42, PASSHSH: hash }]);

    const req = buildReq({
      body: { email: "cave@example.com", password: "MotDePasseCave1!", appcode: "DCLING" },
    });
    const res = buildRes();
    const next = vi.fn();

    await authMiddlewares.loginMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(ldapAuthenticate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const [token] = res.json.mock.calls[0];
    expect(typeof token).toBe("string");

    const decoded = jwtUtils.decodeJWT(token);
    expect(decoded.application).toBe("DCLING");
    expect(decoded.data.id).toBe(42);
    expect(decoded.permissionLevel).toBe(4);
    expect(usersmanagerServices.postLoginStats).toHaveBeenCalledWith(true, "cave@example.com", "DCLING");
  });

  it(
    "retombe sur l'authentification standard (et échoue) si le mot de passe cave est invalide",
    async () => {
      // Pas de fake timers ici : `verifyPassword` (Argon2, natif) est appelé par
      // loginMiddleware lui-même sur ce chemin, et resterait bloqué
      // indéfiniment sous vi.useFakeTimers() (le binding natif ne s'appuie pas
      // sur les timers JS faussés). On accepte donc le vrai délai anti-bruteforce
      // (1 à 3s, cf. randomDelay), largement sous le timeout par défaut du test.
      const hash = await hashPassword("BonMotDePasse1!");
      declcavServices.getCavesPW.mockResolvedValue([{ ID: 42, PASSHSH: hash }]);
      ldapAuthenticate.mockResolvedValue(null);
      usersmanagerServices.getUserByEmail.mockResolvedValue([]);

      const req = buildReq({
        body: { email: "cave@example.com", password: "MauvaisMotDePasse", appcode: "DCLING" },
      });
      const res = buildRes();
      const next = vi.fn();

      await authMiddlewares.loginMiddleware(req, res, next);

      // Un mauvais mot de passe cave ne renvoie pas d'erreur dédiée : la requête
      // retombe sur le chemin LDAP standard (qui échoue à son tour), pour ne
      // pas laisser un attaquant distinguer "cave inconnue" de "mot de passe
      // cave invalide".
      expect(ldapAuthenticate).toHaveBeenCalledOnce();
      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledOnce();
    },
  );

  it("retombe sur l'authentification standard si aucune cave ne correspond à l'email", async () => {
    vi.useFakeTimers();
    declcavServices.getCavesPW.mockResolvedValue([]);
    ldapAuthenticate.mockResolvedValue(null);
    usersmanagerServices.getUserByEmail.mockResolvedValue([]);

    const req = buildReq({
      body: { email: "inconnue@example.com", password: "x", appcode: "DCLING" },
    });
    const res = buildRes();
    const next = vi.fn();

    const promise = authMiddlewares.loginMiddleware(req, res, next);
    await vi.runAllTimersAsync();
    await promise;
    vi.useRealTimers();

    expect(ldapAuthenticate).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });
});

describe("core/middlewares/auth.middleware :: authVerifyMiddleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCache();
  });

  async function issueToken(overrides = {}) {
    const { buildAuthToken } = await import("../../helpers/fixtures.js");
    return buildAuthToken(overrides);
  }

  it("autorise une requête avec un token valide et un utilisateur actif", async () => {
    const { token, raw } = await issueToken({ EMAIL: "actif@union-vignerons.com", appcode: "TICKETING", permissionLevel: 4 });
    usersmanagerServices.getUserByEmail.mockResolvedValue([raw]);

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = {};
    const next = vi.fn();

    await authMiddlewares.authVerifyMiddleware(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.payload.data.email).toBe("actif@union-vignerons.com");
  });

  it("rejette une requête sans token", async () => {
    const req = { headers: {} };
    const next = vi.fn();

    await authMiddlewares.authVerifyMiddleware(req, {}, next);

    expect(next.mock.calls[0][0].message).toBe("INVALID_TOKEN");
    expect(req.payload).toBeNull();
  });

  it("rejette si l'utilisateur n'existe plus en base", async () => {
    const { token } = await issueToken({ EMAIL: "supprime@union-vignerons.com" });
    usersmanagerServices.getUserByEmail.mockResolvedValue([]);

    const req = { headers: { authorization: `Bearer ${token}` } };
    const next = vi.fn();

    await authMiddlewares.authVerifyMiddleware(req, {}, next);

    expect(next.mock.calls[0][0].message).toBe("USER_NOT_FOUND");
  });

  it("rejette un utilisateur désactivé (USRACTV = 0)", async () => {
    const { token, raw } = await issueToken({ EMAIL: "desactive@union-vignerons.com", USRACTV: 0 });
    usersmanagerServices.getUserByEmail.mockResolvedValue([raw]);

    const req = { headers: { authorization: `Bearer ${token}` } };
    const next = vi.fn();

    await authMiddlewares.authVerifyMiddleware(req, {}, next);

    expect(next.mock.calls[0][0].message).toBe("ACCESS_DENIED");
  });

  it("rejette si l'application n'a plus aucune permission active pour cet utilisateur", async () => {
    const { token, raw } = await issueToken({ EMAIL: "sanspermission@union-vignerons.com", appcode: "TICKETING" });
    // On retire toute permission TICKETING de l'utilisateur en base (droits révoqués)
    const rawSansAcces = { ...raw, PERMISSIONS: JSON.stringify([]) };
    usersmanagerServices.getUserByEmail.mockResolvedValue([rawSansAcces]);

    const req = { headers: { authorization: `Bearer ${token}` } };
    const next = vi.fn();

    await authMiddlewares.authVerifyMiddleware(req, {}, next);

    expect(next.mock.calls[0][0].message).toBe("ACCESS_DENIED");
  });

  it("met en cache le résultat de getUserByEmail pendant 5 minutes (pas de second appel base)", async () => {
    const { token, raw } = await issueToken({ EMAIL: "cache@union-vignerons.com" });
    usersmanagerServices.getUserByEmail.mockResolvedValue([raw]);

    const req1 = { headers: { authorization: `Bearer ${token}` } };
    const req2 = { headers: { authorization: `Bearer ${token}` } };

    await authMiddlewares.authVerifyMiddleware(req1, {}, vi.fn());
    await authMiddlewares.authVerifyMiddleware(req2, {}, vi.fn());

    expect(usersmanagerServices.getUserByEmail).toHaveBeenCalledOnce();
  });

  // NOTE — comportement actuel potentiellement à revalider avec l'équipe :
  // la comparaison `currentPermission.PRMLVL < payload.permissionLevel` semble
  // inversée par rapport à l'intention documentée juste au-dessus dans le code
  // ("un utilisateur dont les droits étaient révoqués restait pleinement
  // autorisé [...] Ici il est réactivé"). Avec la convention du projet où un
  // PRMLVL plus BAS = un accès plus élevé (cf. checkPermissions, qui choisit le
  // PRMLVL minimal), la condition actuelle bloque un utilisateur dont l'accès
  // s'est AMÉLIORÉ depuis l'émission du token, et laisse passer un utilisateur
  // dont l'accès a été DÉGRADÉ — l'inverse de l'objectif recherché. Ces deux
  // tests figent le comportement actuel (pour éviter une régression silencieuse
  // si le code bouge) ; à corriger si l'inversion est confirmée comme un bug.
  it("[comportement actuel] laisse passer un utilisateur dont la permission a été DÉGRADÉE depuis le token", async () => {
    const { token, raw } = await issueToken({ EMAIL: "degrade@union-vignerons.com", appcode: "TICKETING", permissionLevel: 2 });
    const rawDegrade = {
      ...raw,
      PERMISSIONS: JSON.stringify([
        {
          APPCOD: "TICKETING",
          APPLNK: "[DOMAIN]/app",
          IMGLNK: null,
          PRMLVL: 8, // 8 = accès moins privilégié que 2 → droits dégradés
          PERMISSION: JSON.stringify({ PRMID: 9, PRMNAM: "USER", PRMDES: "", PRMLVL: 8, BYGRP: false, ISCRIT: false }),
        },
      ]),
    };
    usersmanagerServices.getUserByEmail.mockResolvedValue([rawDegrade]);

    const req = { headers: { authorization: `Bearer ${token}` } };
    const next = vi.fn();

    await authMiddlewares.authVerifyMiddleware(req, {}, next);

    expect(next).toHaveBeenCalledWith(); // pas d'erreur : la dégradation n'est pas bloquée
  });

  it("[comportement actuel] rejette un utilisateur dont la permission s'est AMÉLIORÉE depuis le token", async () => {
    const { token, raw } = await issueToken({ EMAIL: "ameliore@union-vignerons.com", appcode: "TICKETING", permissionLevel: 8 });
    const rawAmeliore = {
      ...raw,
      PERMISSIONS: JSON.stringify([
        {
          APPCOD: "TICKETING",
          APPLNK: "[DOMAIN]/app",
          IMGLNK: null,
          PRMLVL: 2, // 2 = accès plus privilégié que 8 → droits améliorés
          PERMISSION: JSON.stringify({ PRMID: 1, PRMNAM: "ADMIN", PRMDES: "", PRMLVL: 2, BYGRP: false, ISCRIT: false }),
        },
      ]),
    };
    usersmanagerServices.getUserByEmail.mockResolvedValue([rawAmeliore]);

    const req = { headers: { authorization: `Bearer ${token}` } };
    const next = vi.fn();

    await authMiddlewares.authVerifyMiddleware(req, {}, next);

    expect(next.mock.calls[0][0].message).toBe("ACCESS_DENIED");
  });

  describe("token cave (appcode DCLING)", () => {
    function buildCaveToken(caveId = 42) {
      const payload = jwtUtils.generatePayload(
        { USRID: caveId, EMAIL: "cave@example.com", USRACTV: true },
        { PRMNAM: "USER", PRMLVL: 4 },
        "DCLING",
      );
      return jwtUtils.generateJWT(payload);
    }

    it("autorise un token cave tant que la cave existe toujours, sans passer par usersmanager", async () => {
      declcavServices.getCave.mockResolvedValue([{ CAVEID: 42, CAVENOM: "Cave Test" }]);
      const token = buildCaveToken(42);

      const req = { headers: { authorization: `Bearer ${token}` } };
      const next = vi.fn();

      await authMiddlewares.authVerifyMiddleware(req, {}, next);

      expect(next).toHaveBeenCalledWith();
      expect(req.payload.application).toBe("DCLING");
      expect(usersmanagerServices.getUserByEmail).not.toHaveBeenCalled();
    });

    it("rejette un token cave si la cave a depuis été supprimée", async () => {
      declcavServices.getCave.mockResolvedValue([]);
      const token = buildCaveToken(999);

      const req = { headers: { authorization: `Bearer ${token}` } };
      const next = vi.fn();

      await authMiddlewares.authVerifyMiddleware(req, {}, next);

      expect(next.mock.calls[0][0].message).toBe("USER_NOT_FOUND");
      expect(req.payload).toBeNull();
    });
  });
});

describe("core/middlewares/auth.middleware :: requirePermission", () => {
  it("laisse passer un payload dont la permission fait partie de MODIFY_PERMS (DEV,SUPERADMIN,ADMIN en test)", () => {
    const req = { payload: { permission: "ADMIN" } };
    const next = vi.fn();

    authMiddlewares.requirePermission(req, {}, next);

    expect(next).toHaveBeenCalledWith();
  });

  it("laisse passer SUPERADMIN et DEV", () => {
    for (const permission of ["SUPERADMIN", "DEV"]) {
      const req = { payload: { permission } };
      const next = vi.fn();

      authMiddlewares.requirePermission(req, {}, next);

      expect(next).toHaveBeenCalledWith();
    }
  });

  it("rejette un utilisateur dont la permission n'est pas gestionnaire (ACCESS_DENIED)", () => {
    const req = { payload: { permission: "USER" } };
    const next = vi.fn();

    authMiddlewares.requirePermission(req, {}, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].message).toBe("ACCESS_DENIED");
  });

  it("rejette une requête sans payload (non authentifiée)", () => {
    const req = {};
    const next = vi.fn();

    authMiddlewares.requirePermission(req, {}, next);

    expect(next.mock.calls[0][0].message).toBe("ACCESS_DENIED");
  });
});
