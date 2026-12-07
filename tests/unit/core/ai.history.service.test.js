import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../core/utils/db.utils.js", () => ({ runQuery: vi.fn() }));

const { runQuery } = await import("../../../core/utils/db.utils.js");
const {
  createAiHistory,
  buildTitle,
  buildPreview,
  stripMarkdown,
  truncateText,
  TITLE_MAX_LENGTH,
} = await import("../../../core/services/ai.history.service.js");
const { getAiHistoryRetentionDays } = await import(
  "../../../core/config/aiHistory.config.js"
);

const CONVID = "3f2b8c1e-9d4a-4e6b-8f1a-2c3d4e5f6a7b";

function buildHistory(retentionDays = 30) {
  return createAiHistory({
    appcode: "FSA",
    getRetentionDays: () => retentionDays,
  });
}

/** Paramètres et requête du n-ième appel à runQuery. */
const call = (n = 0) => runQuery.mock.calls[n][0];

describe("core/config/aiHistory.config :: getAiHistoryRetentionDays", () => {
  it("30 jours par défaut", () => {
    expect(getAiHistoryRetentionDays({})).toBe(30);
  });

  it("AI_HISTORY_RETENTION_DAYS surcharge si entier > 0", () => {
    expect(getAiHistoryRetentionDays({ AI_HISTORY_RETENTION_DAYS: "7" })).toBe(7);
    expect(getAiHistoryRetentionDays({ AI_HISTORY_RETENTION_DAYS: "0" })).toBe(30);
    expect(getAiHistoryRetentionDays({ AI_HISTORY_RETENTION_DAYS: "abc" })).toBe(30);
  });
});

describe("core/services/ai.history :: titre et aperçu", () => {
  it("titre = première question, espaces normalisés", () => {
    expect(buildTitle("  Où en est   le\ndossier 12 ? ")).toBe("Où en est le dossier 12 ?");
  });

  it("titre tronqué à ~80 caractères sur une fin de mot, avec …", () => {
    const question = "Peux-tu me lister tous les dossiers en attente de validation par le service qualité depuis lundi dernier ?";
    const title = buildTitle(question);
    expect(title.length).toBeLessThanOrEqual(TITLE_MAX_LENGTH);
    expect(title.endsWith("…")).toBe(true);
    expect(question.startsWith(title.slice(0, -1))).toBe(true);
    expect(title).not.toMatch(/\s…$/);
  });

  it("truncateText coupe en plein mot s'il n'y a pas d'espace proche", () => {
    expect(truncateText("a".repeat(100), 10)).toBe(`${"a".repeat(9)}…`);
  });

  it("aperçu sans Markdown", () => {
    const reply = [
      "## Résumé",
      "Le dossier **FSA/01/2026/12** est *en attente*.",
      "",
      "- Client : `CAVE_DU_SUD`",
      "1. Voir [la fiche](https://exemple.fr/fiche)",
      "> Note",
      "```",
      "code",
      "```",
      "| A | B |",
      "|---|---|",
    ].join("\n");

    expect(stripMarkdown(reply)).toBe(
      "Résumé Le dossier FSA/01/2026/12 est en attente. Client : CAVE_DU_SUD Voir la fiche Note code A B",
    );
  });

  it("aperçu tronqué, null si vide", () => {
    expect(buildPreview("x ".repeat(200)).length).toBeLessThanOrEqual(160);
    expect(buildPreview("   ")).toBeNull();
  });
});

