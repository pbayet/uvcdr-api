import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";

vi.mock("../../../core/services/ai.service.js", () => ({
  chatCompletion: vi.fn(),
}));

const { chatCompletion } = await import("../../../core/services/ai.service.js");
const {
  runAssistant,
  withContext,
  serializeToolResult,
  trimHistory,
  retryMessage,
  directReplyText,
} = await import(
  "../../../core/services/ai.agent.js"
);

/** Module de test : un outil "echo" et un outil réservé. */
function makeModule(run = vi.fn(async ({ texte }) => ({ texte }))) {
  return {
    name: "test",
    buildSystemPrompt: vi.fn(async () => "PROMPT"),
    tools: [
      {
        name: "echo",
        description: "Renvoie le texte.",
        parameters: { type: "object", properties: { texte: { type: "string" } } },
        schema: z.object({ texte: z.string().max(10) }),
        run,
      },
      {
        name: "reserve",
        description: "Outil réservé.",
        parameters: { type: "object", properties: {} },
        schema: z.object({}),
        canUse: (user) => user.admin === true,
        run: vi.fn(),
      },
    ],
  };
}

const toolCall = (name, args, id = "c1") => ({
  role: "assistant",
  content: null,
  tool_calls: [
    { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
  ],
});

const messages = [{ role: "user", content: "Bonjour" }];

describe("core/services/ai.agent :: runAssistant", () => {
  beforeEach(() => {
    chatCompletion.mockReset();
  });

  it("prompt fixe en system, contexte joint à la dernière question (cache du modèle)", async () => {
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Salut" });
    const { buildSystemPrompt: _legacy, ...base } = makeModule();
    const CONTEXT = "## Contexte\n- Utilisateur : Alice";
    const module = {
      ...base,
      systemPrompt: "FIXE",
      buildContext: vi.fn(async () => CONTEXT),
    };
    const history = [
      { role: "user", content: "Avant" },
      { role: "assistant", content: "Réponse" },
      { role: "user", content: "Bonjour" },
    ];

    await runAssistant({ module, user: {}, messages: history, pageContext: { id: 1 } });

    expect(module.buildContext).toHaveBeenCalledWith(
      expect.objectContaining({ pageContext: { id: 1 } }),
    );
    const sent = chatCompletion.mock.calls[0][0].messages;
    expect(sent[0]).toEqual({ role: "system", content: "FIXE" });
    expect(sent[1]).toEqual({ role: "user", content: "Avant" });
    expect(sent[3].content).toBe(withContext("Bonjour", CONTEXT));
    expect(sent[3].content).toContain("- Utilisateur : Alice");
    expect(sent[3].content.endsWith("Bonjour")).toBe(true);
    // Les messages du front ne sont pas modifiés.
    expect(history[2].content).toBe("Bonjour");
  });

  it("renvoie directement la réponse texte du modèle", async () => {
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Salut" });
    const module = makeModule();

    const { content, actions } = await runAssistant({ module, user: {}, messages });

    expect(content).toBe("Salut");
    expect(actions).toEqual([]);
    const call = chatCompletion.mock.calls[0][0];
    expect(call.messages[0]).toEqual({ role: "system", content: "PROMPT" });
    // Outil filtré par canUse
    expect(call.tools.map((t) => t.function.name)).toEqual(["echo"]);
  });

  it("exécute l'outil demandé et renvoie son résultat avec tool_call_id", async () => {
    const run = vi.fn(async ({ texte }) => ({ texte }));
    chatCompletion
      .mockResolvedValueOnce(toolCall("echo", { texte: "abc" }))
      .mockResolvedValueOnce({ role: "assistant", content: "Fini" });

    const { content } = await runAssistant({
      module: makeModule(run),
      user: { id: 1 },
      messages,
    });

    expect(content).toBe("Fini");
    expect(run).toHaveBeenCalledWith({ texte: "abc" }, expect.objectContaining({ user: { id: 1 } }));
    const second = chatCompletion.mock.calls[1][0].messages;
    expect(second.at(-1)).toEqual({
      role: "tool",
      tool_call_id: "c1",
      content: JSON.stringify({ texte: "abc" }),
    });
  });

  it("refuse des arguments invalides sans exécuter l'outil", async () => {
    const run = vi.fn();
    chatCompletion
      .mockResolvedValueOnce(toolCall("echo", { texte: "beaucoup trop long" }))
      .mockResolvedValueOnce({ role: "assistant", content: "Ok" });

    await runAssistant({ module: makeModule(run), user: {}, messages });

    expect(run).not.toHaveBeenCalled();
    const toolMsg = chatCompletion.mock.calls[1][0].messages.at(-1);
    expect(toolMsg.content).toContain("Paramètres invalides");
  });

  it("n'expose pas le détail technique d'une erreur d'outil", async () => {
    const run = vi.fn(async () => {
      throw new Error("ConnectionError: login failed for SQL user");
    });
    chatCompletion
      .mockResolvedValueOnce(toolCall("echo", { texte: "a" }))
      .mockResolvedValueOnce({ role: "assistant", content: "Désolé" });

    await runAssistant({ module: makeModule(run), user: {}, messages });

    const toolMsg = chatCompletion.mock.calls[1][0].messages.at(-1);
    expect(toolMsg.content).not.toContain("SQL");
    expect(toolMsg.content).toContain("n'ont pas pu être récupérées");
  });

  it("refuse un outil masqué par canUse", async () => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("reserve", {}))
      .mockResolvedValueOnce({ role: "assistant", content: "Ok" });
    const module = makeModule();

    await runAssistant({ module, user: { admin: false }, messages });

    expect(module.tools[1].run).not.toHaveBeenCalled();
    const toolMsg = chatCompletion.mock.calls[1][0].messages.at(-1);
    expect(toolMsg.content).toContain("Outil inconnu");
  });

  it("s'arrête après 5 tours, le dernier sans outils", async () => {
    chatCompletion.mockImplementation(async ({ tools }) =>
      tools ? toolCall("echo", { texte: "x" }) : { role: "assistant", content: "Synthèse" },
    );

    const { content } = await runAssistant({ module: makeModule(), user: {}, messages });

    expect(content).toBe("Synthèse");
    expect(chatCompletion).toHaveBeenCalledTimes(5);
    expect(chatCompletion.mock.calls[4][0].tools).toBeUndefined();
  });

  it("renvoie les actions d'interface demandées par les outils (une par type)", async () => {
    const run = vi.fn(async ({ texte }, { addAction }) => {
      addAction({ type: "OPEN", id: texte });
      return { ok: true };
    });
    chatCompletion
      .mockResolvedValueOnce(toolCall("echo", { texte: "a" }, "c1"))
      .mockResolvedValueOnce(toolCall("echo", { texte: "b" }, "c2"))
      .mockResolvedValueOnce({ role: "assistant", content: null, tool_calls: undefined });

    const { content, actions } = await runAssistant({
      module: makeModule(run),
      user: {},
      messages,
    });

    expect(actions).toEqual([{ type: "OPEN", id: "b" }]);
    // Pas de texte mais une action : réponse minimale plutôt qu'une erreur
    expect(content).toBe("C'est fait.");
  });

  it("respecte l'annulation", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      runAssistant({ module: makeModule(), user: {}, messages, signal: controller.signal }),
    ).rejects.toThrow();
    expect(chatCompletion).not.toHaveBeenCalled();
  });
});

