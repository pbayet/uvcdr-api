import { logger } from "../../config/logger.config.js";
import { chatCompletion } from "./ai.service.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA générique (tool calling)

   Boucle "modèle → outils → modèle" commune à toutes les applications.
   Chaque application fournit un MODULE :
     {
       name: "fsa",
       tools: [ { name, description, parameters, schema, run, canUse? } ],
       systemPrompt: string,
       buildContext({ user, pageContext, signal }) => string,
     }
   - systemPrompt : partie FIXE du prompt (identité, consignes,
     connaissances), identique pour tous les utilisateurs ;
   - buildContext : partie VARIABLE (utilisateur, date, fiche ouverte),
     jointe au DERNIER message de l'utilisateur, pas au message system
     (cf. « Cache du modèle »).
   Ancienne forme encore acceptée : buildSystemPrompt(...) => string, tout
   dans le message system (le cache ne sert alors qu'à un même contexte).
   - parameters : JSON Schema envoyé au modèle (format OpenAI) ;
   - schema     : schéma zod qui valide les arguments AVANT exécution ;
   - run(args, { user, signal, addAction, messages }) : lecture des
     données, avec les droits de `user` (jamais de SQL fourni par le
     modèle) ; `messages` = conversation reçue du front (texte seul) ;
   - canUse(user) : facultatif, masque l'outil à l'utilisateur.
   Et, facultatif :
     reviewReply({ content, executed, messages, user, pageContext }) => null
       | { retry: "consigne" , fallback?: "texte" } | { replace: "texte" }
       | { call: { name, args }, fallback?: "texte" }
       | { retry, fallbackCall: { name, args }, fallback? }
   - executed : outils réellement exécutés pendant CETTE requête
     ([{ name, args, result }], result = objet renvoyé par run) ;
   - retry : la réponse est écartée et le modèle relancé UNE fois avec la
     consigne (message system) ; si ce n'est plus possible (dernier tour,
     relance déjà faite), `fallback` remplace la réponse s'il est fourni ;
   - replace : la réponse est remplacée telle quelle ;
   - call : la réponse est écartée et l'outil est exécuté par le serveur
     (arguments validés par zod comme un appel du modèle), puis le modèle
     reformule à partir du résultat. Pour une demande non ambiguë qu'un
     petit modèle ne transforme pas en appel d'outil. Une fois par requête.
   - fallbackCall : avec retry, appel fait par le serveur (comme `call`)
     si le modèle relancé ne s'est toujours pas conformé.
   Sert aux garde-fous déterministes d'un module (ex. ticketing : un petit
   modèle qui annonce une création sans avoir appelé l'outil).

   Actions d'interface : un outil peut demander au front une action SANS
   effet sur les données (ex. ouvrir un dossier à l'écran) via
   `addAction({ type, ... })`. Elles sont renvoyées avec la réponse
   (`actions`) et exécutées par le front ; l'outil doit avoir vérifié les
   droits avant de les ajouter. Une seule action par type est gardée (la
   dernière), pour qu'une réponse n'ouvre pas plusieurs écrans. En
   streaming, chaque action est aussi transmise dès son ajout
   ({ type: "action", action }), pour que le front l'exécute sans attendre
   la fin de la réponse ; la liste finale (`actions`) reste celle qui fait foi.

   Garde-fous :
   - au plus MAX_TURNS appels au modèle ; au dernier, les outils ne sont
     plus proposés pour l'obliger à répondre avec ce qu'il a ;
   - arguments parsés puis validés par zod ;
   - résultats sérialisés et tronqués (MAX_TOOL_RESULT_CHARS) ;
   - une erreur d'outil est loguée et renvoyée au modèle sous forme de
     message neutre, sans détail technique ;
   - le signal d'annulation est vérifié avant chaque appel ;
   - l'historique envoyé au modèle est limité aux messages les plus récents
     (MAX_HISTORY_CHARS) : une longue conversation remplirait la fenêtre de
     contexte du modèle, qui perdrait alors son prompt système et ses outils ;
   - une réponse coupée par le modèle (contexte plein) est signalée à
     l'utilisateur au lieu d'être rendue telle quelle.

   Réponse fournie par l'outil : quand TOUS les outils d'un tour renvoient
   un `texte_a_afficher` (ex. récapitulatif à confirmer de creer_ticket ou
   modifier_ticket, ou confirmation après le « oui »), ce texte est renvoyé
   directement, sans rappeler le modèle. Le modèle n'aurait fait que le
   recopier (un appel de plus, ~60 s pour un modèle 8B). Sans ce raccourci,
   une création enchaînait jusqu'à 3 appels (~3 min) et dépassait le délai
   du reverse proxy (502).

   Et, facultatif aussi :
     beforeModel({ messages, user, pageContext }) => null | { call: { name, args } }
   Appel d'outil fait par le serveur AVANT le premier appel au modèle, pour
   une demande sans ambiguïté (ex. ticketing : « oui » à un récapitulatif).
   Si l'outil renvoie un `texte_a_afficher`, la requête se termine sans
   aucun appel au modèle ; sinon le modèle répond avec ce résultat.

   Streaming (facultatif, `onEvent`) : le texte du modèle est transmis au
   fur et à mesure ({ type: "delta", text }). Quand ce texte ne sera pas la
   réponse (le modèle appelle finalement un outil, ou le garde-fou écarte
   la réponse et relance), { type: "reset" } demande de l'effacer. La
   réponse renvoyée à la fin reste la seule qui fait foi : elle remplace
   ce qui a été affiché (garde-fou, texte fourni par un outil…).
   Texte écrit avant un appel d'outil (ex. « J'ouvre la fiche de
   Bruno ») : { type: "status", text } le renvoie au front pour qu'il
   l'affiche comme une action en cours (bulle distincte d'une réponse)
   pendant l'exécution de l'outil.
   Pour que cette annonce ne s'affiche pas d'abord comme une réponse
   (« flash »), le début du texte est retenu quand le modèle peut appeler
   un outil : il n'est transmis qu'une fois sûr d'être une réponse, au
   premier saut de ligne ou passé STREAM_HOLD_CHARS caractères (une
   annonce tient en une phrase courte). Un appel d'outil arrivé avant
   donne alors juste le { type: "status" }, sans delta ni reset ; une
   réponse courte arrive d'un bloc avec la réponse finale.
   Les actions d'interface sont aussi transmises en cours de route
   ({ type: "action", action }, cf. « Actions d'interface »).

   Cache du modèle : Ollama ne recalcule pas le début du prompt resté
   identique depuis l'appel précédent (un seul emplacement de cache sur le
   serveur). Le modèle ministral-3-unis:8b (variante de ministral-3:8b)
   place les outils juste après le message system, au lieu de les placer
   avant la dernière question. Le début du prompt, message system fixe puis
   outils (~2000 tokens), est donc le même pour toutes les questions d'un
   module. Tout ce qui varie (utilisateur, date, fiche ouverte) va dans le
   dernier message de l'utilisateur. Mesuré sur le serveur : 2 à 3 s pour
   choisir un outil au lieu de 9 à 13 s. Ne rien mettre de variable dans
   systemPrompt (ni dans `instructions`). Un second message system pour le
   contexte a été essayé : aucun gain mesuré (Open WebUI les fusionne
   sans doute en un seul).
