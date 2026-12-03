import { describe, it, expect, vi, beforeEach } from "vitest";

// Outils de modification de l'assistant Ticketing : droits (identiques au
// formulaire de ticket), valeurs limitées aux référentiels existants (rien
// n'est inventé), confirmation de la modification et gestion des tâches.

vi.mock("../../../../modules/ticketing/services.js");
vi.mock("../../../../modules/ticketing/controllers.js", () => ({
  createTicketAs: vi.fn(),
  updateTicketAs: vi.fn(),
  createTodoAs: vi.fn(),
  updateTodoAs: vi.fn(),
}));
vi.mock("../../../../modules/usersmanager/services.js", () => ({ getUsers: vi.fn() }));
vi.mock("../../../../modules/usersmanager/utils.js", () => ({
  formatUsers: (rows) => rows,
}));
vi.mock("../../../../core/utils/request.utils.js", () => ({
  getCachedResult: (_key, fetcher) => fetcher(),
}));

const services = await import("../../../../modules/ticketing/services.js");
const usersServices = await import("../../../../modules/usersmanager/services.js");
const { updateTicketAs, createTodoAs, updateTodoAs, createTicketAs } = await import(
  "../../../../modules/ticketing/controllers.js"
);
const { editTools, editableFields, isConfirmedModification } = await import(
  "../../../../modules/ticketing/assistant/editTools.js"
);
const { tools } = await import("../../../../modules/ticketing/assistant/tools.js");
const { resolveCategoryPath } = await import(
  "../../../../modules/ticketing/assistant/references.js"
);

const tool = (name) => [...tools, ...editTools].find((t) => t.name === name);

const STATUSES = [
  { STSID: 1, CODE: "NEW", NAME: "Nouveau", LVLVAL: 1 },
  { STSID: 2, CODE: "INPR", NAME: "En cours", LVLVAL: 2 },
];

const CATEGORY_ROWS = [
  { CATID: 1, CATNAM: "Matériel", SC1ID: 11, SC1NAM: "Imprimante", SC2ID: 111, SC2NAM: "Bourrage" },
  { CATID: 1, CATNAM: "Matériel", SC1ID: 11, SC1NAM: "Imprimante", SC2ID: 112, SC2NAM: "Toner" },
  { CATID: 1, CATNAM: "Matériel", SC1ID: 12, SC1NAM: "Écran" },
  { CATID: 2, CATNAM: "Logiciel", SC1ID: 21, SC1NAM: "Messagerie" },
];

const USERS = [
  { USRID: 5, FSTNAM: "Jean", LSTNAM: "Dupont", EMAIL: "j.dupont@x.fr", USRACTV: true },
  { USRID: 6, FSTNAM: "Marie", LSTNAM: "Curie", EMAIL: "m.curie@x.fr", USRACTV: true },
  { USRID: 7, FSTNAM: "Paul", LSTNAM: "Martin", EMAIL: "p.martin@x.fr", USRACTV: true },
  { USRID: 8, FSTNAM: "Paul", LSTNAM: "Durand", EMAIL: "p.durand@x.fr", USRACTV: true },
  { USRID: 9, FSTNAM: "Ancien", LSTNAM: "Salarié", EMAIL: "a.s@x.fr", USRACTV: false },
];

const ticketRow = (extra = {}) => ({
  TCKID: 10,
  TCKCOD: "INF/000123/00001",
  TITLE: "Imprimante en panne",
  CREUSR: 5,
  USRNAM: "Jean Dupont",
  SRVID: 1,
  SRVNAM: "Informatique",
  STSID: 2,
  STSNAM: "En cours",
  STSCOD: "INPR",
  MYSRV: 1,
  MYPRIMARYSRV: 1,
  DLTD: 0,
  CLSDAT: null,
  CREDAT: new Date("2026-11-01T10:00:00Z"),
  ...extra,
});

