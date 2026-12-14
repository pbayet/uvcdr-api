import { describe, it, expect, vi } from "vitest";

// Garde-fou de l'assistant Ticketing : échanges réels relevés dans l'export
// des conversations Unisson (7 au 11/12/2026) où l'assistant annonçait une
// modification non faite, ou faisait confirmer plusieurs fois la même chose.

vi.mock("../../../../modules/ticketing/services.js", () => ({}));
vi.mock("../../../../modules/ticketing/controllers.js", () => ({}));

const {
  reviewTicketingReply,
  ticketingCallBeforeModel,
  parseModificationProposal,
  parseMoveProposal,
} = await import("../../../../modules/ticketing/assistant/guard.js");

const user = (content) => ({ role: "user", content });
const bot = (content) => ({ role: "assistant", content });

describe("assistant ticketing :: modifications annoncées mais non faites", () => {
  it("« Le statut … est maintenant Basse » sans outil → écartée", () => {
    const review = reviewTicketingReply({
      content: "Le statut du ticket **TCK/261208/00002** est maintenant **Basse**.",
      executed: [],
      messages: [
        user("met le moi en priorité basse."),
        bot("Je vais modifier la priorité du ticket **TCK/261208/00002** en **Basse**. Confirme pour appliquer ce changement.\n\nOui ou non ?"),
        user("oui"),
      ],
    });
    expect(review).toBeTruthy();
    expect(review.replace).toBeUndefined();
  });

  it("« est bien en priorité Basse » sans outil → écartée", () => {
    const review = reviewTicketingReply({
      content: "Le ticket **TCK/261208/00004** (*Upgrade VCPU et RAM serveur Veeam*) est bien en **priorité Basse**.",
      executed: [],
      messages: [user("oui")],
    });
    expect(review?.retry || review?.call).toBeTruthy();
  });

  it("« est bien en priorité Basse » après lecture du ticket → acceptée", () => {
    expect(
      reviewTicketingReply({
        content: "Le ticket **TCK/261208/00004** est bien en **priorité Basse**.",
        executed: [{ name: "lire_ticket", result: { numero: "TCK/261208/00004" } }],
        messages: [user("quelle est la priorité du TCK/261208/00004 ?")],
      }),
    ).toBeNull();
  });

  it("« a bien été modifié avec la sous-catégorie » sans outil → écartée", () => {
    const review = reviewTicketingReply({
      content:
        "Le ticket **TCK/261208/00004** (*Upgrade VCPU et RAM serveur Veeam*) a bien été modifié avec la sous-catégorie **INFRASTRUCTURE > SERVEURS > UPGRADE**.",
      executed: [],
      messages: [user("oui")],
    });
    expect(review?.retry || review?.call).toBeTruthy();
  });

  it("« Je vais modifier la priorité … Un instant. » → le serveur appelle modifier_ticket", () => {
    const review = reviewTicketingReply({
      content: "Je vais modifier la priorité du ticket **TCK/261207/00005** à **Basse**. Un instant.",
      executed: [],
      messages: [user("oui")],
    });
    expect(review.call).toEqual({
      name: "modifier_ticket",
      args: { numero: "TCK/261207/00005", priorite: "Basse" },
    });
  });

  it("récapitulatif de modification écrit à la main → le serveur appelle modifier_ticket", () => {
    const review = reviewTicketingReply({
      content:
        "Voici ce que je vais modifier pour le ticket **TCK/261208/00001** :\n- **Catégorie** : `SPECIALE ARRIVEE COLLABORATEUR > AD + MATERIEL`\n\nEst-ce correct ? Réponds **\"oui\"** pour valider.",
      executed: [],
      messages: [user("change la catégorie de ce ticket : TCK/261208/00001")],
    });
    expect(review.call).toEqual({
      name: "modifier_ticket",
      args: {
        numero: "TCK/261208/00001",
        categorie: "SPECIALE ARRIVEE COLLABORATEUR",
        sous_categorie_1: "AD + MATERIEL",
      },
    });
  });

  it("sous-catégorie donnée en chemin complet → catégorie + sous-catégories", () => {
    expect(
      parseModificationProposal(
        "Je vais appliquer la sous-catégorie **INFRASTRUCTURE > SERVEURS > UPGRADE** au ticket **TCK/261208/00004** (*Upgrade VCPU et RAM serveur Veeam*). Je fais cette modification ? Réponds **« oui »** pour confirmer.",
      ),
    ).toEqual({
      numero: "TCK/261208/00004",
      categorie: "INFRASTRUCTURE",
      sous_categorie_1: "SERVEURS",
      sous_categorie_2: "UPGRADE",
    });
  });

  it("« Priorité : aucune → Basse » : valeur après la flèche", () => {
    expect(
      parseModificationProposal(
        "Je vais modifier le ticket **TCK/261208/00004** (*Upgrade*) :\n- Priorité : **aucune** → **Basse**\n\nJe fais cette modification ?",
      ),
    ).toEqual({ numero: "TCK/261208/00004", priorite: "Basse" });
  });

  it("réponse sans numéro de ticket → pas de modification relue", () => {
    expect(parseModificationProposal("Je vais modifier la priorité en Basse.")).toBeNull();
  });
});

