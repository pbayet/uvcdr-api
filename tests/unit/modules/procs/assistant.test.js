import { describe, it, expect, vi, beforeEach } from "vitest";

// Assistant Unisson de Procédures : outils (droits transmis aux services,
// choix du texte, ouverture d'une fiche) et contrôleurs (accès, historique).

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
vi.mock("../../../../core/services/ai.agent.js", () => ({ runAssistant: vi.fn() }));
vi.mock("../../../../modules/procs/services.js", () => ({
  listProcedures: vi.fn(),
  getProcedure: vi.fn(),
  getVersionText: vi.fn(),
  getCategories: vi.fn(),
}));
vi.mock("../../../../modules/usersmanager/services.js");

const services = await import("../../../../modules/procs/services.js");
const usersServices = await import("../../../../modules/usersmanager/services.js");
const { runAssistant } = await import("../../../../core/services/ai.agent.js");
const { clearAssistantAccessCache } = await import("../../../../core/services/ai.access.js");
const t = await import("../../../../modules/procs/assistant/tools.js");
const { buildContext } = await import("../../../../modules/procs/assistant/index.js");
const controllers = await import("../../../../modules/procs/assistant/controllers.js");

const tool = (name) => t.tools.find((x) => x.name === name);
const user = { ctx: { USRID: 12, ISEDITOR: false, USRNAM: "Jean Test" }, POSITION: null };

const row = (PRCID, extra = {}) => ({
  PRCID,
  REFCODE: `PROC-QUA-00${PRCID}`,
  TITLE: `Procédure ${PRCID}`,
  STATUS: "PUBLISHED",
  CATID: 2,
  CATNAME: "Qualité",
  CURVERID: 100 + PRCID,
  VERNUM: 1,
  SCORE: 10,
  ...extra,
});

beforeEach(() => {
  vi.resetAllMocks();
  clearAssistantAccessCache();
});

describe("searchTerms", () => {
  it.each([
    ["Comment nettoyer les cuves ?", ["nettoyer", "cuve"]],
    ['"bon de livraison" palette', ["bon de livraison", "palette"]],
    ["PROC-QUA-001", ["PROC-QUA-001"]],
    ["la procédure", []],
    [undefined, []],
  ])("%s", (text, expected) => expect(t.searchTerms(text)).toEqual(expected));
});

describe("selectText", () => {
  it("court : texte entier", () => {
    expect(t.selectText("a  b\n\n\nc")).toEqual({ text: "a b\nc", scope: "complet" });
  });

  it("long : passage contenant les mots cherchés, accents ignorés", () => {
    const long = `${"x ".repeat(6000)}Température de rinçage : 60 degrés. ${"y ".repeat(6000)}`;
    const { text, scope } = t.selectText(long, ["temperature"]);
    expect(scope).toBe("passages");
    expect(text).toContain("60 degrés");
    expect(text.length).toBeLessThanOrEqual(t.MAX_TEXT_CHARS + 50);
  });

  it("long sans mot trouvé : le début", () => {
    expect(t.selectText("x ".repeat(6000), ["absent"]).scope).toBe("debut");
  });
});

describe("rechercher_procedures", () => {
  it("transmet les droits de l'utilisateur et ne montre pas le statut au lecteur", async () => {
    services.listProcedures.mockResolvedValue([row(1)]);
    const result = await tool("rechercher_procedures").run({ texte: "les cuves" }, { user });
    expect(services.listProcedures).toHaveBeenCalledWith(user.ctx, { SEARCH: "cuve" });
    expect(result.procedures[0]).toMatchObject({ reference: "PROC-QUA-001", categorie: "Qualité" });
    expect(result.procedures[0].statut).toBeUndefined();
  });

  it("aucun document avec tous les mots : ceux qui en contiennent le plus, signalés", async () => {
    services.listProcedures.mockImplementation(async (_ctx, { SEARCH }) =>
      ({ nettoyer: [row(1), row(2)], cuve: [row(2)] })[SEARCH] ?? [],
    );
    const result = await tool("rechercher_procedures").run({ texte: "nettoyer cuve" }, { user });
    expect(result.procedures.map((p) => p.reference)).toEqual(["PROC-QUA-002", "PROC-QUA-001"]);
    expect(result.remarque).toBeTruthy();
  });

  it("catégorie inconnue : propose celles qui existent, sans chercher", async () => {
    services.getCategories.mockResolvedValue([{ CATID: 2, NAME: "Qualité" }]);
    const result = await tool("rechercher_procedures").run({ categorie: "Chai" }, { user });
    expect(result).toMatchObject({ trouve: false, categories: ["Qualité"] });
    expect(services.listProcedures).not.toHaveBeenCalled();
  });

  it("catégorie retrouvée sans accent", async () => {
    services.getCategories.mockResolvedValue([{ CATID: 2, NAME: "Qualité" }]);
    services.listProcedures.mockResolvedValue([]);
    await tool("rechercher_procedures").run({ categorie: "qualite" }, { user });
    expect(services.listProcedures).toHaveBeenCalledWith(user.ctx, { CATID: 2 });
  });
});