function mockReferences() {
  services.getStatuses.mockResolvedValue(STATUSES);
  services.getPriorities.mockResolvedValue([
    { PRIID: 1, CODE: "LOW", NAME: "Basse", LVLVAL: 1 },
    { PRIID: 2, CODE: "HIGH", NAME: "Haute", LVLVAL: 2 },
  ]);
  services.getServices.mockResolvedValue([
    { SRVID: 1, NAME: "Informatique", ACTIVE: 1, ASGID: 1, USRID: 7, USRNAM: "Paul Martin" },
    { SRVID: 2, NAME: "Maintenance", ACTIVE: 1, ASGID: 2, USRID: 8, USRNAM: "Paul Durand" },
  ]);
  services.getCategoriesByUserServices.mockResolvedValue(CATEGORY_ROWS);
  services.getUserProjects.mockResolvedValue([
    { PRJID: 1, NAME: "Migration ERP", ACTIVE: 1, SRVIDS: "1,3" },
    { PRJID: 2, NAME: "Nouveau site", ACTIVE: 1, SRVIDS: "2" },
  ]);
  services.getTickets.mockResolvedValue([]);
  services.getTodosByTicket.mockResolvedValue([]);
  usersServices.getUsers.mockResolvedValue(USERS);
}

const newUser = (USRID = 7) => ({ USRID, cache: new Map() });
const run = (name, args, { user = newUser(), messages = [] } = {}) =>
  tool(name).run(args, { user, messages, addAction: vi.fn() });

const confirmWith = (reply) => [
  { role: "assistant", content: reply },
  { role: "user", content: "oui" },
];

beforeEach(() => {
  vi.clearAllMocks();
  mockReferences();
});

describe("assistant ticketing :: editableFields (droits du formulaire)", () => {
  const t = (extra) => ({ CREUSR: 5, STS: { CODE: "INPR" }, ...extra });

  it("service principal : tout, catégorie et service compris", () => {
    const r = editableFields(t({ MYSRV: true, MYPRIMARYSRV: true }), 7);
    expect(r.fields).toEqual(expect.arrayContaining(["categorie", "service", "priorite", "projets", "en_copie", "demandeur"]));
    expect(r.tasks).toBe(true);
  });

  it("service associé : ni catégorie ni service principal", () => {
    const r = editableFields(t({ MYSRV: true, MYPRIMARYSRV: false }), 7);
    expect(r.fields).not.toContain("categorie");
    expect(r.fields).not.toContain("service");
    expect(r.fields).toContain("priorite");
  });

  it("demandeur d'un ticket Nouveau : demandeur, service, copie", () => {
    const r = editableFields(t({ STS: { CODE: "NEW" } }), 5);
    expect(r.fields).toEqual(["demandeur", "service", "en_copie"]);
    expect(r.tasks).toBe(false);
  });

  it("demandeur d'un ticket pris en charge, ou tiers : rien", () => {
    expect(editableFields(t(), 5).fields).toEqual([]);
    expect(editableFields(t({ STS: { CODE: "NEW" } }), 99).fields).toEqual([]);
  });

  it("ticket supprimé ou clôturé définitivement : rien", () => {
    expect(editableFields(t({ MYSRV: true, DLTD: true }), 7).fields).toEqual([]);
    expect(editableFields(t({ MYSRV: true, CLSDAT: "2026-10-01" }), 7).fields).toEqual([]);
  });
});

