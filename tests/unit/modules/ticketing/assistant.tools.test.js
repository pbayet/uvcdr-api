import { describe, it, expect, vi, beforeEach } from "vitest";

// Outils de l'assistant Ticketing : règles de déplacement (identiques au
// Kanban), confirmation de création, désignation par la place dans une
// liste, et exécution des outils d'écriture avec services mockés.

vi.mock("../../../../modules/ticketing/services.js");
vi.mock("../../../../modules/ticketing/controllers.js", () => ({
  createTicketAs: vi.fn(),
  updateTicketAs: vi.fn(),
}));

const services = await import("../../../../modules/ticketing/services.js");
const { createTicketAs, updateTicketAs } = await import(
  "../../../../modules/ticketing/controllers.js"
);
const {
  tools,
  allowedTargetStatuses,
  isConfirmedCreation,
  ordinalInLastUserMessage,
  numbersInLastReply,
  pickOne,
} = await import("../../../../modules/ticketing/assistant/tools.js");

const tool = (name) => tools.find((t) => t.name === name);

const STATUSES = [
  { STSID: 1, CODE: "NEW", NAME: "Nouveau", LVLVAL: 1 },
  { STSID: 2, CODE: "INPR", NAME: "En cours", LVLVAL: 2 },
  { STSID: 3, CODE: "WAIT", NAME: "En attente", LVLVAL: 3 },
  { STSID: 4, CODE: "RSLV", NAME: "Résolu", LVLVAL: 4 },
  { STSID: 5, CODE: "CLSD", NAME: "Clôturé", LVLVAL: 5 },
  { STSID: 6, CODE: "CNCL", NAME: "Annulé", LVLVAL: 6 },
];
const status = (code) => STATUSES.find((s) => s.CODE === code);
const names = (list) => list.map((s) => s.CODE);

const ticket = (extra = {}) => ({
  TCKID: 10,
  TCKCOD: "INF/000123/00001",
  TITLE: "Imprimante en panne",
  CREUSR: 5,
  STS: status("NEW"),
  MYSRV: false,
  DLTD: false,
  CLSDAT: null,
  ...extra,
});

describe("assistant ticketing :: allowedTargetStatuses (règles du Kanban)", () => {
  it("membre du service, ticket actif : tous les autres statuts", () => {
    expect(names(allowedTargetStatuses(ticket({ MYSRV: true }), 9, STATUSES))).toEqual([
      "INPR", "WAIT", "RSLV", "CLSD", "CNCL",
    ]);
  });

  it("membre du service, ticket supprimé : Annulé seulement", () => {
    const t = ticket({ MYSRV: true, DLTD: true, STS: status("INPR") });
    expect(names(allowedTargetStatuses(t, 9, STATUSES))).toEqual(["CNCL"]);
  });

  it("membre du service, ticket supprimé déjà annulé : rien", () => {
    const t = ticket({ MYSRV: true, DLTD: true, STS: status("CNCL") });
    expect(allowedTargetStatuses(t, 9, STATUSES)).toEqual([]);
  });

  it("demandeur hors service : va-et-vient Résolu <-> Clôturé uniquement", () => {
    expect(names(allowedTargetStatuses(ticket({ STS: status("RSLV") }), 5, STATUSES))).toEqual(["CLSD"]);
    expect(names(allowedTargetStatuses(ticket({ STS: status("CLSD") }), 5, STATUSES))).toEqual(["RSLV"]);
    expect(allowedTargetStatuses(ticket({ STS: status("INPR") }), 5, STATUSES)).toEqual([]);
  });

  it("ni membre ni demandeur : rien", () => {
    expect(allowedTargetStatuses(ticket({ STS: status("RSLV") }), 99, STATUSES)).toEqual([]);
  });

  it("ticket clôturé définitivement : consultation seule", () => {
    const t = ticket({ MYSRV: true, CLSDAT: "2026-11-01T10:00:00" });
    expect(allowedTargetStatuses(t, 9, STATUSES)).toEqual([]);
  });
});

