import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";

vi.mock("../../../core/services/ai.service.js", () => ({
  chatCompletion: vi.fn(),
}));

const { chatCompletion } = await import("../../../core/services/ai.service.js");
const { runAssistant, serializeToolResult } = await import(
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

describe("core/services/ai.agent :: serializeToolResult", () => {
  it("tronque les résultats trop longs", () => {
    const text = serializeToolResult({ data: "x".repeat(20_000) });
    expect(text.length).toBeLessThan(8200);
    expect(text).toContain("résultat tronqué");
  });
});
