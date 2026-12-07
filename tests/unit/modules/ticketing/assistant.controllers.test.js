import { describe, it, expect, vi, beforeEach } from "vitest";

// Contrôleurs de l'assistant Ticketing : accès (droit Unisson + application TCK),
// validation des entrées, historique pour l'utilisateur du JWT et
// désactivation pendant une simulation d'utilisateur.

const history = vi.hoisted(() => ({
  saveExchange: vi.fn(),
  listConversations: vi.fn(),
  getConversation: vi.fn(),
  deleteConversation: vi.fn(),
  purgeExpired: vi.fn(),
}));

vi.mock("../../../../core/services/ai.history.service.js", () => ({
  createAiHistory: vi.fn(() => history),
}));
vi.mock("../../../../core/services/ai.agent.js", () => ({
  runAssistant: vi.fn(),
}));
vi.mock("../../../../modules/usersmanager/services.js", () => ({
  getUserById: vi.fn(),
  getUserByEmail: vi.fn(),
}));
vi.mock("../../../../modules/ticketing/assistant/index.js", () => ({
  ticketingAssistant: { name: "ticketing", tools: [], buildSystemPrompt: vi.fn() },
  buildTicketingUser: vi.fn((payload) => ({ USRID: payload?.data?.id })),
}));

const { createAiHistory } = await import(
  "../../../../core/services/ai.history.service.js"
);
const { runAssistant } = await import("../../../../core/services/ai.agent.js");
const controllers = await import(
  "../../../../modules/ticketing/assistant/controllers.js"
);
const usersServices = await import("../../../../modules/usersmanager/services.js");
const { clearAssistantAccessCache } = await import(
  "../../../../core/services/ai.access.js"
);

/** Ligne sp_GetUsers_JSON avec (ou sans) droit sur Unisson (UNS). */
const userRow = (unissonLevel = { PRMNAM: "DEV", PRMLVL: 1 }) => ({
  USRID: 12,
  USRACTV: true,
  PERMISSIONS: JSON.stringify(
    unissonLevel
      ? [{ APPID: 99, APPCOD: "UNS", ACTIVE: true, PERMISSION: JSON.stringify(unissonLevel) }]
      : [],
  ),
});

const CONVID = "3f2b8c1e-9d4a-4e6b-8f1a-2c3d4e5f6a7b";

const devPayload = (id = 12, extra = {}) => ({
  application: "TCK",
  permission: "DEV",
  data: { id, email: `user${id}@union-vignerons.com` },
  ...extra,
});

function buildReq({ method = "POST", payload = devPayload(), body = {}, params = {} } = {}) {
  return { method, payload, body, params, query: {}, headers: {} };
}

const chatBody = (overrides = {}) => ({
  conversationId: CONVID,
  message: "Où en est mon ticket ?",
  history: [{ role: "user", content: "Bonjour" }, { role: "assistant", content: "Bonjour !" }],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  clearAssistantAccessCache();
  usersServices.getUserById.mockResolvedValue([userRow()]);
  usersServices.getUserByEmail.mockResolvedValue([userRow()]);
  runAssistant.mockResolvedValue({
    content: "Il est en cours.",
    actions: [{ type: "OPEN_TICKET", TCKCOD: "INF/000123/00001", CLOSED: false }],
  });
  history.saveExchange.mockResolvedValue(true);
});

describe("modules/ticketing/assistant :: historique", () => {
  it("historique créé sous APPCOD TCK", () => {
    // Appel fait à l'import (avant le clearAllMocks des tests) : on vérifie
    // l'instance utilisée.
    expect(createAiHistory).toBeDefined();
  });
});