describe("lire_procedure", () => {
  it("référence exacte seulement (pas une procédure voisine)", async () => {
    services.listProcedures.mockResolvedValue([row(1, { REFCODE: "PROC-QUA-0010" })]);
    const result = await tool("lire_procedure").run({ reference: "PROC-QUA-001" }, { user });
    expect(result.trouve).toBe(false);
    expect(services.getVersionText).not.toHaveBeenCalled();
  });

  it("renvoie le texte de la version en vigueur", async () => {
    services.listProcedures.mockResolvedValue([row(1)]);
    services.getVersionText.mockResolvedValue({ CONTENTTEXT: "Rincer la cuve." });
    const result = await tool("lire_procedure").run({ reference: "proc-qua-001" }, { user });
    expect(services.getVersionText).toHaveBeenCalledWith(101);
    expect(result).toMatchObject({ reference: "PROC-QUA-001", texte_du_document: "Rincer la cuve." });
    expect(result.remarque).toBeUndefined();
  });

  it("document sans texte : le signale", async () => {
    services.listProcedures.mockResolvedValue([row(1)]);
    services.getVersionText.mockResolvedValue({ CONTENTTEXT: null });
    const result = await tool("lire_procedure").run({ reference: "PROC-QUA-001" }, { user });
    expect(result.remarque).toContain("pas disponible");
  });
});

describe("ouvrir_procedure", () => {
  const messages = (question) => [
    { role: "assistant", content: "1. **PROC-QUA-001**\n2. PROC-QUA-002\n3. #7" },
    { role: "user", content: question },
  ];
  const open = async (args, question) => {
    const addAction = vi.fn();
    const result = await tool("ouvrir_procedure").run(args, {
      user,
      addAction,
      messages: messages(question),
    });
    return { addAction, result };
  };

  it("la place écrite par l'utilisateur prime sur la référence du modèle", async () => {
    services.listProcedures.mockResolvedValue([row(1), row(2)]);
    const { addAction } = await open({ reference: "PROC-QUA-001" }, "ouvre la 2e");
    expect(addAction).toHaveBeenCalledWith({ type: "OPEN_PROCEDURE", PRCID: 2 });
  });

  it("« la dernière », fiche sans référence", async () => {
    services.getProcedure.mockResolvedValue(row(7, { REFCODE: null }));
    const { addAction } = await open({ position: -1 }, "ouvre la dernière");
    expect(services.getProcedure).toHaveBeenCalledWith(user.ctx, 7);
    expect(addAction).toHaveBeenCalledWith({ type: "OPEN_PROCEDURE", PRCID: 7 });
  });

  it("titre à la place de la référence : ouvert s'il désigne une seule procédure", async () => {
    services.listProcedures.mockResolvedValue([row(1, { TITLE: "Nettoyage des cuves" }), row(2)]);
    const one = await open({ reference: "nettoyage des cuves" }, "ouvre le nettoyage des cuves");
    expect(one.addAction).toHaveBeenCalledWith({ type: "OPEN_PROCEDURE", PRCID: 1 });

    const several = await open({ reference: "nettoyage" }, "ouvre le nettoyage");
    expect(several.addAction).not.toHaveBeenCalled();
    expect(several.result.procedures).toHaveLength(2);
  });

  it("procédure non visible ou place inexistante : rien n'est ouvert", async () => {
    services.listProcedures.mockResolvedValue([]);
    expect((await open({ reference: "PROC-QUA-009" }, "ouvre-la")).addAction).not.toHaveBeenCalled();
    expect((await open({ position: 5 }, "ouvre la 5e")).addAction).not.toHaveBeenCalled();
  });
});

