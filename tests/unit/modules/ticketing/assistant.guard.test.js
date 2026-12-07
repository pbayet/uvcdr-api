import { describe, it, expect, vi } from "vitest";

// Garde-fou des réponses de l'assistant Ticketing : cas réels observés avec
// le modèle (création / déplacement annoncés sans appel d'outil).

vi.mock("../../../../modules/ticketing/services.js", () => ({}));
vi.mock("../../../../modules/ticketing/controllers.js", () => ({}));

const {
  reviewTicketingReply,
  parseCreationRequest,
  parseCreationRecap,
  draftFromRequest,
  ticketingCallBeforeModel,
  isPlainConfirmation,
} = await import(
  "../../../../modules/ticketing/assistant/guard.js"
);

const recap =
  "Voici le récapitulatif du ticket que je vais créer :\n**Titre** : [TEST] Écran noir\n**Service** : Développement\nEst-ce correct ? Réponds simplement « oui ».";

describe("assistant ticketing :: reviewTicketingReply", () => {
  it("création inventée (aucun appel) → relance puis réponse honnête", () => {
    const review = reviewTicketingReply({
      content: "Le ticket a été créé avec succès. Son numéro est **DEV/2026/0001**.",
      executed: [],
      messages: [{ role: "assistant", content: recap }, { role: "user", content: "oui" }],
    });
    expect(review.retry).toMatch(/creer_ticket/);
    expect(review.fallback).toMatch(/n'ai pas créé/);
  });

  it("« en cours de création » sans création → relance", () => {
    expect(
      reviewTicketingReply({
        content: "Le ticket est en cours de création. Un instant, s'il te plaît.",
        executed: [],
      })?.retry,
    ).toBeTruthy();
  });

  it("« oui » au récapitulatif resté sans appel → relance", () => {
    const review = reviewTicketingReply({
      content: "Parfait, c'est noté !",
      executed: [],
      messages: [{ role: "assistant", content: recap }, { role: "user", content: "oui" }],
    });
    expect(review.retry).toMatch(/confirmer|confirmé/);
  });

  it("récapitulatif écrit à la main → relance vers l'outil", () => {
    expect(reviewTicketingReply({ content: recap, executed: [] })?.retry).toMatch(
      /creer_ticket/,
    );
  });

  it("création réelle → réponse acceptée", () => {
    expect(
      reviewTicketingReply({
        content: "Le ticket **TCK/261203/00002** a été créé et s'ouvre à l'écran.",
        executed: [{ name: "creer_ticket", result: { cree: true } }],
      }),
    ).toBeNull();
  });

  it("récapitulatif de l'outil → réponse acceptée", () => {
    expect(
      reviewTicketingReply({
        content: "Je vais créer ce ticket :\n- Titre : « X »\n- Service : Dev\n\nJe le crée ? Réponds « oui ».",
        executed: [{ name: "creer_ticket", result: { cree: false, a_confirmer: true } }],
      }),
    ).toBeNull();
  });

  it("déplacement annoncé sans appel → relance puis réponse honnête", () => {
    const review = reviewTicketingReply({
      content: "Le ticket **INF/000102/00002** est maintenant passé en attente.",
      executed: [],
    });
    expect(review.retry).toMatch(/deplacer_ticket/);
    expect(review.fallback).toMatch(/pas changé le statut/);
  });

  it("déplacement réel, refus ou simple proposition → réponse acceptée", () => {
    expect(
      reviewTicketingReply({
        content: "Le ticket est passé de Résolu à Clôturé.",
        executed: [{ name: "deplacer_ticket", result: { deplace: true } }],
      }),
    ).toBeNull();
    expect(
      reviewTicketingReply({
        content: "Je ne peux pas déplacer ce ticket : tu n'es pas membre du service.",
        executed: [],
      }),
    ).toBeNull();
    expect(
      reviewTicketingReply({
        content: "Oui, tu peux passer ce ticket en Résolu. Veux-tu que je le fasse ? Réponds oui.",
        executed: [],
      }),
    ).toBeNull();
  });

  it("demande de déplacement explicite sans appel → le serveur appelle deplacer_ticket", () => {
    const cases = [
      ["Mets le ticket INF/000102/00002 en attente", { numero: "INF/000102/00002", statut: "En attente" }],
      ["Le problème est réglé, tu peux clôturer le ticket MNT/000104/00004", { numero: "MNT/000104/00004", statut: "Clôturé" }],
      ["Passe TCK/261203/00002 en cours", { numero: "TCK/261203/00002", statut: "En cours" }],
    ];
    for (const [ask, args] of cases) {
      expect(
        reviewTicketingReply({
          content: "Je ne connais pas ce numéro, peux-tu me le redonner ?",
          executed: [],
          messages: [{ role: "user", content: ask }],
        })?.call,
      ).toEqual({ name: "deplacer_ticket", args });
    }
  });

  it("demande de déplacement sans numéro → relance du modèle", () => {
    expect(
      reviewTicketingReply({
        content: "Lequel ?",
        executed: [],
        messages: [{ role: "user", content: "Passe ce ticket en cours" }],
      })?.retry,
    ).toMatch(/deplacer_ticket/);
  });

  it("une question n'est pas une demande de déplacement", () => {
    expect(
      reviewTicketingReply({
        content: "Oui, tu en as le droit.",
        executed: [{ name: "lire_ticket", result: {} }],
        messages: [{ role: "user", content: "Est-ce que je pourrais passer ce ticket en résolu ?" }],
      }),
    ).toBeNull();
  });

  it("commentaire de mise en attente donné sans appel → le serveur appelle deplacer_ticket", () => {
    const messages = [
      { role: "user", content: "Mets le ticket INF/000102/00002 en attente" },
      { role: "assistant", content: "Pour mettre le ticket en attente, il faut un commentaire. Lequel ?" },
      { role: "user", content: "On attend le numéro de série" },
    ];
    expect(
      reviewTicketingReply({ content: "Voici le commentaire.", executed: [], messages })?.call,
    ).toEqual({
      name: "deplacer_ticket",
      args: { numero: "INF/000102/00002", statut: "En attente", commentaire: "On attend le numéro de série" },
    });
    // Refus de l'utilisateur : rien n'est forcé
    expect(
      reviewTicketingReply({
        content: "D'accord.",
        executed: [],
        messages: [...messages.slice(0, 2), { role: "user", content: "Non laisse tomber" }],
      })?.call,
    ).toBeUndefined();
  });

  it("« oui » au récapitulatif de l'outil → le serveur appelle creer_ticket avec ses valeurs", () => {
    const toolRecap =
      "Je vais créer ce ticket :\n- **Titre** : « Écran noir au démarrage »\n- **Service** : Informatique\n- **Description** : L’écran reste noir.\n\nJe le crée ? Réponds **« oui »** pour confirmer.";
    const review = reviewTicketingReply({
      content: "Parfait !",
      executed: [],
      messages: [{ role: "assistant", content: toolRecap }, { role: "user", content: "oui" }],
    });
    expect(review.call).toEqual({
      name: "creer_ticket",
      args: { titre: "Écran noir au démarrage", service: "Informatique", description: "L’écran reste noir." },
    });
    expect(review.fallback).toMatch(/n'ai pas créé/);
  });

  it("demande de création sans appel → relance, sauf question du modèle", () => {
    const messages = [{ role: "user", content: "Crée un ticket pour le service Informatique : l'écran reste noir." }];
    expect(
      reviewTicketingReply({ content: "*(Si tu veux modifier le titre, dis-le-moi !)*", executed: [], messages })?.retry,
    ).toMatch(/creer_ticket/);
    expect(
      reviewTicketingReply({
        content: "À quel service veux-tu adresser ce ticket ?",
        executed: [],
        messages: [{ role: "user", content: "Crée-moi un ticket, la machine à café est en panne" }],
      }),
    ).toBeNull();
  });

  it("récapitulatif renvoyé par l'outil → affiché tel quel", () => {
    expect(
      reviewTicketingReply({
        content: "*(Si tu veux modifier un élément, dis-le-moi.)*",
        executed: [{ name: "creer_ticket", result: { cree: false, a_confirmer: true, texte_a_afficher: "RECAP" } }],
      }),
    ).toEqual({ replace: "RECAP" });
  });

  it("« il faut préciser ce qui est attendu » puis réponse → mise en attente forcée", () => {
    expect(
      reviewTicketingReply({
        content: "Je vais utiliser le commentaire suivant :",
        executed: [{ name: "lire_ticket", result: {} }],
        messages: [
          { role: "user", content: "Mets le ticket INF/000102/00002 en attente" },
          { role: "assistant", content: "Pour mettre le ticket **INF/000102/00002** en attente, il faut préciser ce qui est attendu." },
          { role: "user", content: "On attend que Luc envoie son numéro de série" },
        ],
      })?.call?.args,
    ).toEqual({ numero: "INF/000102/00002", statut: "En attente", commentaire: "On attend que Luc envoie son numéro de série" });
  });

  it("« passe ce ticket en cours » avec un ticket ouvert → le serveur appelle deplacer_ticket", () => {
    const review = (ask) =>
      reviewTicketingReply({
        content: "(Tu peux aussi choisir un autre statut.)",
        executed: [],
        messages: [{ role: "user", content: ask }],
        pageContext: { ticketCode: "TCK/261203/00002" },
      });
    expect(review("Passe ce ticket en cours").call).toEqual({
      name: "deplacer_ticket",
      args: { numero: "TCK/261203/00002", statut: "En cours" },
    });
    expect(review("Mets-le en attente").call?.args?.numero).toBe("TCK/261203/00002");
    // Position dans une liste ou description : pas le ticket ouvert
    expect(review("Passe le deuxième ticket en cours").call).toBeUndefined();
    expect(review("Passe le ticket de Marie en cours").call).toBeUndefined();
  });

  it("déplacement fait mais réponse hors sujet → phrase factuelle", () => {
    expect(
      reviewTicketingReply({
        content: "(Tu peux aussi choisir un autre statut : En attente, Résolu.)",
        executed: [
          { name: "deplacer_ticket", result: { deplace: true, numero: "TCK/261203/00002", ancien_statut: "Nouveau", nouveau_statut: "En cours" } },
        ],
      })?.replace,
    ).toBe("Le ticket **TCK/261203/00002** est passé de « Nouveau » à « En cours ».");
    expect(
      reviewTicketingReply({
        content: "Le ticket est passé de Nouveau à **En cours**.",
        executed: [
          { name: "deplacer_ticket", result: { deplace: true, numero: "X/1234/001", ancien_statut: "Nouveau", nouveau_statut: "En cours" } },
        ],
      }),
    ).toBeNull();
  });

  it("« mets-le en attente » sans ticket ouvert → dernier ticket cité", () => {
    expect(
      reviewTicketingReply({
        content: "Lequel ?",
        executed: [],
        messages: [
          { role: "assistant", content: "Ticket **TCK/261203/00002** : passé de Nouveau à En cours." },
          { role: "user", content: "Mets-le en attente" },
        ],
      })?.call,
    ).toEqual({ name: "deplacer_ticket", args: { numero: "TCK/261203/00002", statut: "En attente" } });
  });
});

describe("assistant ticketing :: reviewTicketingReply (modification et tâches)", () => {
  const modifyRecap =
    "Je vais modifier le ticket INF/000123/00001 (« Imprimante en panne ») :\n- Catégorie : aucune → Matériel > Imprimante\n- Ajout en copie : Marie Curie, Paul Martin\n\nJe fais ces modifications ? Réponds « oui » pour confirmer.";

  it("modification annoncée sans appel → relance puis réponse honnête", () => {
    const review = reviewTicketingReply({
      content: "C'est fait, le ticket a été catégorisé en Matériel > Imprimante.",
      executed: [],
    });
    expect(review.retry).toMatch(/modifier_ticket/);
    expect(review.fallback).toMatch(/pas modifié/);
  });

  it("« oui » au récapitulatif de modification sans appel → le serveur appelle l'outil", () => {
    const review = reviewTicketingReply({
      content: "Parfait !",
      executed: [],
      messages: [
        { role: "assistant", content: modifyRecap },
        { role: "user", content: "oui" },
      ],
    });
    expect(review.call).toEqual({
      name: "modifier_ticket",
      args: {
        numero: "INF/000123/00001",
        categorie: "Matériel",
        sous_categorie_1: "Imprimante",
        ajouter_en_copie: ["Marie Curie", "Paul Martin"],
      },
    });
  });

  it("récapitulatif de l'outil → affiché tel quel", () => {
    expect(
      reviewTicketingReply({
        content: "Je vais mettre à jour la catégorie, ok ?",
        executed: [
          { name: "modifier_ticket", result: { a_confirmer: true, texte_a_afficher: modifyRecap } },
        ],
      }),
    ).toEqual({ replace: modifyRecap });
  });

  it("modification réelle → réponse acceptée (pas confondue avec un déplacement)", () => {
    expect(
      reviewTicketingReply({
        content: "Le ticket INF/000123/00001 a été mis à jour.",
        executed: [{ name: "modifier_ticket", result: { modifie: true } }],
      }),
    ).toBeNull();
  });

  it("tâches annoncées sans gerer_taches → relance", () => {
    expect(
      reviewTicketingReply({
        content: "J'ai ajouté les tâches « Tester » et « Commander ».",
        executed: [],
      })?.retry,
    ).toMatch(/gerer_taches/);
  });

  it("« mets Paul en copie » n'est pas une demande de changement de statut", () => {
    const review = reviewTicketingReply({
      content: "Quel ticket ?",
      executed: [],
      messages: [{ role: "user", content: "mets Paul Martin en copie" }],
    });
    expect(review?.call?.name).not.toBe("deplacer_ticket");
    expect(review?.retry ?? "").not.toMatch(/deplacer_ticket/);
  });
});

describe("assistant ticketing :: demande de création déjà complète (cas réels)", () => {
  it("lit objet, « même chose » pour la description et « mon service »", () => {
    expect(
      parseCreationRequest(
        "Bonjour, créé moi un ticket. objet : problème de vpn de Julien. tu met la meme chose dans la description. affecte le à mon service. merci",
      ),
    ).toEqual({
      titre: "problème de vpn de Julien",
      description: "problème de vpn de Julien",
      service: "mon service",
    });
  });

  it("lit titre, description, affectation et demandeur", () => {
    expect(
      parseCreationRequest(
        "Créé moi un nouveau ticket. titre : pb vpn Julien. description : problème vpn. affectation: service informatique",
      ),
    ).toEqual({ titre: "pb vpn Julien", description: "problème vpn", service: "informatique" });
    expect(
      parseCreationRequest("pour mon service, met en demandeur Julie Bremond, l'objet est connexion casque"),
    ).toMatchObject({ titre: "connexion casque", service: "mon service", demandeur: "Julie Bremond" });
  });

  it("tout est donné → le serveur appelle creer_ticket au lieu de redemander", () => {
    const review = reviewTicketingReply({
      content: "Pour créer le ticket, donne-moi un titre court, la description du problème et le service destinataire.",
      executed: [],
      messages: [
        {
          role: "user",
          content: "Créé moi un nouveau ticket. titre : pb vpn Julien. description : problème vpn. affectation: service informatique",
        },
      ],
    });
    expect(review.call).toEqual({
      name: "creer_ticket",
      args: { titre: "pb vpn Julien", description: "problème vpn", service: "informatique" },
    });
  });

  it("champs donnés sur plusieurs messages, en réponse à la question de création", () => {
    const review = reviewTicketingReply({
      content: "Pourrais-tu préciser le problème ?",
      executed: [],
      messages: [
        { role: "user", content: "crée moi un ticket pour le vpn de Julien" },
        { role: "assistant", content: "Pour créer le ticket, il me manque la description du problème et le service destinataire." },
        { role: "user", content: "titre : problème de connexion vpn. description : pareil. service : informatique" },
      ],
    });
    expect(review.call?.args).toMatchObject({
      titre: "problème de connexion vpn",
      description: "problème de connexion vpn",
      service: "informatique",
    });
  });

  it("il manque une information → ne redemande que celle-là", () => {
    const review = reviewTicketingReply({
      content: "D'accord.",
      executed: [],
      messages: [{ role: "user", content: "Crée moi un ticket. titre : pb vpn. service : informatique" }],
    });
    expect(review.fallback).toBe("Pour créer le ticket, il me manque la description du problème.");
  });
});

describe("assistant ticketing :: récapitulatif de création rédigé par le modèle (cas réel)", () => {
  // Conversation du 07/12/2026 : le modèle écrit son propre récapitulatif
  // (« Souhaitez-vous que je crée ce ticket ? (Service : Informatique) »),
  // puis le réécrit à chaque « oui » sans jamais créer le ticket.
  const handRecap = [
    "Titre : Test fonctionnel – Validation de l'assistant Unisson",
    "Description :",
    "Ticket de test pour vérifier que l'assistant Unisson permet de :",
    "",
    "* Créer des tickets (avec titre, description, service, priorité, etc.).",
    "* Gérer les tâches et les statuts.",
    "",
    "Souhaitez-vous que je crée ce ticket avec ces éléments ? (Service : Informatique, priorité : Moyenne)",
  ].join("\n");
  const expected = {
    titre: "Test fonctionnel – Validation de l'assistant Unisson",
    description: [
      "Ticket de test pour vérifier que l'assistant Unisson permet de :",
      "",
      "* Créer des tickets (avec titre, description, service, priorité, etc.).",
      "* Gérer les tâches et les statuts.",
    ].join("\n"),
    service: "Informatique",
    priorite: "Moyenne",
  };

  it("relit titre, description sur plusieurs lignes et service entre parenthèses", () => {
    expect(parseCreationRecap(handRecap)).toEqual(expected);
  });

  it("récapitulatif « maison » → le serveur appelle creer_ticket (récapitulatif de l'outil)", () => {
    const review = reviewTicketingReply({
      content: handRecap,
      executed: [],
      messages: [{ role: "user", content: "Je t'ai dit de générer un titre et une description toi-même, service informatique" }],
    });
    expect(review).toEqual({ call: { name: "creer_ticket", args: expected } });
  });

  it("« Oui crée le ticket » après ce récapitulatif → le serveur appelle creer_ticket", () => {
    const review = reviewTicketingReply({
      content: handRecap,
      executed: [],
      messages: [
        { role: "assistant", content: handRecap },
        { role: "user", content: "Oui crée le ticket" },
      ],
    });
    expect(review.call).toEqual({ name: "creer_ticket", args: expected });
  });

  it("« génère le titre et la description toi-même » → ne redemande que le service", () => {
    const review = reviewTicketingReply({
      content: "Pour créer le ticket, donne-moi un titre court, la description du problème et le service destinataire.",
      executed: [],
      messages: [
        {
          role: "user",
          content:
            "Fais moi un ticket pour Cédric, le ticket est juste un test pour tester le bon fonctionnement d'unisson, génères moi le titre et la description toi même",
        },
      ],
    });
    expect(review.retry).toMatch(/rédiger toi-même/);
    expect(review.fallback).toBe("Pour créer le ticket, il me manque le service destinataire.");
  });

  it("une question qui demande titre et service n'est pas un récapitulatif", () => {
    expect(
      reviewTicketingReply({
        content: "Quel titre et quel service veux-tu pour ce ticket ?",
        executed: [],
        messages: [{ role: "user", content: "bonjour" }],
      }),
    ).toBeNull();
  });
});

describe("assistant ticketing :: titre et description à rédiger, service donné ensuite (cas réel)", () => {
  // Conversation du 07/12/2026 : après « il me manque le service
  // destinataire », la réponse « C'est le service informatique » restait
  // sans appel à creer_ticket.
  const request =
    "Fais moi un ticket pour Cédric, le ticket est juste un test pour tester le bon fonctionnement d'unisson, génères moi le titre et la description toi même";
  const messages = [
    { role: "user", content: request },
    { role: "assistant", content: "Pour créer le ticket, il me manque le service destinataire." },
    { role: "user", content: "C'est le service informatique" },
  ];

  it("réponse du modèle sans appel → relance, puis appel par le serveur avec un brouillon", () => {
    const review = reviewTicketingReply({
      content: "(Je peux aussi modifier le titre ou la description si besoin.)",
      executed: [],
      messages,
    });
    expect(review.retry).toMatch(/informatique/);
    expect(review.fallbackCall).toEqual({
      name: "creer_ticket",
      args: {
        titre: "Pour Cédric, le ticket est juste un test pour tester le bon fonctionnement…",
        description: "Pour Cédric, le ticket est juste un test pour tester le bon fonctionnement d'unisson.",
        service: "informatique",
      },
    });
  });

  it("réponse courte « Informatique » à la question du service", () => {
    const review = reviewTicketingReply({
      content: "D'accord.",
      executed: [],
      messages: [...messages.slice(0, 2), { role: "user", content: "Informatique" }],
    });
    expect(review.fallbackCall.args.service).toBe("Informatique");
  });

  it("lit « c'est le service X » / « au service X » sans deux-points", () => {
    expect(parseCreationRequest("C'est le service informatique").service).toBe("informatique");
    expect(parseCreationRequest("crée un ticket au service Maintenance, la porte grince").service).toBe("Maintenance");
    expect(parseCreationRequest("donne le service destinataire").service).toBeUndefined();
  });

  it("brouillon : titre tronqué au mot près", () => {
    const draft = draftFromRequest(
      `Crée un ticket : ${"la machine à café du deuxième étage ne fonctionne plus depuis ce matin ".repeat(2)}, rédige le titre toi-même`,
    );
    expect(draft.titre.length).toBeLessThanOrEqual(81);
    expect(draft.titre.endsWith("…")).toBe(true);
    expect(draft.description).toMatch(/^La machine à café/);
  });
});

describe("assistant ticketing :: ticketingCallBeforeModel (« oui » sans le modèle)", () => {
  const toolRecap =
    "Je vais créer ce ticket :\n- Titre : « Écran noir »\n- Service : Informatique\n- En copie : Bruno Martin\n- Description : L'écran reste noir.\n\nJe le crée ? Réponds « oui » pour confirmer.";
  const editRecap =
    "Je vais modifier le ticket INF/000200/00009 (« Écran noir ») :\n- Priorité : Basse → Haute\n\nJe fais ces modifications ? Réponds « oui » pour confirmer.";
  const conv = (assistant, user) => [
    { role: "user", content: "Crée un ticket" },
    { role: "assistant", content: assistant },
    { role: "user", content: user },
  ];

  it("« oui » à un récapitulatif de création → creer_ticket avec ses valeurs", () => {
    expect(ticketingCallBeforeModel({ messages: conv(toolRecap, "oui") })).toEqual({
      call: {
        name: "creer_ticket",
        args: {
          titre: "Écran noir",
          service: "Informatique",
          description: "L'écran reste noir.",
          en_copie: ["Bruno Martin"],
        },
      },
    });
  });

  it("« oui » à un récapitulatif de modification → modifier_ticket", () => {
    const early = ticketingCallBeforeModel({ messages: conv(editRecap, "ok vas-y") });
    expect(early?.call.name).toBe("modifier_ticket");
    expect(early?.call.args).toMatchObject({ numero: "INF/000200/00009", priorite: "Haute" });
  });

  it("confirmation avec réserve, autre question ou récapitulatif illisible → le modèle décide", () => {
    expect(ticketingCallBeforeModel({ messages: conv(toolRecap, "oui mais change le titre") })).toBeNull();
    expect(ticketingCallBeforeModel({ messages: conv(toolRecap, "quels sont mes tickets ?") })).toBeNull();
    expect(ticketingCallBeforeModel({ messages: conv("Voici ce que je propose. Ça te va ?", "oui") })).toBeNull();
    // Récapitulatif rédigé par le modèle, sans service : rien à relire.
    expect(
      ticketingCallBeforeModel({
        messages: conv("**Titre** : [TEST] API\n**Description** : Test.\nSouhaites-tu que je crée ce ticket ?", "oui"),
      }),
    ).toBeNull();
    expect(ticketingCallBeforeModel({ messages: [{ role: "user", content: "oui" }] })).toBeNull();
  });

  it("isPlainConfirmation", () => {
    expect(isPlainConfirmation("Oui")).toBe(true);
    expect(isPlainConfirmation("je confirme")).toBe(true);
    expect(isPlainConfirmation("oui, mais pas en copie")).toBe(false);
    expect(isPlainConfirmation("ok mais ajoute Paul en copie stp")).toBe(false);
    expect(isPlainConfirmation("non")).toBe(false);
  });
});