═══════════════════════════════════════════════════════════════ */

const MAX_TURNS = 5;
const MAX_TOOL_RESULT_CHARS = 8000;
/** Texte retenu au début d'un tour où le modèle peut appeler un outil
 *  (cf. en-tête, streaming). */
const STREAM_HOLD_CHARS = 160;
/**
 * Taille max (caractères) de l'historique envoyé au modèle, dernier message
 * compris : ~5000 tokens, à côté du prompt système, des outils et de leurs
 * résultats (cf. AI_NUM_CTX, core/services/ai.service.js).
 */
export const MAX_HISTORY_CHARS = 16_000;

/** Mention ajoutée à une réponse coupée, selon la cause (cf. ai.service.js). */
const TRUNCATED_NOTICES = {
  context:
    "\n\n_(Réponse interrompue : la conversation est devenue trop longue. Ouvre une nouvelle conversation pour continuer.)_",
  max_tokens:
    "\n\n_(Réponse interrompue : elle devenait trop longue. Précise ta demande pour une réponse plus courte.)_",
};

/** Relances du modèle demandées par reviewReply, par requête. */
const MAX_REVIEWS = 1;

const NEUTRAL_TOOL_ERROR =
  "Les données n'ont pas pu être récupérées pour le moment. Dis-le simplement à l'utilisateur, sans inventer de réponse.";

