import { EOL } from "node:os";
import path from "node:path";
import { appendFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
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
     AI_MAX_TOKENS (optionnel, défaut 500) longueur max d'une réponse du
                   modèle (max_tokens). À ~7 tokens/s pour un modèle 8B,
                   500 tokens ≈ 70 s de rédaction ; une liste de 10 tickets
                   en fait ~350. 0 = pas de limite.
     AI_LOG_PROMPT (optionnel, défaut false) true = affiche dans la console
                   (stdout seulement, jamais dans les fichiers de log) tout
                   ce qui est envoyé au modèle : messages complets et
                   définitions des outils. Contient les questions des
                   utilisateurs : à réserver au développement.
     AI_PROMPT_FILE (optionnel, défaut false) true = écrit la même chose,
                   suivie de la réponse du modèle, dans logs/ai-prompts/ :
                   un fichier horodaté par appel (30 derniers gardés) et
                   dernier.md pour le dernier appel. Dossier ignoré par git
                   et par nodemon. Développement seulement.

   Chaque appel journalise aussi (niveau debug) la taille de ce qui est
   envoyé, par partie, et le nombre réel de tokens compté par le serveur
   (usage.prompt_tokens), à comparer à AI_NUM_CTX.

   Streaming : avec `onDelta`, la réponse est demandée en flux
   (stream: true) et chaque morceau de texte est transmis dès son arrivée.
   Le message renvoyé à la fin est le même qu'en mode normal.
═══════════════════════════════════════════════════════════════ */

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_NUM_CTX = 16_384;
const DEFAULT_MAX_TOKENS = 500;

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
  const numCtx = readCount("AI_NUM_CTX", DEFAULT_NUM_CTX);
  const maxTokens = readCount("AI_MAX_TOKENS", DEFAULT_MAX_TOKENS);
  return { url, key, model, timeout, numCtx, maxTokens };
}

/** Entier positif lu dans le .env (absent = `fallback`, 0 = désactivé). */
function readCount(name, fallback) {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  return Math.max(0, Math.trunc(Number(raw) || 0));
}

/**
 * Lit une réponse en flux (SSE au format OpenAI : `data: {chunk}` puis
 * `data: [DONE]`) et reconstitue l'équivalent d'une réponse normale.
 * Les appels d'outils arrivent par morceaux, reliés par leur `index`.
 * @param {Response} response
 * @param {(text: string) => void} onDelta
 */
async function readStream(response, onDelta) {
  let content = "";
  const toolCalls = [];
  let finishReason = null;
  let usage = null;

  const handleChunk = (chunk) => {
    if (chunk?.error) {
      const detail = chunk.error?.message ?? JSON.stringify(chunk.error);
      throw Object.assign(new Error("AI_STREAM_ERROR"), { detail });
    }
    if (chunk?.usage) usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string" && delta.content) {
      content += delta.content;
      onDelta(delta.content);
    }
    for (const [position, part] of (delta.tool_calls ?? []).entries()) {
      const index = Number.isInteger(part?.index) ? part.index : position;
      const call = (toolCalls[index] ??= {
        id: "",
        type: "function",
        function: { name: "", arguments: "" },
      });
      if (part.id) call.id = part.id;
      if (part.type) call.type = part.type;
      if (part.function?.name) call.function.name += part.function.name;
      const args = part.function?.arguments;
      if (typeof args === "string") call.function.arguments += args;
      else if (args && typeof args === "object")
        call.function.arguments = JSON.stringify(args);
    }
  };

  const decoder = new TextDecoder();
  let buffer = "";
  const handleLine = (line) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return; // ligne incomplète ou de service : ignorée
    }
    handleChunk(chunk);
  };

  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      handleLine(buffer.slice(0, newline).replace(/\r$/, ""));
      buffer = buffer.slice(newline + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer) handleLine(buffer.replace(/\r$/, ""));

  return {
    usage,
    choices: [
      {
        finish_reason: finishReason,
        message: {
          role: "assistant",
          content,
          tool_calls: toolCalls.filter(Boolean),
        },
      },
    ],
  };
}

/** Ordre de grandeur en tokens (≈ 4 caractères par token). */
const approxTokens = (chars) => Math.round(chars / 4);

const contentLength = (m) =>
  (typeof m?.content === "string" ? m.content.length : 0) +
  (m?.tool_calls ? JSON.stringify(m.tool_calls).length : 0);