describe("assistant ticketing :: « oui » à un récapitulatif écrit à la main", () => {
  it("modification → modifier_ticket appelé avant le modèle", () => {
    const early = ticketingCallBeforeModel({
      messages: [
        user("change la catégorie de ce ticket : TCK/261208/00001"),
        bot(
          "Voici ce que je vais modifier pour le ticket **TCK/261208/00001** :\n- **Catégorie** : `SPECIALE ARRIVEE COLLABORATEUR > AD + MATERIEL`\n\nEst-ce correct ? Réponds **\"oui\"** pour valider.",
        ),
        user("oui"),
      ],
    });
    expect(early?.call?.name).toBe("modifier_ticket");
    expect(early.call.args).toMatchObject({
      numero: "TCK/261208/00001",
      categorie: "SPECIALE ARRIVEE COLLABORATEUR",
    });
  });

  it("priorité proposée en phrase → modifier_ticket appelé avant le modèle", () => {
    const early = ticketingCallBeforeModel({
      messages: [
        bot("Je vais modifier la priorité du ticket **TCK/261208/00002** en **Basse**. Confirme pour appliquer ce changement.\n\nOui ou non ?"),
        user("oui"),
      ],
    });
    expect(early?.call).toEqual({
      name: "modifier_ticket",
      args: { numero: "TCK/261208/00002", priorite: "Basse" },
    });
  });

  it("récapitulatif de création : inchangé (creer_ticket)", () => {
    const early = ticketingCallBeforeModel({
      messages: [
        bot("Je vais créer ce ticket :\n- Titre : « Chargeur »\n- Service : Informatique\n- Description : Chargeur\n\nJe le crée ? Réponds « oui » pour confirmer."),
        user("oui"),
      ],
    });
    expect(early?.call?.name).toBe("creer_ticket");
  });
});