/**
 * Consigne de relance du garde-fou, envoyée comme message "user" : marquée
 * comme venant du système pour que le modèle ne la prenne pas pour une
 * demande de l'utilisateur.
 */
export const retryMessage = (instruction) =>
  `[Consigne du système, pas de l'utilisateur — ne la cite pas] Ta réponse précédente n'a pas été affichée. ${instruction}`;

/**
 * Texte à afficher tel quel si toutes les entrées (outils exécutés pendant un
 * tour, autant que d'appels) portent un `texte_a_afficher` ; sinon null.
 * Avec plusieurs textes, ils sont mis bout à bout.
 */
export function directReplyText(entries, callCount) {
  if (!entries.length || entries.length !== callCount) return null;
  const texts = entries.map(({ result }) =>
    typeof result?.texte_a_afficher === "string" &&
    result.texte_a_afficher.trim()
      ? result.texte_a_afficher.trim()
      : null,
  );
  return texts.every(Boolean) ? texts.join("\n\n") : null;
}

/**
 * Joint le contexte variable (cf. « Cache du modèle ») au dernier message
 * de l'utilisateur, marqué comme venant de l'application.
 */
export function withContext(content, context) {
  if (!context?.trim()) return content;
  return `[Contexte transmis par l'application, pas écrit par l'utilisateur — ne le cite pas]\n${context.trim()}\n\n[Message de l'utilisateur]\n${content ?? ""}`;
}

/** Prompt fixe et contexte variable d'un module (cf. en-tête). */
async function buildPrompt(module, options) {
  if (module.buildContext || module.systemPrompt != null) {
    return {
      system: String(module.systemPrompt ?? ""),
      context: module.buildContext ? await module.buildContext(options) : "",
    };
  }
  return { system: await module.buildSystemPrompt(options), context: "" };
}