describe("assistant ticketing :: resolveCategoryPath (catégories existantes seulement)", () => {
  const tree = [
    { id: 1, name: "Matériel", children: [
      { id: 11, name: "Imprimante", children: [{ id: 111, name: "Bourrage", children: [] }] },
      { id: 12, name: "Écran", children: [] },
    ] },
  ];

  it("chemin existant (accents et casse ignorés)", () => {
    expect(resolveCategoryPath(["materiel", "ecran"], tree)).toEqual({
      ids: [1, 12],
      names: ["Matériel", "Écran"],
    });
  });

  it("catégorie inexistante : refus avec les choix possibles", () => {
    const r = resolveCategoryPath(["Réseau"], tree);
    expect(r.erreur).toMatch(/n'est pas une catégorie existante/);
    expect(r.choix).toEqual(["Matériel"]);
  });

  it("sous-catégorie qui n'est pas sous la catégorie : refus", () => {
    expect(resolveCategoryPath(["Matériel", "Messagerie"], tree).erreur).toBeTruthy();
  });

  it("catégorie seule alors qu'elle a des sous-catégories : à préciser", () => {
    const r = resolveCategoryPath(["Matériel"], tree);
    expect(r.a_preciser).toBe(true);
    expect(r.choix).toEqual(["Imprimante", "Écran"]);
  });
});

describe("assistant ticketing :: modifier_ticket", () => {
  it("premier appel : récapitulatif, rien n'est modifié", async () => {
    services.getTicket.mockResolvedValue([ticketRow()]);
    const r = await run("modifier_ticket", {
      numero: "INF/000123/00001",
      categorie: "Matériel",
      sous_categorie_1: "Imprimante",
      sous_categorie_2: "Toner",
      priorite: "haute",
      ajouter_en_copie: ["Marie Curie"],
    });
    expect(r.a_confirmer).toBe(true);
    expect(r.texte_a_afficher).toContain("Catégorie : aucune → Matériel > Imprimante > Toner");
    expect(r.texte_a_afficher).toContain("Priorité : aucune → Haute");
    expect(r.texte_a_afficher).toContain("Ajout en copie : Marie Curie");
    expect(updateTicketAs).not.toHaveBeenCalled();
  });

  it("après « oui » sur le récapitulatif : modification via updateTicketAs", async () => {
    services.getTicket.mockResolvedValue([ticketRow()]);
    const args = {
      numero: "INF/000123/00001",
      categorie: "Matériel",
      sous_categorie_1: "Imprimante",
      sous_categorie_2: "Toner",
      ajouter_en_copie: ["Marie Curie"],
      ajouter_projets: ["ERP"],
    };
    const first = await run("modifier_ticket", args);
    const r = await run("modifier_ticket", args, {
      messages: confirmWith(first.texte_a_afficher),
    });
    expect(r.modifie).toBe(true);
    expect(updateTicketAs).toHaveBeenCalledWith(
      expect.objectContaining({
        TCKNUM: "INF/000123/00001",
        CATID: 1,
        SC1ID: 11,
        SC2ID: 112,
        SC3ID: null,
        CCUSRIDS: [6],
        PRJIDS: [1],
      }),
      7,
    );
  });

  it("« oui » à un AUTRE récapitulatif : pas de modification", async () => {
    services.getTicket.mockResolvedValue([ticketRow()]);
    const r = await run(
      "modifier_ticket",
      { numero: "INF/000123/00001", priorite: "Basse" },
      { messages: confirmWith("Je vais modifier le ticket INF/000123/00001 :\n- Priorité : aucune → Haute") },
    );
    expect(r.a_confirmer).toBe(true);
    expect(updateTicketAs).not.toHaveBeenCalled();
  });

  it("catégorie inventée : refus avec les catégories existantes", async () => {
    services.getTicket.mockResolvedValue([ticketRow()]);
    const r = await run("modifier_ticket", { numero: "INF/000123/00001", categorie: "Réseau" });
    expect(r.modifie).toBe(false);
    expect(r.choix_possibles).toEqual(["Matériel", "Logiciel"]);
  });

  it("personne ambiguë ou inactive : refus, rien n'est choisi", async () => {
    services.getTicket.mockResolvedValue([ticketRow()]);
    const ambiguous = await run("modifier_ticket", {
      numero: "INF/000123/00001",
      ajouter_en_copie: ["Paul"],
    });
    expect(ambiguous.personnes_possibles).toEqual(["Paul Martin", "Paul Durand"]);
    const inactive = await run("modifier_ticket", {
      numero: "INF/000123/00001",
      demandeur: "Ancien Salarié",
    });
    expect(inactive.modifie).toBe(false);
    expect(inactive.message).toMatch(/introuvable/);
  });

  it("projet non lié au service du ticket : refus", async () => {
    services.getTicket.mockResolvedValue([ticketRow()]);
    const r = await run("modifier_ticket", {
      numero: "INF/000123/00001",
      ajouter_projets: ["Nouveau site"],
    });
    expect(r.modifie).toBe(false);
    expect(r.possibles).toEqual(["Migration ERP"]);
  });

  it("service associé : catégorie refusée (réservée au service principal)", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYPRIMARYSRV: 0 })]);
    const r = await run("modifier_ticket", {
      numero: "INF/000123/00001",
      categorie: "Logiciel",
      sous_categorie_1: "Messagerie",
    });
    expect(r).toMatchObject({ modifie: false, non_autorise: true });
    expect(updateTicketAs).not.toHaveBeenCalled();
  });

  it("nouveau demandeur déjà en copie : retiré de la copie", async () => {
    services.getTicket.mockResolvedValue([
      ticketRow({ CCID: 1, CCUSRID: 6, CCUSRNAM: "Marie Curie" }),
    ]);
    const args = { numero: "INF/000123/00001", demandeur: "Marie Curie" };
    const first = await run("modifier_ticket", args);
    expect(first.texte_a_afficher).toContain("Demandeur : Jean Dupont → Marie Curie");
    expect(first.texte_a_afficher).toContain("Retrait de la copie : Marie Curie");
    await run("modifier_ticket", args, { messages: confirmWith(first.texte_a_afficher) });
    expect(updateTicketAs).toHaveBeenCalledWith(
      expect.objectContaining({ USRID: 6, CCUSRIDS: [] }),
      7,
    );
  });

  it("changement de service : réassigné au premier membre, SRVCHD", async () => {
    services.getTicket.mockResolvedValue([ticketRow()]);
    const args = { numero: "INF/000123/00001", service: "maintenance" };
    const first = await run("modifier_ticket", args);
    await run("modifier_ticket", args, { messages: confirmWith(first.texte_a_afficher) });
    expect(updateTicketAs).toHaveBeenCalledWith(
      expect.objectContaining({ SRVID: 2, SRVCHD: true, ASGUSR: 8 }),
      7,
    );
  });

  it("valeurs déjà en place : rien à changer", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ PRIID: 2, PRINAM: "Haute" })]);
    const r = await run("modifier_ticket", { numero: "INF/000123/00001", priorite: "Haute" });
    expect(r.rien_a_changer).toBe(true);
  });
});

