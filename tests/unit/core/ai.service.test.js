import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { chatCompletion } = await import("../../../core/services/ai.service.js");

/** Réponse SSE au format OpenAI, découpée en morceaux arbitraires. */
function sseResponse(chunks, { splitAt = 7 } = {}) {
  const text =
    chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join("") +
    "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += splitAt) {
        controller.enqueue(bytes.slice(i, i + splitAt));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const delta = (d, extra = {}) => ({ choices: [{ index: 0, delta: d, finish_reason: null }], ...extra });
const finish = (reason, usage) => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }], usage });

describe("core/services/ai.service :: chatCompletion", () => {
  beforeEach(() => {
    process.env.AI_API_URL = "http://ia.test/api";
    process.env.AI_API_KEY = "sk-test";
    process.env.AI_MODEL = "modele-test";
    delete process.env.AI_MAX_TOKENS;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("mode normal : stream false et max_tokens par défaut (500)", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ choices: [{ message: { content: "Salut" }, finish_reason: "stop" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const reply = await chatCompletion({ messages: [{ role: "user", content: "Bonjour" }] });

    expect(reply).toEqual({ role: "assistant", content: "Salut" });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.stream).toBe(false);
    expect(body.max_tokens).toBe(500);
  });

  it("AI_MAX_TOKENS=0 : pas de limite envoyée", async () => {
    process.env.AI_MAX_TOKENS = "0";
    const fetchMock = vi.fn(async () =>
      Response.json({ choices: [{ message: { content: "Salut" } }] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await chatCompletion({ messages: [] });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("max_tokens");
  });

  it("streaming : transmet le texte et reconstitue la réponse", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        delta({ role: "assistant", content: "Bon" }),
        delta({ content: "jour " }),
        delta({ content: "à toi" }),
        finish("stop", { prompt_tokens: 10, completion_tokens: 3 }),
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const parts = [];

    const reply = await chatCompletion({ messages: [], onDelta: (t) => parts.push(t) });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body).stream).toBe(true);
    expect(parts).toEqual(["Bon", "jour ", "à toi"]);
    expect(reply).toEqual({ role: "assistant", content: "Bonjour à toi" });
  });

  it("streaming : appels d'outils reconstitués par index", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([
          delta({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "meteo", arguments: '{"vil' } }] }),
          delta({ tool_calls: [{ index: 0, function: { arguments: 'le":"Paris"}' } }] }),
          delta({ tool_calls: [{ index: 1, id: "c2", function: { name: "heure", arguments: "{}" } }] }),
          finish("tool_calls"),
        ]),
      ),
    );

    const reply = await chatCompletion({ messages: [], onDelta: () => {} });

    expect(reply.content).toBeNull();
    expect(reply.tool_calls).toEqual([
      { id: "c1", type: "function", function: { name: "meteo", arguments: '{"ville":"Paris"}' } },
      { id: "c2", type: "function", function: { name: "heure", arguments: "{}" } },
    ]);
  });

  it("streaming : réponse coupée par la limite de tokens", async () => {
    process.env.AI_MAX_TOKENS = "3";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([
          delta({ content: "Un deux trois" }),
          finish("length", { prompt_tokens: 10, completion_tokens: 3 }),
        ]),
      ),
    );

    const reply = await chatCompletion({ messages: [], onDelta: () => {} });

    expect(reply.truncated).toBe("max_tokens");
  });

  it("réponse coupée sous la limite de tokens : contexte plein", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          choices: [{ message: { content: "Avec" }, finish_reason: "length" }],
          usage: { completion_tokens: 12 },
        }),
      ),
    );

    const reply = await chatCompletion({ messages: [] });

    expect(reply.truncated).toBe("context");
  });

  it("streaming : une erreur dans le flux lève AI_UNAVAILABLE", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([delta({ content: "Bon" }), { error: { message: "panne" } }]),
      ),
    );

    await expect(chatCompletion({ messages: [], onDelta: () => {} })).rejects.toThrow(
      "AI_UNAVAILABLE",
    );
  });

  it("streaming : une erreur HTTP est lue en JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ detail: "Modèle absent" }, { status: 400 })),
    );

    await expect(chatCompletion({ messages: [], onDelta: () => {} })).rejects.toThrow(
      "AI_UNAVAILABLE",
    );
  });
});