/** Format OpenAI d'un outil du module. */
function toToolDefinition(tool) {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

/** Sérialise le résultat d'un outil et le tronque si besoin. */
export function serializeToolResult(result) {
  let text;
  try {
    text =
      typeof result === "string" ? result : JSON.stringify(result ?? null);
  } catch {
    text = String(result);
  }
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}… [résultat tronqué : demande une recherche plus précise]`;
}

/**
 * Garde les messages les plus récents dans la limite de `maxChars` (le
 * dernier, la question en cours, est toujours gardé). La conversation
 * envoyée commence toujours par un message de l'utilisateur.
 */
export function trimHistory(messages = [], maxChars = MAX_HISTORY_CHARS) {
  const kept = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const size = String(messages[i]?.content ?? "").length;
    if (kept.length && total + size > maxChars) break;
    kept.unshift(messages[i]);
    total += size;
  }
  while (kept.length > 1 && kept[0].role !== "user") kept.shift();
  return kept;
}

/** Arguments JSON envoyés par le modèle ("" ou absent = aucun argument). */
function parseArguments(raw) {
  if (raw == null || raw === "") return {};
  if (typeof raw === "object") return raw;
  return JSON.parse(raw);
}

/**
 * Exécute un appel d'outil et renvoie le texte à transmettre au modèle.
 * Ne lève jamais, sauf annulation par le client.
 */
async function executeToolCall(
  call,
  toolsByName,
  { user, signal, moduleName, addAction, messages, record },
) {
  const name = call?.function?.name;
  const tool = toolsByName.get(name);
  if (!tool) {
    return serializeToolResult({
      erreur: `Outil inconnu : ${name}. Utilise uniquement les outils proposés.`,
    });
  }

  let args;
  try {
    args = parseArguments(call.function.arguments);
  } catch {
    return serializeToolResult({
      erreur: "Arguments illisibles (JSON attendu). Réessaie avec des arguments valides.",
    });
  }

  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) {
    // Chemins des champs en cause : de quoi corriger l'appel, sans détail
    // technique.
    const champs = [
      ...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(racine)")),
    ];
    return serializeToolResult({
      erreur: `Paramètres invalides : ${champs.join(", ")}. Corrige l'appel.`,
    });
  }

  const startedAt = Date.now();
  try {
    signal?.throwIfAborted();
    const result = await tool.run(parsed.data, {
      user,
      signal,
      addAction,
      messages,
    });
    logger.info(
      `[AI][${moduleName}] Outil ${name} exécuté (${Date.now() - startedAt} ms)`,
    );
    record?.({ name, args: parsed.data, result });
    return serializeToolResult(result);
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err?.message === "DATA_NOT_FOUND") {
      return serializeToolResult({ resultat: "Aucune donnée trouvée." });
    }
    logger.error(
      `[AI][${moduleName}] Échec de l'outil ${name} : ${err?.message ?? err}`,
    );
    return serializeToolResult({ erreur: NEUTRAL_TOOL_ERROR });
  }
}

/**
 * Fait répondre l'assistant d'un module à une conversation.
 *
 * @param {object} options
 * @param {{ name: string, tools: object[], buildSystemPrompt: Function }} options.module
 * @param {object} options.user Utilisateur connecté (identité + droits), construit par l'appelant.
 * @param {{ role: "user" | "assistant", content: string }[]} options.messages Conversation venant du front.
 * @param {object} [options.pageContext] Contexte de la page ouverte (non fiable : à revérifier côté serveur).
 * @param {string} [options.instructions] Consignes de format des réponses
 *   (ex. AI_CHAT_RESPONSE_FORMAT de @uvcdr/unisson), ajoutées au message
 *   system APRÈS le prompt du module.
 * @param {AbortSignal} [options.signal] Annulation (client déconnecté).
 * @param {(event: { type: "delta", text: string } | { type: "reset" } | { type: "status", text: string } | { type: "action", action: object }) => void} [options.onEvent]
 *   Streaming de la réponse (cf. en-tête).
 * @returns {Promise<{ content: string, actions: object[], rejected: object[] }>}
 *   Texte de la réponse, actions d'interface demandées par les outils et
 *   réponses du modèle écartées par le garde-fou ({ action, content,
 *   detail, at }, cf. table AIGUARD).
 */