describe("assistant ticketing :: isConfirmedModification", () => {
  const lines = ["Priorité : aucune → Haute"];
  it("approbation + numéro + changements montrés → confirmé", () => {
    expect(
      isConfirmedModification(
        confirmWith("Je vais modifier le ticket **INF/000123/00001** :\n- **Priorité** : aucune → Haute"),
        "INF/000123/00001",
        lines,
      ),
    ).toBe(true);
  });
  it("autre ticket montré → non confirmé", () => {
    expect(
      isConfirmedModification(
        confirmWith("Je vais modifier le ticket INF/000999/00001 :\n- Priorité : aucune → Haute"),
        "INF/000123/00001",
        lines,
      ),
    ).toBe(false);
  });
});

describe("assistant ticketing :: options_ticket", () => {
  it("liste les valeurs existantes que l'utilisateur peut utiliser", async () => {
    services.getTicket.mockResolvedValue([ticketRow()]);
    const r = await run("options_ticket", { numero: "INF/000123/00001" });
    expect(r.categories_possibles).toEqual([
      "Matériel > Imprimante > Bourrage",
      "Matériel > Imprimante > Toner",
      "Matériel > Écran",
      "Logiciel > Messagerie",
    ]);
    expect(r.priorites_possibles).toEqual(["Basse", "Haute"]);
    expect(r.projets_possibles).toEqual(["Migration ERP"]);
  });

  it("utilisateur sans droit : aucun champ modifiable", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 0, MYPRIMARYSRV: 0 })]);
    const r = await run("options_ticket", { numero: "INF/000123/00001" }, { user: newUser(99) });
    expect(r.champs_modifiables).toBeUndefined();
    expect(r.categories_possibles).toBeUndefined();
    expect(r.remarque).toMatch(/membres du service/);
  });
});

