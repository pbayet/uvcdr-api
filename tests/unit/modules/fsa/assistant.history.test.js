import { describe, it, expect, vi, beforeEach } from "vitest";

// Contrôleurs de l'assistant FSA : validation des entrées, enregistrement
// de l'historique pour l'utilisateur du JWT, isolation entre utilisateurs
// et désactivation pendant une simulation d'utilisateur.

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
vi.mock("../../../../modules/fsa/assistant/index.js", () => ({
  fsaAssistant: { name: "fsa", tools: [], buildSystemPrompt: vi.fn() },
  buildFsaUser: vi.fn((payload) => ({ USRID: payload?.data?.id })),
}));
vi.mock("../../../../modules/fsa/services.js");
vi.mock("../../../../modules/usersmanager/services.js");
vi.mock("../../../../modules/dwhbi/services.js");
vi.mock("../../../../config/websocket/wsManager.js", () => ({
  broadcastToAll: vi.fn(),
}));
vi.mock("../../../../core/services/mail.service.js", () => ({
  sendTemplatedMail: vi.fn(),
  renderDetailGroups: vi.fn(() => ""),
  renderNoteList: vi.fn(() => ""),
  renderFolderList: vi.fn(() => ""),
  renderNoticeList: vi.fn(() => ""),
  resolveMailCopies: vi.fn(),
}));

const { runAssistant } = await import("../../../../core/services/ai.agent.js");
const controllers = await import("../../../../modules/fsa/controllers.js");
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
const { getHistoryOwner } = await import(
  "../../../../modules/fsa/assistant/history.js"
);

const CONVID = "3f2b8c1e-9d4a-4e6b-8f1a-2c3d4e5f6a7b";

const devPayload = (id = 12, extra = {}) => ({
  application: "FSA",
  permission: "DEV",
  data: { id, email: `user${id}@union-vignerons.com` },
  ...extra,
});
/** Jeton simulé (GET /auth/dev) : data.id = utilisateur simulé. */
const impersonatedPayload = () =>
  devPayload(77, { devToken: "true", devEmail: "dev@union-vignerons.com" });

function buildReq({ method = "POST", payload = devPayload(), body = {}, params = {}, query = {} } = {}) {
  return { method, payload, body, params, query, headers: {} };
}

const chatBody = (overrides = {}) => ({
  conversationId: CONVID,
  message: "Quel est le statut du dossier ?",
  history: [
    { role: "user", content: "Bonjour" },
    { role: "assistant", content: "Bonjour !" },
  ],
  instructions: "Réponds brièvement.",
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  clearAssistantAccessCache();
  usersServices.getUserById.mockResolvedValue([userRow()]);
  usersServices.getUserByEmail.mockResolvedValue([userRow()]);
  runAssistant.mockResolvedValue({ content: "Le dossier est validé.", actions: [] });
  history.saveExchange.mockResolvedValue(true);
});

describe("modules/fsa/assistant/history :: getHistoryOwner", () => {
  it("propriétaire = data.id du JWT", () => {
    expect(getHistoryOwner(devPayload(12))).toBe(12);
  });

  it("conservé quand un développeur se simule lui-même", () => {
    expect(
      getHistoryOwner(
        devPayload(12, { devToken: "true", devEmail: "USER12@union-vignerons.com" }),
      ),
    ).toBe(12);
  });

  it("désactivé pendant une simulation d'un autre utilisateur ou sans identifiant", () => {
    expect(getHistoryOwner(impersonatedPayload())).toBeNull();
    expect(getHistoryOwner({ data: {} })).toBeNull();
    expect(getHistoryOwner(null)).toBeNull();
  });
});