/**
 * Taille de ce qui part au modèle, par partie : prompt système, historique
 * (questions / réponses), résultats d'outils, définitions des outils.
 */
function describeRequest(messages, tools) {
  const parts = { system: 0, user: 0, assistant: 0, tool: 0 };
  for (const m of messages) {
    if (m?.role in parts) parts[m.role] += contentLength(m);
  }
  const toolsChars = tools?.length ? JSON.stringify(tools).length : 0;
  const total = Object.values(parts).reduce((a, b) => a + b, 0) + toolsChars;
  const fmt = (chars) => `${chars} car. (~${approxTokens(chars)} tk)`;
  return (
    `${messages.length} message(s) — système ${fmt(parts.system)}, ` +
    `questions ${fmt(parts.user)}, réponses ${fmt(parts.assistant)}, ` +
    `résultats d'outils ${fmt(parts.tool)}, ` +
    `${tools?.length ?? 0} outil(s) ${fmt(toolsChars)} — total ${fmt(total)}`
  );
}

const isEnabled = (name) =>
  /^(1|true|yes|on)$/i.test(process.env[name]?.trim() ?? "");

/** Dossier des copies du prompt (AI_PROMPT_FILE), ignoré par git et nodemon. */
const PROMPT_DIR = path.resolve("logs", "ai-prompts");
/** Copie du dernier appel, toujours au même endroit. */
const LAST_PROMPT_FILE = path.join(PROMPT_DIR, "dernier.md");
/** Nombre de fichiers horodatés conservés. */
const PROMPT_FILES_KEPT = 30;

/** Tout ce qui est envoyé au modèle, en texte lisible. */
function formatPrompt(messages, tools, model) {
  const line = "═".repeat(78);
  const out = [
    line,
    `[AI] Requête envoyée à ${model} — ${new Date().toISOString()}`,
    describeRequest(messages, tools),
    line,
  ];
  messages.forEach((m, i) => {
    const source = m.tool_call_id ? ` (résultat de ${m.tool_call_id})` : "";
    out.push(
      "",
      `── [${i + 1}/${messages.length}] ${m.role}${source} — ${contentLength(m)} car. ──`,
    );
    if (typeof m.content === "string" && m.content) out.push(m.content);
    if (m.tool_calls?.length) {
      out.push(`tool_calls : ${JSON.stringify(m.tool_calls, null, 2)}`);
    }
  });
  if (tools?.length) {
    out.push(
      "",
      `── Outils (${tools.length}) — ${JSON.stringify(tools).length} car. ──`,
      JSON.stringify(tools, null, 2),
    );
  }
  out.push(line);
  return out.join(EOL);
}

/**
 * Copie de la requête dans logs/ai-prompts/ : un fichier horodaté par appel
 * (les PROMPT_FILES_KEPT derniers) et dernier.md. Jamais bloquant : une
 * erreur d'écriture est seulement signalée.
 * @returns {Promise<string | null>} Chemin du fichier horodaté.
 */