describe("assistant ticketing :: changement de statut proposé", () => {
  const proposal =
    "Je vais déplacer le ticket **TCK/261208/00002** (« Chargeur téléphone ») du statut **Nouveau** vers **Résolu**.\n\nEst-ce que tu veux ajouter un commentaire pour expliquer ce changement ? Si oui, écris-le ici. Sinon, réponds simplement « non ».";

  it("relit le ticket et le statut cible (après « vers »)", () => {
    expect(parseMoveProposal(proposal)).toEqual({
      numero: "TCK/261208/00002",
      statut: "Résolu",
      asksComment: true,
    });
  });

  it("« non » (pas de commentaire) → deplacer_ticket sans commentaire", () => {
    expect(ticketingCallBeforeModel({ messages: [bot(proposal), user("non")] })?.call).toEqual({
      name: "deplacer_ticket",
      args: { numero: "TCK/261208/00002", statut: "Résolu" },
    });
  });

  it("« snas commentaire » (faute de frappe) → deplacer_ticket sans commentaire", () => {
    expect(
      ticketingCallBeforeModel({ messages: [bot(proposal), user("snas commentaire")] })?.call?.args,
    ).toEqual({ numero: "TCK/261208/00002", statut: "Résolu" });
  });

  it("commentaire donné → deplacer_ticket avec ce commentaire", () => {
    expect(
      ticketingCallBeforeModel({ messages: [bot(proposal), user("Chargeur fourni à Emilie")] })
        ?.call?.args,
    ).toEqual({
      numero: "TCK/261208/00002",
      statut: "Résolu",
      commentaire: "Chargeur fourni à Emilie",
    });
  });

  it("« oui » à « Je procède ? » → deplacer_ticket", () => {
    expect(
      ticketingCallBeforeModel({
        messages: [
          bot("Je vais déplacer le ticket **TCK/261211/00002** (« Erreur Sauvegarde ») de **Nouveau** à **En cours**.\n\nJe fais ce changement ? Réponds « oui » pour confirmer."),
          user("oui"),
        ],
      })?.call,
    ).toEqual({
      name: "deplacer_ticket",
      args: { numero: "TCK/261211/00002", statut: "En cours" },
    });
  });

  it("« non » sans question sur le commentaire → rien (le modèle répond)", () => {
    expect(
      ticketingCallBeforeModel({
        messages: [
          bot("Je vais déplacer le ticket **TCK/261211/00002** vers **En cours**. Je fais ce changement ?"),
          user("non"),
        ],
      }),
    ).toBeNull();
  });

  it("« Peux tu passer ce ticket en résolu s'il te plait ? » → deplacer_ticket sur le ticket cité", () => {
    const review = reviewTicketingReply({
      content: "Je vais déplacer le ticket **TCK/261208/00002** vers **Résolu**. Confirme-moi.",
      executed: [],
      messages: [
        bot("Le ticket **TCK/261208/00002** est modifié :\n- Priorité : Moyenne → Basse"),
        user("Peux tu passer ce ticket en résolu s'il te plait ?"),
      ],
    });
    expect(review.call).toEqual({
      name: "deplacer_ticket",
      args: { numero: "TCK/261208/00002", statut: "Résolu" },
    });
  });

  it("déjà au statut, mais réponse « est passé de Nouveau à En cours » → écartée", () => {
    const review = reviewTicketingReply({
      content: "Le ticket **TCK/261211/00002** est passé de **Nouveau** à **En cours**.",
      executed: [
        {
          name: "deplacer_ticket",
          result: { deplace: false, numero: "TCK/261211/00002", message: "Le ticket est déjà au statut « En cours »." },
        },
      ],
      messages: [user("passe le statut de nouveau à en cours")],
    });
    expect(review?.retry || review?.replace).toBeTruthy();
    expect(review.replace ?? "").not.toMatch(/est passé/);
  });
});

describe("assistant ticketing :: action promise sans outil", () => {
  it("« Je vais chercher les sous-catégories … Un instant. » → relance", () => {
    const review = reviewTicketingReply({
      content:
        "Je vais chercher les sous-catégories disponibles pour la catégorie **Infrastructure** sur le ticket **TCK/261208/00004**. Un instant.",
      executed: [],
      messages: [user("infrastructure")],
    });
    expect(review?.retry).toBeTruthy();
    expect(review.fallback).toBeTruthy();
  });

  it("question à l'utilisateur → acceptée", () => {
    expect(
      reviewTicketingReply({
        content: "Quelle catégorie veux-tu choisir ?",
        executed: [],
        messages: [user("propose moi une catégorie")],
      }),
    ).toBeNull();
  });
});