describe("modules/fsa/controllers :: postAssistantChat", () => {
  it("appelle le modèle avec l'historique, le message et les consignes de format", async () => {
    const signal = new AbortController().signal;
    const result = await controllers.postAssistantChat(
      buildReq({ body: chatBody({ pageContext: { ficheId: "A/B/C/1" } }) }),
      signal,
    );

    expect(result).toEqual({ REPLY: "Le dossier est validé.", ACTIONS: [] });
    expect(runAssistant).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          { role: "user", content: "Bonjour" },
          { role: "assistant", content: "Bonjour !" },
          { role: "user", content: "Quel est le statut du dossier ?" },
        ],
        instructions: "Réponds brièvement.",
        pageContext: { ficheId: "A/B/C/1" },
        signal,
      }),
    );
  });

  it("enregistre l'échange sous conversationId, pour l'utilisateur du JWT", async () => {
    await controllers.postAssistantChat(
      // USRID envoyé par le client : ignoré
      buildReq({ payload: devPayload(12), body: chatBody({ USRID: 99 }) }),
      new AbortController().signal,
    );

    expect(history.saveExchange).toHaveBeenCalledWith({
      conversationId: CONVID,
      USRID: 12,
      question: "Quel est le statut du dossier ?",
      reply: "Le dossier est validé.",
      askedAt: expect.any(Date),
    });
  });

  it("un échec d'enregistrement ne fait pas perdre la réponse", async () => {
    history.saveExchange.mockRejectedValue(new Error("DB down"));

    const result = await controllers.postAssistantChat(
      buildReq({ body: chatBody() }),
      new AbortController().signal,
    );

    expect(result.REPLY).toBe("Le dossier est validé.");
  });

  it("n'enregistre rien si le modèle échoue", async () => {
    runAssistant.mockRejectedValue(new Error("AI_UNAVAILABLE"));

    await expect(
      controllers.postAssistantChat(buildReq({ body: chatBody() }), new AbortController().signal),
    ).rejects.toThrow("AI_UNAVAILABLE");
    expect(history.saveExchange).not.toHaveBeenCalled();
  });

  it("n'enregistre rien pendant une simulation d'utilisateur", async () => {
    await controllers.postAssistantChat(
      buildReq({ payload: impersonatedPayload(), body: chatBody() }),
      new AbortController().signal,
    );
    expect(history.saveExchange).not.toHaveBeenCalled();
  });

  it("refuse un conversationId qui n'est pas un UUID", async () => {
    await expect(
      controllers.postAssistantChat(
        buildReq({ body: chatBody({ conversationId: "conv-123" }) }),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(runAssistant).not.toHaveBeenCalled();
  });

  it("refuse un message trop long ou un historique trop grand", async () => {
    const signal = new AbortController().signal;
    await expect(
      controllers.postAssistantChat(buildReq({ body: chatBody({ message: "x".repeat(8001) }) }), signal),
    ).rejects.toMatchObject({ name: "ZodError" });
    await expect(
      controllers.postAssistantChat(
        buildReq({
          body: chatBody({
            history: Array.from({ length: 41 }, () => ({ role: "user", content: "a" })),
          }),
        }),
        signal,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(runAssistant).not.toHaveBeenCalled();
  });

  it("réservé aux utilisateurs ayant un droit sur Unisson", async () => {
    usersServices.getUserById.mockResolvedValue([userRow(null)]);
    await expect(
      controllers.postAssistantChat(
        buildReq({ body: chatBody() }),
        new AbortController().signal,
      ),
    ).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
  });

  it("simulation d'utilisateur : c'est le droit Unisson du développeur qui compte", async () => {
    usersServices.getUserById.mockResolvedValue([userRow(null)]);
    await controllers.postAssistantChat(
      buildReq({ payload: impersonatedPayload(), body: chatBody() }),
      new AbortController().signal,
    );
    expect(usersServices.getUserByEmail).toHaveBeenCalledWith("dev@union-vignerons.com");
    expect(runAssistant).toHaveBeenCalled();
  });
});

describe("modules/fsa/controllers :: historique", () => {
  it("liste les conversations de l'utilisateur du JWT", async () => {
    history.listConversations.mockResolvedValue([{ id: CONVID, title: "T" }]);

    const list = await controllers.getAssistantConversations(
      buildReq({ method: "GET", payload: devPayload(12), query: { USRID: "99" } }),
    );

    expect(list).toEqual([{ id: CONVID, title: "T" }]);
    expect(history.listConversations).toHaveBeenCalledWith(12);
  });

  it("charge et supprime avec l'utilisateur du JWT et l'id de l'URL", async () => {
    history.getConversation.mockResolvedValue([]);
    history.deleteConversation.mockResolvedValue(true);

    await controllers.getAssistantConversation(
      buildReq({ method: "GET", payload: devPayload(12), params: { id: CONVID.toUpperCase() } }),
    );
    await controllers.deleteAssistantConversation(
      buildReq({ method: "DELETE", payload: devPayload(12), params: { id: CONVID } }),
    );

    expect(history.getConversation).toHaveBeenCalledWith(12, CONVID);
    expect(history.deleteConversation).toHaveBeenCalledWith(12, CONVID);
  });

  it("conversation d'un autre utilisateur : l'erreur 404 du service remonte", async () => {
    history.getConversation.mockRejectedValue(new Error("AI_CONVERSATION_NOT_FOUND"));

    await expect(
      controllers.getAssistantConversation(
        buildReq({ method: "GET", payload: devPayload(99), params: { id: CONVID } }),
      ),
    ).rejects.toThrow("AI_CONVERSATION_NOT_FOUND");
    expect(history.getConversation).toHaveBeenCalledWith(99, CONVID);
  });

  it("refuse un id qui n'est pas un UUID", async () => {
    await expect(
      controllers.getAssistantConversation(
        buildReq({ method: "GET", params: { id: "1 OR 1=1" } }),
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(history.getConversation).not.toHaveBeenCalled();
  });

  it("simulation d'utilisateur : liste vide, conversations introuvables", async () => {
    const payload = impersonatedPayload();

    await expect(
      controllers.getAssistantConversations(buildReq({ method: "GET", payload })),
    ).resolves.toEqual([]);
    await expect(
      controllers.getAssistantConversation(buildReq({ method: "GET", payload, params: { id: CONVID } })),
    ).rejects.toThrow("AI_CONVERSATION_NOT_FOUND");
    await expect(
      controllers.deleteAssistantConversation(buildReq({ method: "DELETE", payload, params: { id: CONVID } })),
    ).rejects.toThrow("AI_CONVERSATION_NOT_FOUND");
    expect(history.listConversations).not.toHaveBeenCalled();
    expect(history.getConversation).not.toHaveBeenCalled();
    expect(history.deleteConversation).not.toHaveBeenCalled();
  });

  it("purge planifiée : délègue au service", async () => {
    history.purgeExpired.mockResolvedValue(3);
    await expect(controllers.purgeAssistantHistory()).resolves.toBe(3);
  });
});