async function writePromptFile(text) {
  try {
    await mkdir(PROMPT_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_");
    const file = path.join(PROMPT_DIR, `${stamp}.md`);
    await writeFile(file, text + EOL, "utf8");
    await writeFile(LAST_PROMPT_FILE, text + EOL, "utf8");

    const old = (await readdir(PROMPT_DIR))
      .filter((f) => f !== path.basename(LAST_PROMPT_FILE) && f.endsWith(".md"))
      .sort()
      .slice(0, -PROMPT_FILES_KEPT);
    await Promise.all(old.map((f) => rm(path.join(PROMPT_DIR, f), { force: true })));
    return file;
  } catch (err) {
    logger.warn(`[AI] Copie du prompt impossible : ${err.message}`);
    return null;
  }
}

/** Ajoute la réponse du modèle au fichier du prompt (et à dernier.md). */
async function appendResponseFile(file, text) {
  if (!file) return;
  try {
    await appendFile(file, text, "utf8");
    await appendFile(LAST_PROMPT_FILE, text, "utf8");
  } catch (err) {
    logger.warn(`[AI] Copie de la réponse impossible : ${err.message}`);
  }
}

function formatResponse({ status, ms, usage, message, finishReason }) {
  const line = "═".repeat(78);
  const out = [
    "",
    line,
    `[AI] Réponse — HTTP ${status}, ${ms} ms, finish_reason=${finishReason ?? "?"}, ` +
      `tokens : ${usage?.prompt_tokens ?? "?"} en entrée, ${usage?.completion_tokens ?? "?"} en sortie`,
    line,
  ];
  if (typeof message?.content === "string" && message.content) out.push(message.content);
  if (message?.tool_calls?.length) {
    out.push(`tool_calls : ${JSON.stringify(message.tool_calls, null, 2)}`);
  }
  return out.join(EOL) + EOL;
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
 * @param {(text: string) => void} [options.onDelta] Streaming : reçoit chaque
 *   morceau de texte dès que le modèle l'écrit (cf. en-tête).
 * @returns {Promise<{ role: "assistant", content: string | null, tool_calls?: AiToolCall[], truncated?: "max_tokens" | "context" }>}
 *   `truncated` : réponse coupée, par la limite AI_MAX_TOKENS ou par le
 *   contexte plein.
 */
export async function chatCompletion({ messages, tools, signal, onDelta }) {
  const { url, key, model, timeout, numCtx, maxTokens } = getConfig();
  const stream = typeof onDelta === "function";

  logger.debug(`[AI] Envoi au modèle : ${describeRequest(messages, tools)}`);
  const logToConsole = isEnabled("AI_LOG_PROMPT");
  const logToFile = isEnabled("AI_PROMPT_FILE");
  let promptFile = null;
  if (logToConsole || logToFile) {
    const text = formatPrompt(messages, tools, `${model} (num_ctx=${numCtx || "défaut serveur"})`);
    // console.log et non logger : le prompt complet ne doit pas aller dans
    // les fichiers de log rotatifs (données des utilisateurs, volume).
    if (logToConsole) console.log(EOL + text);
    if (logToFile) promptFile = await writePromptFile(text);
  }
  const startedAt = Date.now();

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
        stream,
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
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
  if (stream && response.ok && response.body) {
    try {
      payload = await readStream(response, onDelta);
    } catch (err) {
      if (signal?.aborted) throw err;
      const reason = timeoutSignal.aborted
        ? `délai de ${timeout} ms dépassé`
        : (err.detail ?? err.message);
      logger.error(`[AI] Réponse en flux interrompue (${url}) : ${reason}`);
      throw new Error("AI_UNAVAILABLE");
    }
  } else {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  }

  if (promptFile) {
    await appendResponseFile(
      promptFile,
      formatResponse({
        status: response.status,
        ms: Date.now() - startedAt,
        usage: payload?.usage,
        message: payload?.choices?.[0]?.message ?? {
          content: JSON.stringify(payload?.detail ?? payload?.error ?? payload),
        },
        finishReason: payload?.choices?.[0]?.finish_reason,
      }),
    );
  }

  if (!response.ok) {
    const detail =
      payload?.detail ?? payload?.error?.message ?? payload?.message ?? "";
    logger.error(
      `[AI] Échec /chat/completions — HTTP ${response.status}${detail ? ` : ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`,
    );
    throw new Error("AI_UNAVAILABLE");
  }

  const usage = payload?.usage;
  logger.debug(
    `[AI] Réponse du modèle en ${Date.now() - startedAt} ms — tokens : ${usage?.prompt_tokens ?? "?"} en entrée, ${usage?.completion_tokens ?? "?"} en sortie (num_ctx=${numCtx || "défaut serveur"}).`,
  );

  const message = payload?.choices?.[0]?.message;
  const content =
    typeof message?.content === "string" && message.content.trim()
      ? message.content.trim()
      : null;
  const toolCalls = Array.isArray(message?.tool_calls)
    ? message.tool_calls.filter((call) => call?.function?.name)
    : [];

  // Réponse coupée : limite AI_MAX_TOKENS atteinte, ou contexte plein
  // (num_ctx trop petit). Journalisé pour pouvoir ajuster ces réglages.
  const finishReason = payload?.choices?.[0]?.finish_reason ?? null;
  let truncated = null;
  if (finishReason === "length") {
    truncated =
      maxTokens && Number(usage?.completion_tokens) >= maxTokens
        ? "max_tokens"
        : "context";
    logger.warn(
      `[AI] Réponse du modèle tronquée (${truncated === "max_tokens" ? `limite de ${maxTokens} tokens atteinte` : "contexte plein"}, ${usage?.prompt_tokens ?? "?"} tokens en entrée, num_ctx=${numCtx || "défaut serveur"}).`,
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
    ...(truncated ? { truncated } : {}),
  };
}
