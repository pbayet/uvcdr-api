import { logger } from "../../config/logger.config.js";

/* ═══════════════════════════════════════════════════════════════
   IA interne (Open WebUI, API compatible OpenAI)

   L'appel part du serveur et non du front :
   - la clé (AI_API_KEY) reste dans le .env de l'API, jamais dans le
     bundle JS livré au navigateur ;
   - le serveur IA est en http sur le réseau interne : un appel direct
     depuis une page https serait bloqué (contenu mixte), et Open WebUI
     ne renvoie pas forcément les en-têtes CORS.

   Variables (.env racine) :
     AI_API_URL   ex : http://vm-ia.uvcdr.fr:3000/api
     AI_API_KEY   clé Open WebUI (sk-...)
     AI_MODEL     ex : ministral-3:8b
     AI_TIMEOUT_MS (optionnel, défaut 180000 : un modèle 8B met plus d'une
                   minute à rédiger une réponse en liste)
     AI_NUM_CTX    (optionnel, défaut 16384) fenêtre de contexte demandée à
                   Ollama (options.num_ctx). Sans elle, Ollama garde sa
                   valeur par défaut (2048 tokens) et COUPE le début de la
                   conversation : le prompt système et les outils de
                   l'assistant (~7000 tokens) disparaissent, le modèle
                   n'appelle plus les outils, invente des tickets et ses
                   réponses s'arrêtent au milieu d'une phrase. 0 = ne rien
                   envoyer (valeur réglée dans Open WebUI).
═══════════════════════════════════════════════════════════════ */

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_NUM_CTX = 16_384;

/**
 * Appel d'outil demandé par le modèle (format OpenAI).
 * @typedef {{ id: string, type: "function", function: { name: string, arguments: string } }} AiToolCall
 */

/**
 * Message d'une conversation. `content` peut être null pour un message
 * assistant qui ne fait qu'appeler des outils ; un message "tool" porte le
 * résultat d'un outil et l'id de l'appel correspondant (`tool_call_id`).
 * @typedef {{
 *   role: "system" | "user" | "assistant" | "tool",
 *   content: string | null,
 *   tool_calls?: AiToolCall[],
 *   tool_call_id?: string,
 * }} AiMessage
 */

/**
 * Définition d'un outil au format OpenAI.
 * @typedef {{ type: "function", function: { name: string, description: string, parameters: object } }} AiToolDefinition
 */

function getConfig() {
  const url = process.env.AI_API_URL?.trim().replace(/\/+$/, "");
  const key = process.env.AI_API_KEY?.trim();
  const model = process.env.AI_MODEL?.trim();
  if (!url || !key || !model) throw new Error("AI_NOT_CONFIGURED");

  const timeout = Number(process.env.AI_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const rawCtx = process.env.AI_NUM_CTX?.trim();
  const numCtx =
    rawCtx === undefined || rawCtx === ""
      ? DEFAULT_NUM_CTX
      : Math.max(0, Math.trunc(Number(rawCtx) || 0));
  return { url, key, model, timeout, numCtx };
}

/**
 * Envoie une conversation au modèle et renvoie son message de réponse.
 *
 * Avec `tools`, le modèle peut répondre par des appels d'outils
 * (`tool_calls`) au lieu d'un texte : `content` vaut alors souvent null, ce
 * qui est valide. On ne lève AI_UNAVAILABLE que si la réponse n'a ni texte
 * ni appel d'outil.
 *
 * @param {object} options
 * @param {AiMessage[]} options.messages Conversation (system / user / assistant / tool).
 * @param {AiToolDefinition[]} [options.tools] Outils proposés au modèle (format OpenAI).
 * @param {AbortSignal} [options.signal] Annulation (ex : client déconnecté).
 * @returns {Promise<{ role: "assistant", content: string | null, tool_calls?: AiToolCall[], truncated?: true }>}
 */
export async function chatCompletion({ messages, tools, signal }) {
  const { url, key, model, timeout, numCtx } = getConfig();

  const timeoutSignal = AbortSignal.timeout(timeout);
  const combined = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;

  let response;
  try {
    response = await fetch(`${url}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        ...(numCtx ? { options: { num_ctx: numCtx } } : {}),
        ...(tools?.length ? { tools, tool_choice: "auto" } : {}),
      }),
      signal: combined,
    });
  } catch (err) {
    // Annulation par le client : rien à signaler, on laisse remonter.
    if (signal?.aborted) throw err;
    const reason = timeoutSignal.aborted
      ? `délai de ${timeout} ms dépassé`
      : err.message;
    logger.error(`[AI] Serveur IA injoignable (${url}) : ${reason}`);
    throw new Error("AI_UNAVAILABLE");
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const detail =
      payload?.detail ?? payload?.error?.message ?? payload?.message ?? "";
    logger.error(
      `[AI] Échec /chat/completions — HTTP ${response.status}${detail ? ` : ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`,
    );
    throw new Error("AI_UNAVAILABLE");
  }

  const message = payload?.choices?.[0]?.message;
  const content =
    typeof message?.content === "string" && message.content.trim()
      ? message.content.trim()
      : null;
  const toolCalls = Array.isArray(message?.tool_calls)
    ? message.tool_calls.filter((call) => call?.function?.name)
    : [];

  // Réponse coupée : contexte plein (num_ctx trop petit) ou limite de
  // tokens atteinte. Journalisé pour pouvoir ajuster AI_NUM_CTX.
  const finishReason = payload?.choices?.[0]?.finish_reason ?? null;
  if (finishReason === "length") {
    logger.warn(
      `[AI] Réponse du modèle tronquée (finish_reason=length, ${payload?.usage?.prompt_tokens ?? "?"} tokens en entrée, num_ctx=${numCtx || "défaut serveur"}).`,
    );
  }

  if (!content && !toolCalls.length) {
    logger.error("[AI] Réponse du modèle vide ou au format inattendu.");
    throw new Error("AI_UNAVAILABLE");
  }

  return {
    role: "assistant",
    content,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    ...(finishReason === "length" ? { truncated: true } : {}),
  };
}