describe("assistant ticketing :: isConfirmedCreation", () => {
  const recap = {
    role: "assistant",
    content: 'Je vais créer le ticket « Imprimante en panne » pour le service Informatique. Tu confirmes ?',
  };

  it.each(["oui", "Oui !", "ok", "d'accord", "vas-y", "je confirme", "c'est bon"])(
    "« %s » après le récapitulatif → confirmé",
    (answer) => {
      expect(
        isConfirmedCreation([recap, { role: "user", content: answer }], "Imprimante en panne"),
      ).toBe(true);
    },
  );

  it("refuse sans approbation de l'utilisateur", () => {
    expect(
      isConfirmedCreation(
        [recap, { role: "user", content: "crée un ticket pour l'imprimante" }],
        "Imprimante en panne",
      ),
    ).toBe(false);
  });

  it("refuse si le titre n'a pas été montré dans le récapitulatif", () => {
    expect(
      isConfirmedCreation([recap, { role: "user", content: "oui" }], "Écran cassé"),
    ).toBe(false);
  });
});

describe("assistant ticketing :: désignation dans une liste", () => {
  it("numéros de la dernière réponse, dans l'ordre, sans doublon", () => {
    const messages = [
      { role: "assistant", content: "1. **INF/000123/00001** – A\n2. MNT/000124/00002 – B\nRappel INF/000123/00001" },
      { role: "user", content: "ouvre le 2e" },
    ];
    expect(numbersInLastReply(messages)).toEqual(["INF/000123/00001", "MNT/000124/00002"]);
    expect(ordinalInLastUserMessage(messages)).toBe(2);
  });

  it("une date n'est pas un numéro de ticket", () => {
    expect(numbersInLastReply([{ role: "assistant", content: "créé le 03/12/2026" }])).toEqual([]);
  });

  it("pickOne : exact puis partiel unique", () => {
    expect(pickOne("en attente", STATUSES, (s) => [s.CODE, s.NAME])?.CODE).toBe("WAIT");
    expect(pickOne("resolu", STATUSES, (s) => [s.CODE, s.NAME])?.CODE).toBe("RSLV");
    expect(pickOne("en", STATUSES, (s) => [s.CODE, s.NAME])).toBeNull();
  });
});

/* ─────────────────────────────────────────────
   Outils d'écriture (services mockés)
───────────────────────────────────────────── */

const ticketRow = (extra = {}) => ({
  TCKID: 10,
  TCKCOD: "INF/000123/00001",
  TITLE: "Imprimante en panne",
  CREUSR: 5,
  SRVID: 1,
  SRVNAM: "Informatique",
  STSID: 1,
  STSNAM: "Nouveau",
  STSCOD: "NEW",
  STSLVL: 1,
  MYSRV: 0,
  DLTD: 0,
  CLSDAT: null,
  CREDAT: new Date("2026-11-01T10:00:00Z"),
  ...extra,
});

function mockLookups() {
  services.getStatuses.mockResolvedValue(STATUSES);
  services.getPriorities.mockResolvedValue([
    { PRIID: 1, CODE: "LOW", NAME: "Basse", LVLVAL: 1 },
    { PRIID: 2, CODE: "HIGH", NAME: "Haute", LVLVAL: 2 },
  ]);
  services.getServices.mockResolvedValue([
    { SRVID: 1, NAME: "Informatique", ACTIVE: 1, ASGID: 1, USRID: 9, USRNAM: "Tech" },
    { SRVID: 2, NAME: "Maintenance", ACTIVE: 1, ASGID: 2, USRID: 8, USRNAM: "Main" },
  ]);
}

const newUser = (USRID = 5) => ({ USRID, cache: new Map() });

