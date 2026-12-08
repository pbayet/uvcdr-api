import { describe, it, expect, vi, beforeEach } from "vitest";

// Assistant Unisson de users-manager : outils en LECTURE SEULE (droits
// gestionnaire / non gestionnaire, résolution des noms, action d'ouverture
// de fiche), contrôleurs (accès Unisson + application USRMAN, historique) et
// validation du contexte de page.

const history = vi.hoisted(() => ({
  saveExchange: vi.fn(),
  listConversations: vi.fn(),
  getConversation: vi.fn(),
  deleteConversation: vi.fn(),
  purgeExpired: vi.fn(),
}));

vi.mock("../../../../core/utils/db.utils.js", () => ({ runQuery: vi.fn() }));
vi.mock("../../../../core/services/ai.history.service.js", () => ({
  createAiHistory: vi.fn(() => history),
}));
vi.mock("../../../../core/services/ai.agent.js", () => ({
  runAssistant: vi.fn(),
}));
vi.mock("../../../../modules/usersmanager/services.js", () => ({
  getUsers: vi.fn(),
  getUserById: vi.fn(),
  getUserByEmail: vi.fn(),
  getServicesAll: vi.fn(),
  getGroups: vi.fn(),
  getApplications: vi.fn(),
}));

const services = await import("../../../../modules/usersmanager/services.js");
const { runAssistant } = await import("../../../../core/services/ai.agent.js");
const { tools, resolveUser, describePage } = await import(
  "../../../../modules/usersmanager/assistant/tools.js"
);
const { buildUsersManagerUser, usersManagerAssistant } = await import(
  "../../../../modules/usersmanager/assistant/index.js"
);
const controllers = await import(
  "../../../../modules/usersmanager/assistant/controllers.js"
);
const v = await import("../../../../modules/usersmanager/validators.js");
const { clearAssistantAccessCache } = await import(
  "../../../../core/services/ai.access.js"
);

const tool = (name) => tools.find((t) => t.name === name);

/** Ligne sp_GetUsers_JSON (champs JSON en chaînes, NULL quand la liste est vide, comme la procédure). */
const jsonOrNull = (items) => (items.length ? JSON.stringify(items) : null);
const row = ({
  USRID,
  FSTNAM,
  LSTNAM,
  SRVID = 1,
  SRVNAM = "Informatique",
  POSID = 10,
  POSNAM = "Développeur",
  USRACTV = true,
  PERMISSIONS = [],
  GROUPS = [],
  SUBORDINATES = [],
}) => ({
  USRID,
  FSTNAM,
  LSTNAM,
  EMAIL: `${FSTNAM}.${LSTNAM}@union-vignerons.com`.toLowerCase(),
  PHNNUM: "0102030405",
  USRACTV,
  ISEXT: false,
  SERVICE: JSON.stringify({
    SRVID,
    SRVNAM,
    POSITIONS: JSON.stringify([{ POSID, POSNAM }]),
  }),
  PERMISSIONS: JSON.stringify(
    PERMISSIONS.map((p) => ({ ...p, PERMISSION: JSON.stringify(p.PERMISSION) })),
  ),
  GROUPS: jsonOrNull(GROUPS),
  SUBORDINATES: jsonOrNull(SUBORDINATES),
  MAILCOPIES: null,
});

const UNS = { APPID: 99, APPCOD: "UNS", APPNAM: "Unisson", ACTIVE: true };
const TCK = { APPID: 2, APPCOD: "TCK", APPNAM: "Ticketing", ACTIVE: true };