describe("assistant ticketing :: gerer_taches", () => {
  it("ajoute les tâches demandées (sans doublon) et termine une tâche existante", async () => {
    services.getTicket.mockResolvedValue([ticketRow()]);
    services.getTodosByTicket.mockResolvedValue([
      { TDOID: 1, TCKID: 10, LABEL: "Commander le toner", DONE: 0 },
    ]);
    const r = await run("gerer_taches", {
      numero: "INF/000123/00001",
      ajouter: ["Tester l'impression", "commander le toner"],
      terminer: ["toner"],
    });
    expect(r).toMatchObject({
      fait: true,
      taches_ajoutees: ["Tester l'impression"],
      taches_terminees: ["Commander le toner"],
    });
    expect(createTodoAs).toHaveBeenCalledTimes(1);
    expect(createTodoAs).toHaveBeenCalledWith(
      expect.objectContaining({ TCKID: 10, LABEL: "Tester l'impression", PUBLIC: true }),
      7,
    );
    expect(updateTodoAs).toHaveBeenCalledWith(expect.objectContaining({ TDOID: 1, DONE: true }), 7);
  });

  it("hors service du ticket : refus", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 0, MYPRIMARYSRV: 0 })]);
    const r = await run("gerer_taches", { numero: "INF/000123/00001", ajouter: ["X"] });
    expect(r).toMatchObject({ fait: false, non_autorise: true });
    expect(createTodoAs).not.toHaveBeenCalled();
  });
});

describe("assistant ticketing :: creer_ticket (demandeur, copie, projets)", () => {
  it("récapitulatif puis création avec demandeur, copie et projet existants", async () => {
    const args = {
      titre: "Écran qui clignote",
      description: "Bureau 12",
      service: "Informatique",
      demandeur: "Marie Curie",
      en_copie: ["Jean Dupont"],
      projets: ["Migration ERP"],
    };
    const first = await run("creer_ticket", args);
    expect(first.texte_a_afficher).toContain("- Demandeur : Marie Curie");
    expect(first.texte_a_afficher).toContain("- En copie : Jean Dupont");
    expect(first.texte_a_afficher).toContain("- Projets : Migration ERP");

    createTicketAs.mockResolvedValue({ TCKCOD: "INF/000300/00001", TITLE: args.titre });
    services.getTicket.mockResolvedValue([ticketRow({ TCKCOD: "INF/000300/00001" })]);
    const r = await run("creer_ticket", args, { messages: confirmWith(first.texte_a_afficher) });
    expect(r.cree).toBe(true);
    expect(createTicketAs).toHaveBeenCalledWith(
      expect.objectContaining({ USRID: 6, CCUSRIDS: [5], PRJIDS: [1], ASGUSR: 7 }),
      7,
    );
  });

  it("projet inventé : refus, rien n'est créé", async () => {
    const r = await run("creer_ticket", {
      titre: "Écran qui clignote",
      description: "Bureau 12",
      service: "Informatique",
      projets: ["Projet Lune"],
    });
    expect(r.cree).toBe(false);
    expect(r.possibles).toEqual(["Migration ERP"]);
    expect(createTicketAs).not.toHaveBeenCalled();
  });
});