describe("core/services/ai.history :: enregistrement", () => {
  beforeEach(() => vi.clearAllMocks());

  it("enregistre question et réponse sous la conversation, dans une transaction", async () => {
    runQuery.mockResolvedValue({ recordset: [{ SAVED: true }] });
    const askedAt = new Date("2026-12-03T09:00:00Z");

    const saved = await buildHistory().saveExchange({
      conversationId: CONVID,
      USRID: 12,
      question: "Quel est le statut du dossier ?",
      reply: "Le dossier est **validé**.",
      askedAt,
    });

    expect(saved).toBe(true);
    expect(runQuery).toHaveBeenCalledTimes(1);
    const { dbConnectionName, query, inputs } = call();
    // Base commune à toutes les applications, pas la base FSA
    expect(dbConnectionName).toBe("aiassistant");
    expect(query).toMatch(/BEGIN TRANSACTION/);
    expect(query).toMatch(/SET XACT_ABORT ON/);
    // Création si absente, sinon mise à jour de UPDDAT
    expect(query).toMatch(/IF @OWNER IS NULL\s+INSERT INTO dbo\.AICONV/);
    expect(query).toMatch(/UPDATE dbo\.AICONV\s+SET PREVIEW = @PREVIEW, UPDDAT = SYSUTCDATETIME\(\)/);
    expect(query).toMatch(/INSERT INTO dbo\.AIMSG[\s\S]*'user', @QUESTION[\s\S]*'assistant', @REPLY/);
    expect(inputs.CONVID.value).toBe(CONVID);
    expect(inputs.USRID.value).toBe(12);
    expect(inputs.APPCOD.value).toBe("FSA");
    expect(inputs.TITLE.value).toBe("Quel est le statut du dossier ?");
    expect(inputs.PREVIEW.value).toBe("Le dossier est validé.");
    expect(inputs.QUESTION.value).toBe("Quel est le statut du dossier ?");
    expect(inputs.REPLY.value).toBe("Le dossier est **validé**.");
    expect(inputs.ASKDAT.value).toBe(askedAt);
  });

  it("réponses écartées par le garde-fou : écrites dans AIGUARD, rattachées à la réponse", async () => {
    runQuery
      .mockResolvedValueOnce({ recordset: [{ SAVED: true, REPLY_MSGID: 42 }] })
      .mockResolvedValueOnce({ rowsAffected: [2] });
    const at = new Date("2026-12-07T10:15:00.123Z");

    const saved = await buildHistory().saveExchange({
      conversationId: CONVID,
      USRID: 12,
      question: "oui",
      reply: "Ticket créé.",
      rejected: [
        { action: "retry", content: "Souhaitez-vous que je crée ce ticket ?", detail: "Appelle creer_ticket.", at },
        { action: "inconnue", content: "ignorée" },
        { action: "replace", content: "  ", detail: "vide : ignorée" },
        { action: "call", content: "Parfait !", detail: null, at },
      ],
    });

    expect(saved).toBe(true);
    expect(runQuery.mock.calls[0][0].query).toMatch(/SCOPE_IDENTITY\(\)[\s\S]*REPLY_MSGID/);
    const { query, inputs } = runQuery.mock.calls[1][0];
    expect(query).toMatch(/INSERT INTO dbo\.AIGUARD[\s\S]*OPENJSON\(@GUARD\)/);
    expect(inputs.MSGID.value).toBe(42);
    expect(JSON.parse(inputs.GUARD.value)).toEqual([
      { action: "retry", content: "Souhaitez-vous que je crée ce ticket ?", detail: "Appelle creer_ticket.", at: "2026-12-07T10:15:00.123" },
      { action: "call", content: "Parfait !", detail: null, at: "2026-12-07T10:15:00.123" },
    ]);
  });

  it("sans réponse écartée, aucune écriture dans AIGUARD", async () => {
    runQuery.mockResolvedValue({ recordset: [{ SAVED: true, REPLY_MSGID: 42 }] });
    await buildHistory().saveExchange({ conversationId: CONVID, USRID: 12, question: "a", reply: "b", rejected: [] });
    expect(runQuery).toHaveBeenCalledTimes(1);
  });

  it("échec d'écriture dans AIGUARD : l'échange reste enregistré", async () => {
    runQuery
      .mockResolvedValueOnce({ recordset: [{ SAVED: true, REPLY_MSGID: 42 }] })
      .mockRejectedValueOnce(new Error("Invalid object name 'dbo.AIGUARD'."));

    const saved = await buildHistory().saveExchange({
      conversationId: CONVID,
      USRID: 12,
      question: "a",
      reply: "b",
      rejected: [{ action: "retry", content: "x", detail: "y" }],
    });

    expect(saved).toBe(true);
  });

  it("refuse d'écrire dans la conversation d'un autre utilisateur", async () => {
    runQuery.mockResolvedValue({ recordset: [{ SAVED: false }] });

    const saved = await buildHistory().saveExchange({
      conversationId: CONVID,
      USRID: 99,
      question: "Bonjour",
      reply: "Bonjour !",
    });

    expect(saved).toBe(false);
    expect(call().query).toMatch(
      /IF @OWNER IS NOT NULL AND \(@OWNER <> @USRID OR @OWNER_APPCOD <> @APPCOD\)\s+BEGIN\s+ROLLBACK TRANSACTION/,
    );
  });
});