describe("assistant ticketing :: creer_ticket", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLookups();
    services.getTickets.mockResolvedValue([]);
  });

  const args = {
    titre: "Imprimante en panne",
    description: "Plus rien ne sort au 2e étage",
    service: "informatique",
  };

  it("premier appel : récapitulatif, rien n'est créé", async () => {
    const result = await tool("creer_ticket").run(args, {
      user: newUser(),
      addAction: vi.fn(),
      messages: [{ role: "user", content: "crée un ticket : imprimante en panne" }],
    });
    expect(result).toMatchObject({ cree: false, a_confirmer: true });
    expect(result.recapitulatif.service).toBe("Informatique");
    expect(createTicketAs).not.toHaveBeenCalled();
  });

  it("après « oui » sur le récapitulatif : création au statut Nouveau pour l'utilisateur du JWT", async () => {
    createTicketAs.mockResolvedValue({
      TCKCOD: "INF/000200/00009",
      TITLE: args.titre,
      SRV: { NAME: "Informatique" },
      STS: { NAME: "Nouveau" },
    });
    const addAction = vi.fn();
    const result = await tool("creer_ticket").run(args, {
      user: newUser(5),
      addAction,
      messages: [
        { role: "assistant", content: "Je crée « Imprimante en panne » ? Réponds oui." },
        { role: "user", content: "oui" },
      ],
    });
    expect(result).toMatchObject({ cree: true, numero: "INF/000200/00009" });
    expect(createTicketAs).toHaveBeenCalledWith(
      expect.objectContaining({ TITLE: args.titre, SRVID: 1, STSID: 1 }),
      5,
    );
    expect(addAction).toHaveBeenCalledWith({
      type: "OPEN_TICKET",
      TCKCOD: "INF/000200/00009",
      CLOSED: false,
    });
  });

  it("« mon service » : service dont l'utilisateur est membre", async () => {
    const result = await tool("creer_ticket").run(
      { ...args, service: "mon service" },
      {
        user: newUser(9),
        addAction: vi.fn(),
        messages: [{ role: "user", content: "crée un ticket pour mon service" }],
      },
    );
    expect(result).toMatchObject({ cree: false, a_confirmer: true });
    expect(result.recapitulatif.service).toBe("Informatique");
  });

  it("« mon service » sans être membre d'un service : question, rien n'est créé", async () => {
    const result = await tool("creer_ticket").run(
      { ...args, service: "mon service" },
      { user: newUser(42), addAction: vi.fn(), messages: [] },
    );
    expect(result.cree).toBe(false);
    expect(result.message).toMatch(/aucun service/);
    expect(createTicketAs).not.toHaveBeenCalled();
  });

  it("service inconnu : liste des services, rien n'est créé", async () => {
    const result = await tool("creer_ticket").run(
      { ...args, service: "Compta" },
      { user: newUser(), addAction: vi.fn(), messages: [] },
    );
    expect(result.cree).toBe(false);
    expect(result.services).toEqual(["Informatique", "Maintenance"]);
    expect(createTicketAs).not.toHaveBeenCalled();
  });

  it("anti-doublon : même titre créé récemment par l'utilisateur", async () => {
    services.getTickets.mockResolvedValue([
      ticketRow({ CREDAT: new Date(), TCKCOD: "INF/000200/00009" }),
    ]);
    const result = await tool("creer_ticket").run(args, {
      user: newUser(5),
      addAction: vi.fn(),
      messages: [
        { role: "assistant", content: "Ticket « Imprimante en panne » ?" },
        { role: "user", content: "oui" },
      ],
    });
    expect(result).toMatchObject({ cree: false, deja_cree: true });
    expect(createTicketAs).not.toHaveBeenCalled();
  });
});

