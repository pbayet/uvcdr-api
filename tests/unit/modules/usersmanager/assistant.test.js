import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../../core/utils/db.utils.js", () => ({ runQuery: vi.fn() }));
vi.mock("../../../../modules/usersmanager/services.js");
vi.mock("../../../../config/websocket/wsManager.js", () => ({
  broadcastToAll: vi.fn(),
  broadcastToUsers: vi.fn(),
}));

const { runQuery } = await import("../../../../core/utils/db.utils.js");
const assistant = await import("../../../../modules/usersmanager/assistant.js");
const controllers = await import("../../../../modules/usersmanager/controllers.js");

const CONVID = "3f2b8c1e-9d4a-4e6b-8f1a-2c3d4e5f6a7b";
const call = (n = 0) => runQuery.mock.calls[n][0];

function buildReq(payload, query) {
  return { method: "GET", payload, body: {}, query, params: {}, headers: {} };
}
const admin = { data: { id: 1 }, permission: "ADMIN", permissionLevel: 3 };
const user = { data: { id: 1 }, permission: "USER", permissionLevel: 4 };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.MODIFY_PERMS = "DEV,SUPERADMIN,ADMIN";
});

describe("modules/usersmanager/assistant :: escapeLike", () => {
  it("échappe les jokers LIKE", () => {
    expect(assistant.escapeLike("50%_[a]")).toBe("50[%][_][[]a]");
  });
});

describe("modules/usersmanager/assistant :: listUserConversations", () => {
  it("liste toutes applications confondues, sans filtre de propriétaire JWT", async () => {
    runQuery.mockResolvedValue({
      recordset: [
        {
          CONVID: CONVID.toUpperCase(),
          APPCOD: "TCK",
          TITLE: "Titre",
          PREVIEW: null,
          CREDAT: new Date(),
          UPDDAT: new Date(),
          MSGCNT: 4,
        },
      ],
    });

    const res = await assistant.listUserConversations(42);

    expect(call().dbConnectionName).toBe("aiassistant");
    expect(call().query).not.toContain("@APPCOD");
    expect(call().query).not.toContain("@SEARCH");
    expect(call().inputs.USRID.value).toBe(42);
    expect(res[0]).toMatchObject({ id: CONVID, appcode: "TCK", messageCount: 4, preview: null });
  });

  it("filtre par application et recherche dans le titre et les messages", async () => {
    runQuery.mockResolvedValue({ recordset: [] });

    await assistant.listUserConversations(42, { appcode: "FSA", search: " 10% " });

    expect(call().query).toContain("c.APPCOD = @APPCOD");
    expect(call().query).toContain("s.CONTENT LIKE @SEARCH");
    expect(call().inputs.APPCOD.value).toBe("FSA");
    expect(call().inputs.SEARCH.value).toBe("%10[%]%");
  });
});

describe("modules/usersmanager/assistant :: getUserConversation", () => {
  it("lève AI_CONVERSATION_NOT_FOUND si aucune ligne", async () => {
    runQuery.mockResolvedValue({ recordset: [] });
    await expect(assistant.getUserConversation(42, CONVID)).rejects.toThrow(
      "AI_CONVERSATION_NOT_FOUND",
    );
  });

  it("renvoie les messages dans l'ordre", async () => {
    runQuery.mockResolvedValue({
      recordset: [
        { MSGID: 1, ROLE: "user", CONTENT: "Q", CREDAT: new Date() },
        { MSGID: 2, ROLE: "assistant", CONTENT: "R", CREDAT: new Date() },
      ],
    });
    const res = await assistant.getUserConversation(42, CONVID);
    expect(res.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(call().inputs).toMatchObject({ USRID: { value: 42 }, CONVID: { value: CONVID } });
  });
});

describe("modules/usersmanager/controllers :: conversations Unisson", () => {
  it("refuse un profil non gestionnaire", async () => {
    await expect(
      controllers.getUserAssistantConversations(buildReq(user, { USRID: "42" })),
    ).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
    await expect(
      controllers.getUserAssistantConversation(buildReq(user, { USRID: "42", CONVID })),
    ).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("accepte un administrateur", async () => {
    runQuery.mockResolvedValue({ recordset: [] });
    const res = await controllers.getUserAssistantConversations(
      buildReq(admin, { USRID: "42", APPCOD: "FSA" }),
    );
    expect(res).toEqual([]);
    expect(call().inputs.USRID.value).toBe(42);
  });

  it("rejette un CONVID invalide", async () => {
    await expect(
      controllers.getUserAssistantConversation(buildReq(admin, { USRID: "42", CONVID: "x" })),
    ).rejects.toThrow();
  });
});