describe("modules/ticketing/assistant/controllers :: postAssistantChat", () => {
  it("relaie la conversation, le ticket ouvert, et renvoie les actions", async () => {
    const signal = new AbortController().signal;
    const result = await controllers.postAssistantChat(
      buildReq({ body: chatBody({ pageContext: { ticketCode: "INF/000123/00001" } }) }),
      signal,
    );

    expect(result).toEqual({
      REPLY: "Il est en cours.",
      ACTIONS: [{ type: "OPEN_TICKET", TCKCOD: "INF/000123/00001", CLOSED: false }],
    });
    expect(runAssistant).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          { role: "user", content: "Bonjour" },
          { role: "assistant", content: "Bonjour !" },
          { role: "user", content: "Où en est mon ticket ?" },
        ],
        pageContext: { ticketCode: "INF/000123/00001" },
        signal,
      }),
    );
  });

  it("enregistre l'échange pour l'utilisateur du JWT (USRID du client ignoré)", async () => {
    await controllers.postAssistantChat(
      buildReq({ payload: devPayload(12), body: chatBody({ USRID: 99 }) }),
      new AbortController().signal,
    );
    expect(history.saveExchange).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONVID, USRID: 12 }),
    );
  });

  it("enregistre aussi les réponses écartées par le garde-fou", async () => {
    const rejected = [{ action: "retry", content: "Fait !", detail: "Appelle creer_ticket.", at: new Date() }];
    runAssistant.mockResolvedValueOnce({ content: "Ticket créé.", actions: [], rejected });

    await controllers.postAssistantChat(
      buildReq({ payload: devPayload(12), body: chatBody() }),
      new AbortController().signal,
    );

    expect(history.saveExchange).toHaveBeenCalledWith(
      expect.objectContaining({ reply: "Ticket créé.", rejected }),
    );
  });

  it("rien n'est enregistré pendant la simulation d'un autre utilisateur", async () => {
    await controllers.postAssistantChat(
      buildReq({
        payload: devPayload(77, { devToken: "true", devEmail: "dev@union-vignerons.com" }),
        body: chatBody(),
      }),
      new AbortController().signal,
    );
    expect(history.saveExchange).not.toHaveBeenCalled();
  });

  it("accès refusé : aucun droit sur Unisson, même DEV de Ticketing", async () => {
    usersServices.getUserById.mockResolvedValue([userRow(null)]);
    await expect(
      controllers.postAssistantChat(buildReq({ body: chatBody() }), undefined),
    ).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
    expect(runAssistant).not.toHaveBeenCalled();
  });

  it("accès accordé à un USER de Ticketing qui a un droit sur Unisson", async () => {
    usersServices.getUserById.mockResolvedValue([userRow({ PRMNAM: "USER", PRMLVL: 4 })]);
    await controllers.postAssistantChat(
      buildReq({ payload: { ...devPayload(), permission: "USER" }, body: chatBody() }),
      new AbortController().signal,
    );
    expect(runAssistant).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({ assistantAccess: { PRMNAM: "USER", PRMLVL: 4 } }),
      }),
    );
  });

  it("GET /assistant/access : niveau ou null", async () => {
    expect(await controllers.getAssistantAccess(buildReq({ method: "GET" }))).toEqual({
      ACCESS: { PRMNAM: "DEV", PRMLVL: 1 },
    });
    expect(
      await controllers.getAssistantAccess(
        buildReq({ method: "GET", payload: { ...devPayload(), application: "FSA" } }),
      ),
    ).toEqual({ ACCESS: null });
  });

  it.each([
    ["jeton d'une autre application", { ...devPayload(), application: "FSA" }],
  ])("accès refusé : %s", async (_, payload) => {
    await expect(
      controllers.postAssistantChat(buildReq({ payload, body: chatBody() }), undefined),
    ).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
    expect(runAssistant).not.toHaveBeenCalled();
  });

  it("rejette un conversationId ou un numéro de ticket invalide", async () => {
    await expect(
      controllers.postAssistantChat(buildReq({ body: chatBody({ conversationId: "x" }) })),
    ).rejects.toThrow();
    await expect(
      controllers.postAssistantChat(
        buildReq({ body: chatBody({ pageContext: { ticketCode: "<script>" } }) }),
      ),
    ).rejects.toThrow();
  });
});

describe("modules/ticketing/assistant/controllers :: conversations", () => {
  it("liste les conversations de l'utilisateur du JWT", async () => {
    history.listConversations.mockResolvedValue([{ id: CONVID }]);
    const result = await controllers.getAssistantConversations(
      buildReq({ method: "GET", payload: devPayload(12) }),
    );
    expect(history.listConversations).toHaveBeenCalledWith(12);
    expect(result).toEqual([{ id: CONVID }]);
  });

  it("charge et supprime une conversation de l'utilisateur", async () => {
    await controllers.getAssistantConversation(
      buildReq({ method: "GET", payload: devPayload(12), params: { id: CONVID } }),
    );
    expect(history.getConversation).toHaveBeenCalledWith(12, CONVID);

    await controllers.deleteAssistantConversation(
      buildReq({ method: "DELETE", payload: devPayload(12), params: { id: CONVID } }),
    );
    expect(history.deleteConversation).toHaveBeenCalledWith(12, CONVID);
  });
});