const USERS = [
  row({
    USRID: 1,
    FSTNAM: "Alice",
    LSTNAM: "Martin",
    PERMISSIONS: [
      { ...UNS, PERMISSION: { PRMNAM: "DEV", PRMLVL: 1, BYGRP: false } },
      { ...TCK, PERMISSION: { PRMNAM: "ADMIN", PRMLVL: 3, BYGRP: true } },
    ],
    GROUPS: [{ GRPID: 5, GRPNAM: "Informatique" }],
    SUBORDINATES: [{ SUBID: 2, SUBNAM: "Bob Durand", SUBLVL: 1 }],
  }),
  row({
    USRID: 2,
    FSTNAM: "Bob",
    LSTNAM: "Durand",
    PERMISSIONS: [{ ...TCK, PERMISSION: { PRMNAM: "USER", PRMLVL: 4, BYGRP: true } }],
    GROUPS: [{ GRPID: 5, GRPNAM: "Informatique" }],
  }),
  row({ USRID: 3, FSTNAM: "Bob", LSTNAM: "Leroy", SRVID: 2, SRVNAM: "Comptabilité", POSID: 20, POSNAM: "Comptable" }),
  row({ USRID: 4, FSTNAM: "Carla", LSTNAM: "Ancien", USRACTV: false }),
];

const managerPayload = { application: "USRMAN", permission: "ADMIN", permissionLevel: 3, data: { id: 1, FirstName: "Alice", LastName: "Martin" } };
const userPayload = { application: "USRMAN", permission: "USER", permissionLevel: 4, data: { id: 2, FirstName: "Bob", LastName: "Durand" } };

const manager = () => buildUsersManagerUser(managerPayload);
const simpleUser = () => buildUsersManagerUser(userPayload);
const ctx = (user) => ({ user, addAction: vi.fn(), messages: [] });

beforeEach(() => {
  vi.clearAllMocks();
  clearAssistantAccessCache();
  process.env.MODIFY_PERMS = "DEV,SUPERADMIN,ADMIN";
  services.getUsers.mockResolvedValue(USERS);
  services.getServicesAll.mockResolvedValue([
    { SRVID: 1, SRVCOD: "INF", SRVNAM: "Informatique", POSID: 10, POSNAM: "Développeur" },
    { SRVID: 2, SRVCOD: "CPT", SRVNAM: "Comptabilité", POSID: 20, POSNAM: "Comptable" },
  ]);
  services.getGroups.mockResolvedValue([
    { GRPID: 5, GRPNAM: "Informatique", GRPACTV: 1, GRPBAS: 0, APPID: 2, APPCOD: "TCK", APPNAM: "Ticketing", APPACTV: 1, PRMID: 3, PRMNAM: "ADMIN", PRMLVL: 3 },
  ]);
  services.getApplications.mockResolvedValue([
    { ...TCK, APPTYP: "APPLICATION", MNTCE: 0 },
    { ...UNS, APPTYP: "SERVICE", MNTCE: 0 },
  ]);
  services.getUserById.mockResolvedValue([USERS[0]]);
  services.getUserByEmail.mockResolvedValue([USERS[0]]);
});

