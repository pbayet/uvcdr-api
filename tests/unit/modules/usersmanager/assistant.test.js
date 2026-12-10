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
          QSTCNT: 2,
        },
      ],
    });

    const res = await assistant.listUserConversations(42);
    expect(res[0].questionCount).toBe(2);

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

  it("renvoie les messages dans l'ordre, avec le garde-fou de chaque réponse", async () => {
    runQuery
      .mockResolvedValueOnce({
        recordset: [
          { MSGID: 1, ROLE: "user", CONTENT: "Q", CREDAT: new Date() },
          { MSGID: 2, ROLE: "assistant", CONTENT: "R", CREDAT: new Date() },
        ],
      })
      .mockResolvedValueOnce({
        recordset: [
          { GRDID: 7, MSGID: 2, ACTION: "retry", CONTENT: "Brouillon", DETAIL: "Relance", CREDAT: new Date() },
        ],
      });
    const res = await assistant.getUserConversation(42, CONVID);
    expect(res.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(res[0].guards).toEqual([]);
    expect(res[1].guards).toMatchObject([
      { id: "7", action: "retry", content: "Brouillon", detail: "Relance" },
    ]);
    expect(call().inputs).toMatchObject({ USRID: { value: 42 }, CONVID: { value: CONVID } });
    expect(call(1).query).toContain("dbo.AIGUARD");
    expect(call(1).query).toContain("c.USRID = @USRID");
  });

  it("garde-fou illisible : la conversation reste renvoyée", async () => {
    runQuery
      .mockResolvedValueOnce({
        recordset: [{ MSGID: 1, ROLE: "user", CONTENT: "Q", CREDAT: new Date() }],
      })
      .mockRejectedValueOnce(new Error("Invalid object name 'dbo.AIGUARD'."));
    const res = await assistant.getUserConversation(42, CONVID);
    expect(res).toHaveLength(1);
    expect(res[0].guards).toEqual([]);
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

describe("modules/usersmanager/assistant :: getAssistantStats", () => {
  it("agrège toutes applications confondues et normalise les valeurs", async () => {
    const day = new Date(Date.UTC(2026, 11, 7));
    const last = new Date("2026-12-07T10:00:00Z");
    runQuery.mockImplementation(async ({ query: text }) => {
      if (text.includes("AVG_QUESTION_LENGTH"))
        return { recordset: [{ CONVERSATIONS: 3, USERS: 2, USERS_7D: 1, QUESTIONS: 5, ANSWERS: 5, AVG_QUESTION_LENGTH: 40, AVG_ANSWER_LENGTH: 800, FIRST_MESSAGE: day }] };
      if (text.includes("MEDIAN_RESPONSE_MS")) return { recordset: [] };
      if (text.includes("GROUP BY APPCOD"))
        return { recordset: [{ APPCOD: "FSA", CONVERSATIONS: 3, USERS: 2, QUESTIONS: 5, AVG_RESPONSE_MS: 4200 }] };
      if (text.includes("AS DAY")) return { recordset: [{ DAY: day, QUESTIONS: 5, USERS: 2, CONVERSATIONS: 3 }] };
      if (text.includes("AS WEEKDAY")) return { recordset: [{ WEEKDAY: 0, HOUR: 9, QUESTIONS: 5 }] };
      if (text.includes("GROUP BY QUESTIONS")) return { recordset: [{ QUESTIONS: 1, COUNT: 2 }] };
      if (text.includes("GROUP BY USRID"))
        return { recordset: [{ USRID: 42, CONVERSATIONS: 2, QUESTIONS: 4, APPS: "FSA,TCK", LAST_ACTIVITY: last }] };
      return { recordset: [{ CONVID: CONVID.toUpperCase(), USRID: 42, APPCOD: "FSA", TITLE: "Titre", QUESTIONS: 2, UPDDAT: last }] };
    });

    const res = await assistant.getAssistantStats();

    expect(runQuery.mock.calls.every(([o]) => o.dbConnectionName === "aiassistant")).toBe(true);
    expect(runQuery.mock.calls.every(([o]) => !o.query.includes("@USRID"))).toBe(true);
    expect(res.totals).toMatchObject({ CONVERSATIONS: 3, QUESTIONS: 5, AVG_RESPONSE_MS: null });
    expect(res.byApp[0]).toMatchObject({ APPCOD: "FSA", AVG_RESPONSE_MS: 4200 });
    expect(res.users[0].APPS).toEqual(["FSA", "TCK"]);
    expect(res.recent[0].id).toBe(CONVID);
  });
});

describe("modules/usersmanager/controllers :: getAssistantStats", () => {
  it("refuse un utilisateur non gestionnaire", async () => {
    await expect(controllers.getAssistantStats(buildReq(user, {}))).rejects.toThrow(
      "ACCESS_DENIED_WO_LOGOUT",
    );
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("renvoie les dates en ISO et la durée de conservation", async () => {
    runQuery.mockImplementation(async ({ query: text }) =>
      text.includes("AS DAY")
        ? { recordset: [{ DAY: new Date(Date.UTC(2026, 11, 7)), QUESTIONS: 1, USERS: 1, CONVERSATIONS: 1 }] }
        : { recordset: [] },
    );
    const res = await controllers.getAssistantStats(buildReq(admin, {}));
    expect(res.daily[0].DAY).toBe("2026-12-07");
    expect(res.retentionDays).toBeGreaterThan(0);
    expect(res.totals.FIRST_MESSAGE).toBeNull();
  });
});