describe("core/services/ai.agent :: reviewReply (garde-fou du module)", () => {
  beforeEach(() => {
    chatCompletion.mockReset();
  });

  it("relance le modèle avec la consigne, en lui passant les outils exécutés", async () => {
    const module = makeModule();
    module.reviewReply = vi.fn(({ content, executed }) =>
      content === "Fait !" && !executed.length ? { retry: "Appelle echo." } : null,
    );
    chatCompletion
      .mockResolvedValueOnce({ role: "assistant", content: "Fait !" })
      .mockResolvedValueOnce(toolCall("echo", { texte: "abc" }))
      .mockResolvedValueOnce({ role: "assistant", content: "Vraiment fait." });

    const { content } = await runAssistant({ module, user: {}, messages });

    expect(content).toBe("Vraiment fait.");
    // Même tableau que les appels suivants : on cherche la consigne.
    const sent = chatCompletion.mock.calls[1][0].messages;
    // Consigne en message "user" (les modèles Mistral ignorent un message
    // system placé après une réponse).
    const at = sent.findIndex(
      (m) => m.role === "user" && m.content === retryMessage("Appelle echo."),
    );
    expect(at).toBeGreaterThan(0);
    expect(sent[at - 1]).toEqual({ role: "assistant", content: "Fait !" });
    expect(module.reviewReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        executed: [{ name: "echo", args: { texte: "abc" }, result: { texte: "abc" } }],
      }),
    );
  });

  it("une seule relance, puis la réponse de repli", async () => {
    const module = makeModule();
    module.reviewReply = vi.fn(() => ({ retry: "Appelle echo.", fallback: "Rien n'a été fait." }));
    chatCompletion.mockResolvedValue({ role: "assistant", content: "Fait !" });

    const { content } = await runAssistant({ module, user: {}, messages });

    expect(content).toBe("Rien n'a été fait.");
    expect(chatCompletion).toHaveBeenCalledTimes(2);
  });

  it("call : l'outil est exécuté par le serveur, puis le modèle reformule", async () => {
    const module = makeModule();
    module.reviewReply = vi.fn(({ executed }) =>
      executed.length ? null : { call: { name: "echo", args: { texte: "forcé" } } },
    );
    chatCompletion
      .mockResolvedValueOnce({ role: "assistant", content: "Je ne sais pas." })
      .mockResolvedValueOnce({ role: "assistant", content: "Écho : forcé." });

    const { content } = await runAssistant({ module, user: {}, messages });

    expect(content).toBe("Écho : forcé.");
    const sent = chatCompletion.mock.calls[1][0].messages;
    const tool = sent.find((m) => m.role === "tool");
    expect(JSON.parse(tool.content)).toEqual({ texte: "forcé" });
    expect(module.reviewReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        executed: [{ name: "echo", args: { texte: "forcé" }, result: { texte: "forcé" } }],
      }),
    );
  });

  it("replace : réponse remplacée sans relance", async () => {
    const module = makeModule();
    module.reviewReply = vi.fn(() => ({ replace: "Remplacée." }));
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Fait !" });

    expect((await runAssistant({ module, user: {}, messages })).content).toBe("Remplacée.");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });
});