describe("usersmanager/unisson :: outils en lecture seule", () => {
  it("n'expose aucun outil d'écriture", () => {
    const names = tools.map((t) => t.name);
    expect(names).toEqual([
      "rechercher_utilisateurs",
      "lire_utilisateur",
      "utilisateurs_application",
      "lire_service",
      "lire_groupe",
      "lire_application",
      "ouvrir_fiche",
    ]);
    expect(names.some((n) => /creer|modifier|supprimer|desactiver|ajouter/.test(n))).toBe(false);
  });

  it("réserve les outils d'administration aux gestionnaires (canUse et à l'exécution)", async () => {
    for (const name of ["utilisateurs_application", "lire_service", "lire_groupe", "lire_application"]) {
      expect(tool(name).canUse(manager())).toBe(true);
      expect(tool(name).canUse(simpleUser())).toBe(false);
    }
    const res = await tool("lire_groupe").run({}, ctx(simpleUser()));
    expect(res.autorise).toBe(false);
    expect(services.getGroups).not.toHaveBeenCalled();
  });

  it("annuaire : un non-gestionnaire ne voit ni les inactifs ni le statut", async () => {
    const res = await tool("rechercher_utilisateurs").run(
      { recherche: "informatique", inclure_inactifs: true },
      ctx(simpleUser()),
    );
    expect(res.personnes.map((p) => p.nom)).toEqual(["Alice Martin", "Bob Durand"]);
    expect(res.personnes[0]).not.toHaveProperty("actif");
  });

  it("filtre les membres d'un service", async () => {
    const res = await tool("rechercher_utilisateurs").run({ service: "compta" }, ctx(manager()));
    expect(res.personnes.map((p) => p.nom)).toEqual(["Bob Leroy"]);
  });

  it("fiche d'un autre utilisateur : coordonnées seulement pour un non-gestionnaire", async () => {
    const res = await tool("lire_utilisateur").run({ utilisateur: "Alice Martin" }, ctx(simpleUser()));
    expect(res.nom).toBe("Alice Martin");
    expect(res.collaborateurs_directs).toEqual(["Bob Durand"]);
    expect(res).not.toHaveProperty("droits");
    expect(res).not.toHaveProperty("groupes");
  });

  it("sa propre fiche : droits, groupes et responsable", async () => {
    const res = await tool("lire_utilisateur").run({}, ctx(simpleUser()));
    expect(res).toMatchObject({
      nom: "Bob Durand",
      c_est_toi: true,
      responsable: ["Alice Martin"],
      groupes: ["Informatique"],
      droits: [{ application: "Ticketing", niveau: "USER", via: "groupe" }],
    });
  });

  it("gestionnaire : droits complets d'un autre utilisateur", async () => {
    const res = await tool("lire_utilisateur").run({ utilisateur: "alice" }, ctx(manager()));
    expect(res.droits.map((d) => `${d.code}:${d.niveau}:${d.via}`)).toEqual([
      "TCK:ADMIN:groupe",
      "UNS:DEV:permission directe",
    ]);
  });

  it("nom ambigu : renvoie les candidats au lieu de choisir", () => {
    const users = USERS.map((r) => ({ ...r, USRID: r.USRID }));
    const res = resolveUser("Bob", users);
    expect(res.erreur.ambigu).toBe(true);
    expect(res.erreur.candidats).toHaveLength(2);
  });

  it("utilisateurs_application : qui a accès, par niveau", async () => {
    const res = await tool("utilisateurs_application").run({ application: "tck" }, ctx(manager()));
    expect(res.personnes.map((p) => `${p.nom}:${p.niveau}`)).toEqual([
      "Alice Martin:ADMIN",
      "Bob Durand:USER",
    ]);
  });

  it("lire_application : type service et groupes donnant accès", async () => {
    const uns = await tool("lire_application").run({ application: "Unisson" }, ctx(manager()));
    expect(uns.type).toBe("service");
    const tck = await tool("lire_application").run({ application: "Ticketing" }, ctx(manager()));
    expect(tck.groupes_donnant_acces).toEqual([{ groupe: "Informatique", niveau: "ADMIN" }]);
    expect(tck.personnes_par_niveau).toEqual([
      { niveau: "ADMIN", personnes: 1 },
      { niveau: "USER", personnes: 1 },
    ]);
  });

  it("lire_service : postes et personnes", async () => {
    const res = await tool("lire_service").run({ service: "INF" }, ctx(manager()));
    expect(res.postes).toEqual([
      { poste: "Développeur", personnes: ["Alice Martin", "Bob Durand"] },
    ]);
  });

  it("ouvrir_fiche : action d'interface, limitée à sa fiche pour un non-gestionnaire", async () => {
    const c = ctx(simpleUser());
    const refused = await tool("ouvrir_fiche").run({ type: "utilisateur", cible: "Alice Martin" }, c);
    expect(refused.ouvert).toBe(false);
    const groupRefused = await tool("ouvrir_fiche").run({ type: "groupe", cible: "Informatique" }, c);
    expect(groupRefused.autorise).toBe(false);
    expect(c.addAction).not.toHaveBeenCalled();

    await tool("ouvrir_fiche").run({ type: "utilisateur" }, c);
    expect(c.addAction).toHaveBeenCalledWith({ type: "OPEN_PAGE", PAGE: "utilisateur", ID: 2 });

    const m = ctx(manager());
    await tool("ouvrir_fiche").run({ type: "application", cible: "Ticketing" }, m);
    expect(m.addAction).toHaveBeenCalledWith({ type: "OPEN_PAGE", PAGE: "application", ID: 2 });
  });

  it("fiche ouverte : rechargée avec les droits de l'utilisateur", async () => {
    expect(await describePage({ type: "utilisateur", id: 1 }, simpleUser())).toBeNull();
    expect(await describePage({ type: "groupe", id: 5 }, simpleUser())).toBeNull();
    expect(await describePage({ type: "groupe", id: 5 }, manager())).toContain("Informatique");
  });

  it("prompt système : rappelle la lecture seule et le rôle", async () => {
    expect(usersManagerAssistant.systemPrompt).toContain("LECTURE SEULE");
    const context = await usersManagerAssistant.buildContext({ user: simpleUser(), pageContext: {} });
    expect(context).toContain("n'est pas gestionnaire");
    // Rien de variable dans le prompt fixe (cache du modèle).
    expect(usersManagerAssistant.systemPrompt).not.toContain("## Contexte");
  });
});