describe("buildContext", () => {
  it("procédure ouverte rechargée avec les droits de l'utilisateur", async () => {
    services.getProcedure.mockResolvedValue(row(1));
    const text = await buildContext({ user, pageContext: { prcid: 1 } });
    expect(services.getProcedure).toHaveBeenCalledWith(user.ctx, 1);
    expect(text).toContain("PROC-QUA-001");
    expect(text).toContain("lecteur");
  });
});

describe("contrôleurs", () => {
  const CONVID = "3f2b8c1e-9d4a-4e6b-8f1a-2c3d4e5f6a7b";
  const userRow = (level) => ({
    USRID: 12,
    USRACTV: true,
    PERMISSIONS: JSON.stringify(
      level ? [{ APPID: 99, APPCOD: "UNS", ACTIVE: true, PERMISSION: JSON.stringify(level) }] : [],
    ),
  });
  const req = ({ method = "POST", body = {}, params = {}, payload = {} } = {}) => ({
    method,
    body,
    params,
    query: {},
    headers: {},
    payload: {
      application: "PROCS",
      permission: "USER",
      data: { id: 12, email: "user12@union-vignerons.com" },
      ...payload,
    },
  });
  const chat = { conversationId: CONVID, message: "Bonjour", pageContext: { prcid: 7 } };
  const simulated = {
    data: { id: 77, email: "autre@union-vignerons.com" },
    devToken: "true",
    devEmail: "dev@union-vignerons.com",
  };

  beforeEach(() => {
    const allowed = [userRow({ PRMNAM: "USER", PRMLVL: 4 })];
    usersServices.getUserById.mockResolvedValue(allowed);
    usersServices.getUserByEmail.mockResolvedValue(allowed);
    runAssistant.mockResolvedValue({ content: "Bonjour !", actions: [] });
  });

  it("répond et enregistre l'échange pour l'utilisateur du JWT", async () => {
    const result = await controllers.postAssistantChat(req({ body: { ...chat, USRID: 99 } }));
    expect(result).toEqual({ REPLY: "Bonjour !", ACTIONS: [] });
    expect(runAssistant.mock.calls[0][0]).toMatchObject({
      user: { ctx: { USRID: 12, ISEDITOR: false } },
      pageContext: { prcid: 7 },
    });
    expect(history.saveExchange).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONVID, USRID: 12, reply: "Bonjour !" }),
    );
  });

  it("un échec d'enregistrement ne fait pas perdre la réponse", async () => {
    history.saveExchange.mockRejectedValue(new Error("DB down"));
    expect((await controllers.postAssistantChat(req({ body: chat }))).REPLY).toBe("Bonjour !");
  });

  it("refusé sans droit Unisson, ou avec le jeton d'une autre application", async () => {
    await expect(
      controllers.postAssistantChat(req({ body: chat, payload: { application: "FSA" } })),
    ).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
    usersServices.getUserById.mockResolvedValue([userRow(null)]);
    await expect(controllers.postAssistantChat(req({ body: chat }))).rejects.toThrow(
      "ACCESS_DENIED_WO_LOGOUT",
    );
    expect(await controllers.getAssistantAccess(req({ method: "GET" }))).toEqual({ ACCESS: null });
    expect(runAssistant).not.toHaveBeenCalled();
  });

  it("simulation d'un autre utilisateur : ni enregistrement, ni historique", async () => {
    await controllers.postAssistantChat(req({ body: chat, payload: simulated }));
    expect(history.saveExchange).not.toHaveBeenCalled();
    const get = { method: "GET", payload: simulated, params: { id: CONVID } };
    expect(await controllers.getAssistantConversations(req(get))).toEqual([]);
    await expect(controllers.getAssistantConversation(req(get))).rejects.toThrow(
      "AI_CONVERSATION_NOT_FOUND",
    );
  });

  it("charge et supprime avec l'utilisateur du JWT ; identifiant vérifié", async () => {
    await controllers.getAssistantConversation(req({ method: "GET", params: { id: CONVID } }));
    await controllers.deleteAssistantConversation(req({ method: "DELETE", params: { id: CONVID } }));
    expect(history.getConversation).toHaveBeenCalledWith(12, CONVID);
    expect(history.deleteConversation).toHaveBeenCalledWith(12, CONVID);
    await expect(
      controllers.getAssistantConversation(req({ method: "GET", params: { id: "1 OR 1=1" } })),
    ).rejects.toMatchObject({ name: "ZodError" });
  });
});