describe("assistant ticketing :: deplacer_ticket", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLookups();
  });

  const run = (args, user = newUser(9), messages = [{ role: "user", content: "passe-le en cours" }]) =>
    tool("deplacer_ticket").run(args, { user, addAction: vi.fn(), messages });

  it("membre du service : déplacement via updateTicketAs", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 1 })]);
    updateTicketAs.mockResolvedValue({ STS: { NAME: "En cours" } });

    const result = await run({ numero: "INF/000123/00001", statut: "en cours" });

    expect(result).toMatchObject({ deplace: true, nouveau_statut: "En cours" });
    expect(updateTicketAs).toHaveBeenCalledWith(
      expect.objectContaining({ TCKNUM: "INF/000123/00001", STSID: 2 }),
      9,
    );
  });

  it("utilisateur sans droit : refus, aucune écriture", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 0, CREUSR: 5 })]);
    const result = await run({ numero: "INF/000123/00001", statut: "INPR" }, newUser(7));
    expect(result).toMatchObject({ deplace: false, non_autorise: true });
    expect(updateTicketAs).not.toHaveBeenCalled();
  });

  it("demandeur : Résolu -> Clôturé autorisé, Résolu -> En cours refusé", async () => {
    services.getTicket.mockResolvedValue([
      ticketRow({ STSID: 4, STSCOD: "RSLV", STSNAM: "Résolu", CREUSR: 5 }),
    ]);
    updateTicketAs.mockResolvedValue({ STS: { NAME: "Clôturé" } });

    expect(await run({ numero: "INF/000123/00001", statut: "en cours" }, newUser(5))).toMatchObject({
      deplace: false,
      deplacements_possibles: ["Clôturé"],
    });
    expect(
      await run({ numero: "INF/000123/00001", statut: "clôturé" }, newUser(5), [
        { role: "user", content: "clôture-le" },
      ]),
    ).toMatchObject({ deplace: true });
  });

  it("mise en attente sans commentaire : commentaire demandé", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 1 })]);
    const result = await run({ numero: "INF/000123/00001", statut: "en attente" }, newUser(9), [
      { role: "user", content: "mets-le en attente" },
    ]);
    expect(result).toMatchObject({ deplace: false, commentaire_requis: true });
    expect(updateTicketAs).not.toHaveBeenCalled();
  });

  it("statut que l'utilisateur n'a pas demandé : refus, aucune écriture (cas réel)", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 1 })]);
    const result = await run({ numero: "INF/000123/00001", statut: "en cours" }, newUser(9), [
      { role: "user", content: "Comme tu n'as pas rajouté Julie, elle n'a pas reçu le mail de création du ticket." },
    ]);
    expect(result).toMatchObject({ deplace: false, non_demande: true });
    expect(updateTicketAs).not.toHaveBeenCalled();
  });

  it("« oui » à une proposition de l'assistant qui nommait le statut : déplacement", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 1 })]);
    updateTicketAs.mockResolvedValue({ STS: { NAME: "En cours" } });
    const result = await run({ numero: "INF/000123/00001", statut: "en cours" }, newUser(9), [
      { role: "assistant", content: "Je passe INF/000123/00001 en « En cours » ?" },
      { role: "user", content: "oui" },
    ]);
    expect(result).toMatchObject({ deplace: true });
    expect(result.texte_a_afficher).toBe(
      "Le ticket **INF/000123/00001** est passé de « Nouveau » à « En cours ».",
    );
  });

  // Cas réel (TCK/261208/00002) : l'assistant demandait un commentaire, la
  // réponse « non » ne déplaçait rien et la question revenait en boucle.
  const commentQuestion = {
    role: "assistant",
    content:
      "Je vais déplacer le ticket INF/000123/00001 du statut Nouveau vers Résolu.\n\nEst-ce que tu veux ajouter un commentaire ? Sinon, réponds simplement « non ».",
  };

  it("« non » à la question sur le commentaire : déplacement sans commentaire", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 1 })]);
    updateTicketAs.mockResolvedValue({ STS: { NAME: "Résolu" } });
    const result = await run({ numero: "INF/000123/00001", statut: "Résolu" }, newUser(9), [
      commentQuestion,
      { role: "user", content: "non" },
    ]);
    expect(result).toMatchObject({ deplace: true });
  });

  it("« annule » à la question sur le commentaire : refus, aucune écriture", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 1 })]);
    const result = await run({ numero: "INF/000123/00001", statut: "Résolu" }, newUser(9), [
      commentQuestion,
      { role: "user", content: "non, annule" },
    ]);
    expect(result).toMatchObject({ deplace: false, non_demande: true });
    expect(updateTicketAs).not.toHaveBeenCalled();
  });

  it("déjà au statut demandé : texte factuel, aucune écriture", async () => {
    services.getTicket.mockResolvedValue([ticketRow({ MYSRV: 1 })]);
    const result = await run({ numero: "INF/000123/00001", statut: "Nouveau" }, newUser(9), [
      { role: "user", content: "remets-le en nouveau" },
    ]);
    expect(result).toMatchObject({ deplace: false, deja_au_statut: true });
    expect(result.texte_a_afficher).toMatch(/déjà au statut « Nouveau » : je n'ai rien changé/);
    expect(updateTicketAs).not.toHaveBeenCalled();
  });

  it("ticket inaccessible : introuvable", async () => {
    services.getTicket.mockResolvedValue([]);
    const result = await run({ numero: "INF/000999/00001", statut: "INPR" });
    expect(result).toMatchObject({ deplace: false, trouve: false });
  });
});