describe("usersmanager/unisson :: validation", () => {
  const base = { conversationId: "3f2b8c1e-9d4a-4e6b-8f1a-2c3d4e5f6a7b", message: "Qui a accès au Ticketing ?" };

  it("accepte une fiche ouverte (type + identifiant)", () => {
    expect(v.assistantChatSchema.parse({ ...base, pageContext: { type: "groupe", id: "5" } }).pageContext).toEqual({ type: "groupe", id: 5 });
  });

  it("ignore un contexte incomplet et refuse un type inconnu", () => {
    expect(v.assistantChatSchema.parse({ ...base, pageContext: { type: "groupe" } }).pageContext).toEqual({});
    expect(() => v.assistantChatSchema.parse({ ...base, pageContext: { type: "ticket", id: 1 } })).toThrow();
  });
});

describe("usersmanager/unisson :: contrôleurs", () => {
  const req = (payload, body = {}, params = {}) => ({ method: "POST", payload, body, params, query: {}, headers: {} });
  const body = { conversationId: "3f2b8c1e-9d4a-4e6b-8f1a-2c3d4e5f6a7b", message: "Bonjour" };

  it("refuse un jeton d'une autre application", async () => {
    await expect(
      controllers.postAssistantChat(req({ ...managerPayload, application: "TCK" }, body)),
    ).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
    expect(await controllers.getAssistantAccess(req({ ...managerPayload, application: "TCK" }))).toEqual({ ACCESS: null });
  });

  it("refuse sans droit Unisson", async () => {
    services.getUserById.mockResolvedValue([USERS[1]]);
    await expect(controllers.postAssistantChat(req(userPayload, body))).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
  });

  it("répond et enregistre l'échange dans l'historique USRMAN", async () => {
    runAssistant.mockResolvedValue({
      content: "Bonjour !",
      actions: [{ type: "OPEN_PAGE", PAGE: "groupe", ID: 5 }],
      rejected: [],
    });
    const res = await controllers.postAssistantChat(req(managerPayload, body));
    expect(res).toEqual({ REPLY: "Bonjour !", ACTIONS: [{ type: "OPEN_PAGE", PAGE: "groupe", ID: 5 }] });
    expect(runAssistant.mock.calls[0][0].module.name).toBe("usersmanager");
    expect(history.saveExchange).toHaveBeenCalledWith(
      expect.objectContaining({ USRID: 1, question: "Bonjour", reply: "Bonjour !" }),
    );
  });
});