export async function runAssistant({
  module,
  user,
  messages,
  pageContext,
  instructions,
  signal,
  onEvent,
}) {
  const moduleName = module?.name ?? "?";

  // Texte du tour en cours déjà transmis au client (streaming) : à effacer
  // s'il n'est pas la réponse (cf. en-tête).
  let streamed = false;
  // Début du texte retenu tant qu'il peut n'être que l'annonce d'un appel
  // d'outil (cf. en-tête) ; `holding` est réglé à chaque tour.
  let holding = false;
  let held = "";
  const onDelta = onEvent
    ? (text) => {
        if (holding) {
          held += text;
          if (!/\S[^\S\n]*\n/.test(held) && held.length < STREAM_HOLD_CHARS) return;
          holding = false;
          text = held;
          held = "";
        }
        streamed = true;
        onEvent({ type: "delta", text });
      }
    : undefined;
  const discardStreamed = () => {
    if (!streamed) return;
    streamed = false;
    onEvent({ type: "reset" });
  };

  const { system: modulePrompt, context } = await buildPrompt(module, {
    user,
    pageContext,
    signal,
  });
  const systemPrompt = instructions?.trim()
    ? `${modulePrompt}\n\n## Format des réponses\n${instructions.trim()}`
    : modulePrompt;

  const tools = (module.tools ?? []).filter(
    (tool) => !tool.canUse || tool.canUse(user),
  );
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  const toolDefinitions = tools.map(toToolDefinition);

  // Actions d'interface, une par type (cf. en-tête)
  const actions = new Map();
  const addAction = (action) => {
    if (!action?.type) return;
    actions.set(action.type, action);
    onEvent?.({ type: "action", action });
  };
  // Réponses du modèle écartées par le garde-fou (enregistrées avec
  // l'échange, cf. ai.history.service.js) : { action, content, detail }.
  const rejected = [];
  const reject = (action, content, detail) =>
    rejected.push({ action, content, detail: detail ?? null, at: new Date() });
  const result = (content) => ({
    content,
    actions: [...actions.values()],
    rejected,
  });

  // Outils exécutés pendant cette requête (cf. reviewReply)
  const executed = [];
  const record = (entry) => executed.push(entry);
  let reviewsLeft = MAX_REVIEWS;
  let forcedCallsLeft = 1;

  const history = trimHistory(messages).map(({ role, content }) => ({
    role,
    content,
  }));
  // Contexte variable joint à la question en cours (cf. « Cache du modèle »).
  const lastUser = history.findLastIndex((m) => m.role === "user");
  if (lastUser >= 0) {
    history[lastUser].content = withContext(history[lastUser].content, context);
  }
  const conversation = [{ role: "system", content: systemPrompt }, ...history];

  /**
   * Appel d'outil fait par le serveur (beforeModel, garde-fou) : ajouté à la
   * conversation comme un appel du modèle. Renvoie le texte à afficher tel
   * quel si l'outil en fournit un (cf. directReplyText), sinon null.
   */
  const runServerCall = async (forced, id) => {
    const call = {
      id,
      type: "function",
      function: {
        name: forced.name,
        arguments: JSON.stringify(forced.args ?? {}),
      },
    };
    conversation.push({ role: "assistant", content: null, tool_calls: [call] });
    const before = executed.length;
    const content = await executeToolCall(call, toolsByName, {
      user,
      signal,
      moduleName,
      addAction,
      messages,
      record,
    });
    conversation.push({ role: "tool", tool_call_id: call.id, content });
    return directReplyText(executed.slice(before), 1);
  };

  // Demande sans ambiguïté traitée par le serveur avant tout appel au modèle
  // (cf. en-tête, beforeModel).
  const early = module.beforeModel
    ? await module.beforeModel({ messages, user, pageContext })
    : null;
  if (early?.call?.name && toolsByName.has(early.call.name)) {
    signal?.throwIfAborted();
    logger.info(
      `[AI][${moduleName}] Appel de ${early.call.name} par le serveur, avant le modèle.`,
    );
    const text = await runServerCall(early.call, "server_0");
    if (text) return result(text);
  }

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    signal?.throwIfAborted();

    const isLastTurn = turn === MAX_TURNS;
    holding = !isLastTurn && toolDefinitions.length > 0;
    held = "";
    const reply = await chatCompletion({
      messages: conversation,
      tools: isLastTurn ? undefined : toolDefinitions,
      signal,
      onDelta,
    });
    holding = false;

    if (!reply.tool_calls?.length || isLastTurn) {
      if (reply.content && module.reviewReply) {
        const review = await module.reviewReply({
          content: reply.content,
          executed,
          messages,
          user,
          pageContext,
        });
        if (review?.replace) {
          reject("replace", reply.content, review.replace);
          logger.warn(`[AI][${moduleName}] Réponse remplacée par le garde-fou.`);
          return result(review.replace);
        }
        // fallbackCall : appel fait par le serveur quand la relance du
        // modèle (retry) n'est plus possible.
        const forced =
          review?.call ??
          (review?.retry && reviewsLeft === 0 ? review.fallbackCall : undefined);
        if (forced && !isLastTurn && forcedCallsLeft > 0) {
          forcedCallsLeft--;
          reject("call", reply.content, JSON.stringify({ name: forced.name, args: forced.args ?? {} }));
          logger.warn(
            `[AI][${moduleName}] Garde-fou : appel de ${forced.name} par le serveur.`,
          );
          discardStreamed();
          const text = await runServerCall(forced, `forced_${turn}`);
          if (text) return result(text);
          continue;
        }
        if (review?.call && review.fallback) {
          reject("fallback", reply.content, review.fallback);
          logger.warn(`[AI][${moduleName}] Réponse remplacée par le garde-fou.`);
          return result(review.fallback);
        }
        if (review?.retry) {
          if (!isLastTurn && reviewsLeft > 0) {
            reviewsLeft--;
            reject("retry", reply.content, review.retry);
            logger.warn(
              `[AI][${moduleName}] Réponse écartée par le garde-fou, relance du modèle.`,
            );
            discardStreamed();
            // Consigne en message "user" et non "system" : les modèles
            // Mistral (ministral) ne lisent pas un message system placé
            // après une réponse et se contentaient de prolonger leur
            // réponse écartée (relance inutile, ~35 s).
            conversation.push(
              { role: "assistant", content: reply.content },
              { role: "user", content: retryMessage(review.retry) },
            );
            continue;
          }
          if (review.fallback) {
            reject("fallback", reply.content, review.fallback);
            logger.warn(`[AI][${moduleName}] Réponse remplacée par le garde-fou.`);
            return result(review.fallback);
          }
        }
      }
      if (reply.content) {
        const notice = reply.truncated
          ? (TRUNCATED_NOTICES[reply.truncated] ?? TRUNCATED_NOTICES.context)
          : "";
        return result(`${reply.content}${notice}`);
      }
      // Action demandée mais aucun texte : réponse minimale plutôt qu'une
      // erreur (l'action, elle, a bien été vérifiée par l'outil).
      if (actions.size) return result("C'est fait.");
      logger.error(
        `[AI][${moduleName}] Aucune réponse texte après ${turn} tour(s).`,
      );
      throw new Error("AI_UNAVAILABLE");
    }

    // Certains serveurs omettent l'id : on en fournit un pour relier
    // chaque résultat à son appel.
    // Texte écrit avant l'appel d'outil : ce n'est pas la réponse, mais
    // l'annonce de l'action en cours (cf. en-tête).
    const announced = onEvent ? (reply.content?.trim() ?? "") : "";
    discardStreamed();
    if (announced) onEvent({ type: "status", text: announced });
    const toolCalls = reply.tool_calls.map((call, index) => ({
      ...call,
      id: call.id || `call_${turn}_${index}`,
      type: call.type || "function",
    }));

    conversation.push({
      role: "assistant",
      content: reply.content,
      tool_calls: toolCalls,
    });

    const executedBefore = executed.length;
    for (const call of toolCalls) {
      const content = await executeToolCall(call, toolsByName, {
        user,
        signal,
        moduleName,
        addAction,
        messages,
        record,
      });
      conversation.push({ role: "tool", tool_call_id: call.id, content });
    }

    // Texte fourni par l'outil : affiché tel quel, sans rappeler le modèle
    // (cf. en-tête).
    const directText = directReplyText(
      executed.slice(executedBefore),
      toolCalls.length,
    );
    if (directText) {
      logger.info(
        `[AI][${moduleName}] Texte de l'outil renvoyé sans rappeler le modèle.`,
      );
      return result(directText);
    }
  }

  // Inatteignable (le dernier tour renvoie ou lève), gardé par sécurité.
  throw new Error("AI_UNAVAILABLE");
}