describe("core/services/ai.agent :: texte fourni par l'outil", () => {
  beforeEach(() => {
    chatCompletion.mockReset();
  });

  const RECAP = "Je vais créer ce ticket :\n- Titre : « Test »\n\nJe le crée ?";
  const pending = vi.fn(async () => ({
    cree: false,
    a_confirmer: true,
    message: "Recopie texte_a_afficher.",
    texte_a_afficher: RECAP,
  }));

  it("renvoie texte_a_afficher sans rappeler le modèle", async () => {
    chatCompletion.mockResolvedValueOnce(toolCall("echo", { texte: "abc" }));

    const { content } = await runAssistant({ module: makeModule(pending), user: {}, messages });

    expect(content).toBe(RECAP);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it("call du garde-fou : récapitulatif renvoyé sans reformulation", async () => {
    const module = makeModule(pending);
    module.reviewReply = vi.fn(() => ({ call: { name: "echo", args: { texte: "x" } } }));
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Je vais le créer." });

    const { content } = await runAssistant({ module, user: {}, messages });

    expect(content).toBe(RECAP);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it("un résultat ordinaire rappelle le modèle", async () => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("echo", { texte: "abc" }))
      .mockResolvedValueOnce({ role: "assistant", content: "Fini" });

    const { content } = await runAssistant({ module: makeModule(), user: {}, messages });

    expect(content).toBe("Fini");
    expect(chatCompletion).toHaveBeenCalledTimes(2);
  });

  it("directReplyText : tous les appels du tour doivent fournir un texte", () => {
    const recap = { result: { a_confirmer: true, texte_a_afficher: "A" } };
    const done = { result: { cree: true, texte_a_afficher: "B" } };
    const other = { result: { cree: true } };
    expect(directReplyText([recap], 1)).toBe("A");
    expect(directReplyText([recap, done], 2)).toBe("A\n\nB");
    expect(directReplyText([recap, other], 2)).toBeNull();
    // Un appel en échec (non enregistré) : on laisse le modèle répondre.
    expect(directReplyText([recap], 2)).toBeNull();
    expect(directReplyText([], 0)).toBeNull();
  });

  it("beforeModel : outil appelé sans aucun appel au modèle", async () => {
    const module = makeModule(pending);
    module.beforeModel = vi.fn(() => ({ call: { name: "echo", args: { texte: "oui" } } }));

    const { content } = await runAssistant({ module, user: {}, messages });

    expect(content).toBe(RECAP);
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(pending).toHaveBeenCalledWith({ texte: "oui" }, expect.anything());
  });

  it("beforeModel : sans texte de l'outil, le modèle répond avec le résultat", async () => {
    const module = makeModule();
    module.beforeModel = vi.fn(() => ({ call: { name: "echo", args: { texte: "abc" } } }));
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Écho : abc." });

    const { content } = await runAssistant({ module, user: {}, messages });

    expect(content).toBe("Écho : abc.");
    const sent = chatCompletion.mock.calls[0][0].messages;
    expect(JSON.parse(sent.find((m) => m.role === "tool").content)).toEqual({ texte: "abc" });
  });

  it("beforeModel : outil masqué par canUse ignoré", async () => {
    const module = makeModule();
    module.beforeModel = vi.fn(() => ({ call: { name: "reserve", args: {} } }));
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Salut" });

    expect((await runAssistant({ module, user: {}, messages })).content).toBe("Salut");
    expect(module.tools[1].run).not.toHaveBeenCalled();
  });
});

describe("core/services/ai.agent :: réponses écartées (rejected)", () => {
  beforeEach(() => {
    chatCompletion.mockReset();
  });

  it("aucune intervention → rejected vide", async () => {
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Bonjour." });
    expect((await runAssistant({ module: makeModule(), user: {}, messages })).rejected).toEqual([]);
  });

  it("relance puis repli : les deux réponses écartées, dans l'ordre", async () => {
    const module = makeModule();
    module.reviewReply = vi.fn(() => ({ retry: "Appelle echo.", fallback: "Rien n'a été fait." }));
    chatCompletion
      .mockResolvedValueOnce({ role: "assistant", content: "Fait !" })
      .mockResolvedValueOnce({ role: "assistant", content: "Fait, promis." });

    const { rejected } = await runAssistant({ module, user: {}, messages });

    expect(rejected).toEqual([
      { action: "retry", content: "Fait !", detail: "Appelle echo.", at: expect.any(Date) },
      { action: "fallback", content: "Fait, promis.", detail: "Rien n'a été fait.", at: expect.any(Date) },
    ]);
  });

  it("call et replace : appel d'outil (JSON) et texte de remplacement en détail", async () => {
    const module = makeModule();
    module.reviewReply = vi.fn(({ executed }) =>
      executed.length ? { replace: "Remplacée." } : { call: { name: "echo", args: { texte: "forcé" } } },
    );
    chatCompletion
      .mockResolvedValueOnce({ role: "assistant", content: "Je ne sais pas." })
      .mockResolvedValueOnce({ role: "assistant", content: "Écho." });

    const { content, rejected } = await runAssistant({ module, user: {}, messages });

    expect(content).toBe("Remplacée.");
    expect(rejected.map(({ action, content: c, detail }) => [action, c, detail])).toEqual([
      ["call", "Je ne sais pas.", JSON.stringify({ name: "echo", args: { texte: "forcé" } })],
      ["replace", "Écho.", "Remplacée."],
    ]);
  });

  it("fallbackCall : appel par le serveur quand la relance a échoué", async () => {
    const module = makeModule();
    module.reviewReply = vi.fn(({ executed }) =>
      executed.length
        ? null
        : { retry: "Appelle echo.", fallbackCall: { name: "echo", args: { texte: "repli" } } },
    );
    chatCompletion
      .mockResolvedValueOnce({ role: "assistant", content: "Non." })
      .mockResolvedValueOnce({ role: "assistant", content: "Toujours non." })
      .mockResolvedValueOnce({ role: "assistant", content: "Écho : repli." });

    const { content, rejected } = await runAssistant({ module, user: {}, messages });

    expect(content).toBe("Écho : repli.");
    expect(rejected.map((r) => r.action)).toEqual(["retry", "call"]);
  });
});

describe("core/services/ai.agent :: serializeToolResult", () => {
  it("tronque les résultats trop longs", () => {
    const text = serializeToolResult({ data: "x".repeat(20_000) });
    expect(text.length).toBeLessThan(8200);
    expect(text).toContain("résultat tronqué");
  });
});

describe("core/services/ai.agent :: contexte du modèle", () => {
  beforeEach(() => {
    chatCompletion.mockReset();
  });

  it("trimHistory garde les messages récents, commence par l'utilisateur", () => {
    const history = [
      { role: "user", content: "a".repeat(50) },
      { role: "assistant", content: "b".repeat(50) },
      { role: "user", content: "c".repeat(50) },
      { role: "assistant", content: "d".repeat(50) },
      { role: "user", content: "question" },
    ];
    const kept = trimHistory(history, 120);
    expect(kept.map((m) => m.content[0])).toEqual(["c", "d", "q"]);
    expect(trimHistory([{ role: "user", content: "x".repeat(500) }], 10)).toHaveLength(1);
  });

  it("n'envoie au modèle que l'historique récent", async () => {
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "ok" });
    const long = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `${i} `.padEnd(1000, "x"),
    }));
    await runAssistant({ module: makeModule(), user: {}, messages: [...long, { role: "user", content: "fin" }] });
    const sent = chatCompletion.mock.calls[0][0].messages;
    expect(sent.at(-1).content).toBe("fin");
    expect(sent.length).toBeLessThan(long.length);
    expect(sent[1].role).toBe("user");
  });

  it("réponse coupée par le modèle : signalée à l'utilisateur", async () => {
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Avec", truncated: true });
    const { content } = await runAssistant({ module: makeModule(), user: {}, messages });
    expect(content).toMatch(/^Avec/);
    expect(content).toMatch(/Réponse interrompue/);
  });

  it("réponse coupée par la limite de tokens : invite à préciser la demande", async () => {
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Avec", truncated: "max_tokens" });
    const { content } = await runAssistant({ module: makeModule(), user: {}, messages });
    expect(content).toMatch(/^Avec/);
    expect(content).toMatch(/Précise ta demande/);
  });
});

