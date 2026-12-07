import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../modules/usersmanager/services.js", () => ({
  getUserById: vi.fn(),
  getUserByEmail: vi.fn(),
}));

const usersServices = await import("../../../modules/usersmanager/services.js");
const access = await import("../../../core/services/ai.access.js");

const perm = (APPCOD, PRMNAM, PRMLVL, ACTIVE = true) => ({
  APPCOD,
  ACTIVE,
  PERMISSION: { PRMNAM, PRMLVL },
});
const row = (permissions, USRACTV = true) => ({
  USRID: 12,
  USRACTV,
  PERMISSIONS: JSON.stringify(
    permissions.map((p) => ({ ...p, PERMISSION: JSON.stringify(p.PERMISSION) })),
  ),
});
const payload = (extra = {}) => ({ application: "FSA", data: { id: 12 }, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  access.clearAssistantAccessCache();
});

describe("core/services/ai.access :: pickAssistantAccess", () => {
  it("garde le niveau le plus privilégié sur UNS", () => {
    expect(
      access.pickAssistantAccess([
        perm("UNS", "user", 4),
        perm("UNS", "ADMIN", 3),
        perm("FSA", "DEV", 1),
      ]),
    ).toEqual({ PRMNAM: "ADMIN", PRMLVL: 3 });
  });

  it("aucun accès sans droit UNS, avec un niveau invalide ou si UNS est désactivée", () => {
    expect(access.pickAssistantAccess([perm("FSA", "DEV", 1)])).toBeNull();
    expect(access.pickAssistantAccess([perm("UNS", "NONE", -1)])).toBeNull();
    expect(access.pickAssistantAccess([perm("UNS", "DEV", 1, false)])).toBeNull();
    expect(access.pickAssistantAccess(undefined)).toBeNull();
  });
});

describe("core/services/ai.access :: getAssistantAccess", () => {
  it("lit les droits de l'utilisateur du JWT, puis les met en cache", async () => {
    usersServices.getUserById.mockResolvedValue([row([perm("UNS", "USER", 4)])]);

    expect(await access.getAssistantAccess(payload())).toEqual({ PRMNAM: "USER", PRMLVL: 4 });
    expect(await access.getAssistantAccess(payload())).toEqual({ PRMNAM: "USER", PRMLVL: 4 });
    expect(usersServices.getUserById).toHaveBeenCalledTimes(1);
    expect(usersServices.getUserById).toHaveBeenCalledWith(12);
  });

  it("compte désactivé ou introuvable : pas d'accès", async () => {
    usersServices.getUserById.mockResolvedValueOnce([row([perm("UNS", "DEV", 1)], false)]);
    expect(await access.getAssistantAccess(payload())).toBeNull();

    access.clearAssistantAccessCache();
    usersServices.getUserById.mockRejectedValueOnce(new Error("USER_NOT_FOUND"));
    expect(await access.getAssistantAccess(payload())).toBeNull();
  });

  it("simulation d'utilisateur : droits du développeur", async () => {
    usersServices.getUserByEmail.mockResolvedValue([row([perm("UNS", "DEV", 1)])]);
    const res = await access.getAssistantAccess(
      payload({ devToken: "true", devEmail: "dev@union-vignerons.com", data: { id: 77 } }),
    );
    expect(res).toEqual({ PRMNAM: "DEV", PRMLVL: 1 });
    expect(usersServices.getUserById).not.toHaveBeenCalled();
  });

  it("assertAssistantAccess contrôle l'application du jeton puis le droit", async () => {
    usersServices.getUserById.mockResolvedValue([row([perm("UNS", "DEV", 1)])]);
    await expect(access.assertAssistantAccess({ payload: payload() }, "TCK")).rejects.toThrow(
      "ACCESS_DENIED_WO_LOGOUT",
    );
    await expect(access.assertAssistantAccess({ payload: payload() }, "FSA")).resolves.toEqual({
      PRMNAM: "DEV",
      PRMLVL: 1,
    });
  });
});