describe("core/services/ai.history :: isolation entre utilisateurs", () => {
  beforeEach(() => vi.clearAllMocks());

  it("la liste ne porte que sur l'utilisateur, l'application et les conversations non expirées", async () => {
    const updatedAt = new Date("2026-12-02T10:00:00Z");
    runQuery.mockResolvedValue({
      recordset: [
        { CONVID: CONVID.toUpperCase(), TITLE: "Titre", PREVIEW: "Aperçu", UPDDAT: updatedAt },
        { CONVID: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE", TITLE: "Sans aperçu", PREVIEW: null, UPDDAT: updatedAt },
      ],
    });

    const list = await buildHistory(15).listConversations(12);

    const { query, inputs } = call();
    expect(query).toMatch(/c\.USRID = @USRID AND c\.APPCOD = @APPCOD/);
    expect(query).toMatch(/c\.UPDDAT >= DATEADD\(DAY, -@DAYS, SYSUTCDATETIME\(\)\)/);
    expect(query).toMatch(/ORDER BY c\.UPDDAT DESC/);
    expect(inputs.USRID.value).toBe(12);
    expect(inputs.APPCOD.value).toBe("FSA");
    expect(inputs.DAYS.value).toBe(15);
    expect(list).toEqual([
      { id: CONVID, title: "Titre", updatedAt, preview: "Aperçu" },
      { id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", title: "Sans aperçu", updatedAt },
    ]);
  });

  it("charge les messages dans l'ordre, filtrés sur le propriétaire", async () => {
    const createdAt = new Date("2026-12-02T10:00:00Z");
    runQuery.mockResolvedValue({
      recordset: [
        { MSGID: 1, ROLE: "user", CONTENT: "Question", CREDAT: createdAt },
        { MSGID: 2, ROLE: "assistant", CONTENT: "Réponse", CREDAT: createdAt },
      ],
    });

    const messages = await buildHistory().getConversation(12, CONVID);

    const { query, inputs } = call();
    expect(query).toMatch(/c\.USRID = @USRID AND c\.APPCOD = @APPCOD/);
    expect(query).toMatch(/ORDER BY m\.MSGID/);
    expect(inputs.USRID.value).toBe(12);
    expect(inputs.CONVID.value).toBe(CONVID);
    expect(messages).toEqual([
      { id: "1", role: "user", content: "Question", createdAt },
      { id: "2", role: "assistant", content: "Réponse", createdAt },
    ]);
  });

  it("conversation d'un autre utilisateur ou expirée : AI_CONVERSATION_NOT_FOUND", async () => {
    runQuery.mockResolvedValue({ recordset: [] });
    await expect(buildHistory().getConversation(12, CONVID)).rejects.toThrow(
      "AI_CONVERSATION_NOT_FOUND",
    );
  });

  it("supprime seulement une conversation de l'utilisateur", async () => {
    runQuery.mockResolvedValue({ rowsAffected: [1] });
    await expect(buildHistory().deleteConversation(12, CONVID)).resolves.toBe(true);

    const { query, inputs } = call();
    expect(query).toMatch(/DELETE FROM dbo\.AICONV\s+WHERE CONVID = @CONVID AND USRID = @USRID AND APPCOD = @APPCOD/);
    expect(inputs.USRID.value).toBe(12);
  });

  it("suppression de la conversation d'un autre utilisateur : AI_CONVERSATION_NOT_FOUND", async () => {
    runQuery.mockResolvedValue({ rowsAffected: [0] });
    await expect(buildHistory().deleteConversation(99, CONVID)).rejects.toThrow(
      "AI_CONVERSATION_NOT_FOUND",
    );
  });
});

describe("core/services/ai.history :: purge", () => {
  beforeEach(() => vi.clearAllMocks());

  it("supprime par lots les conversations inactives jusqu'à un lot incomplet", async () => {
    runQuery
      .mockResolvedValueOnce({ rowsAffected: [2] })
      .mockResolvedValueOnce({ rowsAffected: [2] })
      .mockResolvedValueOnce({ rowsAffected: [1] });

    const total = await buildHistory(30).purgeExpired({ batchSize: 2 });

    expect(total).toBe(5);
    expect(runQuery).toHaveBeenCalledTimes(3);
    const { query, inputs } = call();
    expect(query).toMatch(/DELETE TOP \(@BATCH\) FROM dbo\.AICONV/);
    expect(query).toMatch(/APPCOD = @APPCOD/);
    expect(query).toMatch(/UPDDAT < DATEADD\(DAY, -@DAYS, SYSUTCDATETIME\(\)\)/);
    expect(inputs.DAYS.value).toBe(30);
    expect(inputs.BATCH.value).toBe(2);
    expect(inputs.APPCOD.value).toBe("FSA");
  });

  it("utilise la durée de conservation configurée par défaut", async () => {
    runQuery.mockResolvedValue({ rowsAffected: [0] });

    await expect(buildHistory(7).purgeExpired()).resolves.toBe(0);
    expect(call().inputs.DAYS.value).toBe(7);
  });
});
