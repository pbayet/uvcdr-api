import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../../../config/websocket/wsManager.js", () => ({
  broadcastToApps: vi.fn(),
}));
vi.mock("../../../../core/utils/db.utils.js", () => ({
  runQuery: vi.fn(),
}));

const { broadcastToApps } = await import("../../../../config/websocket/wsManager.js");
const { runQuery } = await import("../../../../core/utils/db.utils.js");
const {
  checkAppStatuses,
  startAppStatusWatcher,
  _resetAppStatusWatcher,
  APP_STATUS_EVENT,
} = await import("../../../../modules/usersmanager/appStatusWatcher.js");

const reader = (...passes) => {
  const read = vi.fn();
  passes.forEach((rows) => read.mockResolvedValueOnce(rows));
  return read;
};

describe("modules/usersmanager/appStatusWatcher", () => {
  beforeEach(() => {
    broadcastToApps.mockReset();
    runQuery.mockReset();
    _resetAppStatusWatcher();
  });
  afterEach(() => {
    _resetAppStatusWatcher();
    vi.useRealTimers();
  });

  it("ne diffuse rien au premier passage (état initial)", async () => {
    await checkAppStatuses({ read: reader([{ APPCOD: "FAQ", MNTCE: false, VERSION: "1.0.0" }]) });
    expect(broadcastToApps).not.toHaveBeenCalled();
  });

  it("diffuse le passage en maintenance à la seule application concernée", async () => {
    const read = reader(
      [
        { APPCOD: "FAQ", MNTCE: false, VERSION: "1.0.0" },
        { APPCOD: "TCK", MNTCE: false, VERSION: "2.0.0" },
      ],
      [
        { APPCOD: "FAQ", MNTCE: true, VERSION: "1.0.0" },
        { APPCOD: "TCK", MNTCE: false, VERSION: "2.0.0" },
      ],
    );
    await checkAppStatuses({ read });
    await checkAppStatuses({ read });

    expect(broadcastToApps).toHaveBeenCalledTimes(1);
    expect(broadcastToApps).toHaveBeenCalledWith(["FAQ"], {
      type: APP_STATUS_EVENT,
      payload: { APPCOD: "FAQ", MNTCE: true, VERSION: "1.0.0" },
    });
  });

  it("diffuse une nouvelle version publiée (bit SQL et code normalisés)", async () => {
    const read = reader(
      [{ APPCOD: "vindoc", MNTCE: 0, VERSION: "1.0.0" }],
      [{ APPCOD: "vindoc", MNTCE: 0, VERSION: "1.1.0" }],
    );
    await checkAppStatuses({ read });
    await checkAppStatuses({ read });

    expect(broadcastToApps).toHaveBeenCalledWith(["VINDOC"], {
      type: APP_STATUS_EVENT,
      payload: { APPCOD: "VINDOC", MNTCE: false, VERSION: "1.1.0" },
    });
  });

  it("ne diffuse pas une application apparue entre deux passages", async () => {
    const read = reader(
      [{ APPCOD: "FAQ", MNTCE: false, VERSION: "1.0.0" }],
      [
        { APPCOD: "FAQ", MNTCE: false, VERSION: "1.0.0" },
        { APPCOD: "NEW", MNTCE: false, VERSION: null },
      ],
    );
    await checkAppStatuses({ read });
    await checkAppStatuses({ read });
    expect(broadcastToApps).not.toHaveBeenCalled();
  });

  it("ne lève jamais : erreur de lecture ou de diffusion", async () => {
    await expect(
      checkAppStatuses({ read: vi.fn().mockRejectedValue(new Error("BDD indisponible")) }),
    ).resolves.toBeUndefined();

    const read = reader(
      [{ APPCOD: "FAQ", MNTCE: false, VERSION: "1.0.0" }],
      [{ APPCOD: "FAQ", MNTCE: true, VERSION: "1.0.0" }],
    );
    broadcastToApps.mockImplementationOnce(() => {
      throw new Error("WS indisponible");
    });
    await checkAppStatuses({ read });
    await expect(checkAppStatuses({ read })).resolves.toBeUndefined();
  });

  it("relit l'état à intervalle régulier une fois démarré", async () => {
    vi.useFakeTimers();
    runQuery.mockResolvedValue({ recordset: [{ APPCOD: "FAQ", MNTCE: false, VERSION: "1.0.0" }] });

    startAppStatusWatcher(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(runQuery).toHaveBeenCalledTimes(1);

    runQuery.mockResolvedValue({ recordset: [{ APPCOD: "FAQ", MNTCE: true, VERSION: "1.0.0" }] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(runQuery).toHaveBeenCalledTimes(2);
    expect(broadcastToApps).toHaveBeenCalledTimes(1);
  });

  it("ne démarre pas avec un intervalle nul", () => {
    startAppStatusWatcher(0);
    expect(runQuery).not.toHaveBeenCalled();
  });
});