describe("core/services/ai.agent :: streaming (onEvent)", () => {
  beforeEach(() => {
    chatCompletion.mockReset();
  });

  /** Réponse du modèle qui « écrit » ses morceaux via onDelta. */
  const streamed = (parts, reply) => async ({ onDelta }) => {
    for (const part of parts) onDelta?.(part);
    return reply;
  };

  /** Réponse assez longue pour ne plus être retenue (cf. STREAM_HOLD_CHARS). */
  const LONG = "x".repeat(200);

  it("transmet le texte au fur et à mesure, une fois sûr d'être une réponse", async () => {
    chatCompletion.mockImplementationOnce(
      streamed(["Sal", "ut", LONG, " !"], { role: "assistant", content: `Salut${LONG} !` }),
    );
    const events = [];
    const { content } = await runAssistant({
      module: makeModule(),
      user: {},
      messages,
      onEvent: (event) => events.push(event),
    });
    expect(content).toBe(`Salut${LONG} !`);
    expect(events).toEqual([
      { type: "delta", text: `Salut${LONG}` },
      { type: "delta", text: " !" },
    ]);
  });

  it("libère le texte retenu au premier saut de ligne", async () => {
    chatCompletion.mockImplementationOnce(
      streamed(["\nVoici", " :", "\n- a"], { role: "assistant", content: "\nVoici :\n- a" }),
    );
    const events = [];
    await runAssistant({
      module: makeModule(),
      user: {},
      messages,
      onEvent: (event) => events.push(event),
    });
    expect(events).toEqual([
      { type: "delta", text: "\nVoici :\n- a" },
    ]);
  });

  it("réponse courte : rien de transmis avant la réponse finale", async () => {
    chatCompletion.mockImplementationOnce(
      streamed(["Sal", "ut"], { role: "assistant", content: "Salut" }),
    );
    const events = [];
    const { content } = await runAssistant({
      module: makeModule(),
      user: {},
      messages,
      onEvent: (event) => events.push(event),
    });
    expect(content).toBe("Salut");
    expect(events).toEqual([]);
  });

  it("sans onEvent, le modèle n'est pas appelé en flux", async () => {
    chatCompletion.mockResolvedValueOnce({ role: "assistant", content: "Salut" });
    await runAssistant({ module: makeModule(), user: {}, messages });
    expect(chatCompletion.mock.calls[0][0].onDelta).toBeUndefined();
  });

  it("annonce d'un appel d'outil : status seul, sans flash de réponse", async () => {
    chatCompletion
      .mockImplementationOnce(
        streamed(["Je ", "cherche"], { ...toolCall("echo", { texte: "a" }), content: "Je cherche" }),
      )
      .mockImplementationOnce(streamed([LONG], { role: "assistant", content: LONG }));
    const events = [];
    await runAssistant({
      module: makeModule(),
      user: {},
      messages,
      onEvent: (event) => events.push(event),
    });
    expect(events).toEqual([
      { type: "status", text: "Je cherche" },
      { type: "delta", text: LONG },
    ]);
  });

  it("long texte déjà transmis avant un appel d'outil : effacé puis status", async () => {
    chatCompletion
      .mockImplementationOnce(
        streamed([LONG], { ...toolCall("echo", { texte: "a" }), content: LONG }),
      )
      .mockImplementationOnce(streamed(["Trouvé"], { role: "assistant", content: "Trouvé" }));
    const events = [];
    await runAssistant({
      module: makeModule(),
      user: {},
      messages,
      onEvent: (event) => events.push(event),
    });
    expect(events).toEqual([
      { type: "delta", text: LONG },
      { type: "reset" },
      { type: "status", text: LONG },
    ]);
  });

  it("pas d'effacement ni de status quand rien n'a été écrit avant l'appel d'outil", async () => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("echo", { texte: "a" }))
      .mockImplementationOnce(streamed([LONG], { role: "assistant", content: LONG }));
    const events = [];
    await runAssistant({
      module: makeModule(),
      user: {},
      messages,
      onEvent: (event) => events.push(event),
    });
    expect(events.map((e) => e.type)).toEqual(["delta"]);
  });

  it("transmet l'action d'interface dès son ajout, avant le texte final", async () => {
    const run = vi.fn(async ({ texte }, { addAction }) => {
      addAction({ type: "OPEN", id: texte });
      return { texte };
    });
    chatCompletion
      .mockResolvedValueOnce(toolCall("echo", { texte: "a" }))
      .mockImplementationOnce(streamed([LONG], { role: "assistant", content: LONG }));
    const events = [];
    const { actions } = await runAssistant({
      module: makeModule(run),
      user: {},
      messages,
      onEvent: (event) => events.push(event),
    });
    expect(events).toEqual([
      { type: "action", action: { type: "OPEN", id: "a" } },
      { type: "delta", text: LONG },
    ]);
    expect(actions).toEqual([{ type: "OPEN", id: "a" }]);
  });

  it("efface la réponse écartée par le garde-fou avant la relance", async () => {
    const module = makeModule();
    const rejectedText = `Fait !${LONG}`;
    module.reviewReply = vi.fn(({ content }) =>
      content === rejectedText ? { retry: "Appelle echo." } : null,
    );
    chatCompletion
      .mockImplementationOnce(streamed([rejectedText], { role: "assistant", content: rejectedText }))
      .mockImplementationOnce(streamed([LONG], { role: "assistant", content: LONG }));
    const events = [];
    const { content } = await runAssistant({
      module,
      user: {},
      messages,
      onEvent: (event) => events.push(event),
    });
    expect(content).toBe(LONG);
    expect(events.map((e) => e.type)).toEqual(["delta", "reset", "delta"]);
  });

  it("réponse courte écartée par le garde-fou : rien à effacer", async () => {
    const module = makeModule();
    module.reviewReply = vi.fn(({ content }) =>
      content === "Fait !" ? { retry: "Appelle echo." } : null,
    );
    chatCompletion
      .mockImplementationOnce(streamed(["Fait !"], { role: "assistant", content: "Fait !" }))
      .mockImplementationOnce(streamed(["Bon"], { role: "assistant", content: "Bon" }));
    const events = [];
    const { content } = await runAssistant({
      module,
      user: {},
      messages,
      onEvent: (event) => events.push(event),
    });
    expect(content).toBe("Bon");
    expect(events).toEqual([]);
  });
});
