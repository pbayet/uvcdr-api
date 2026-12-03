import { logger } from "../../config/logger.config.js";
import { chatCompletion } from "./ai.service.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA générique (tool calling)

   Boucle "modèle → outils → modèle" commune à toutes les applications.
   Chaque application fournit un MODULE :
     {
       name: "fsa",
       tools: [ { name, description, parameters, schema, run, canUse? } ],
       buildSystemPrompt({ user, pageContext, signal }) => string,
     }
   - parameters : JSON Schema envoyé au modèle (format OpenAI) ;
   - schema     : schéma zod qui valide les arguments AVANT exécution ;
   - run(args, { user, signal, addAction, messages }) : lecture des
     données, avec les droits de `user` (jamais de SQL fourni par le
     modèle) ; `messages` = conversation reçue du front (texte seul) ;
   - canUse(user) : facultatif, masque l'outil à l'utilisateur.

   Actions d'interface : un outil peut demander au front une action SANS
   effet sur les données (ex. ouvrir un dossier à l'écran) via
   `addAction({ type, ... })`. Elles sont renvoyées avec la réponse
   (`actions`) et exécutées par le front ; l'outil doit avoir vérifié les
   droits avant de les ajouter. Une seule action par type est gardée (la
   dernière), pour qu'une réponse n'ouvre pas plusieurs écrans.

   Garde-fous :
   - au plus MAX_TURNS appels au modèle ; au dernier, les outils ne sont
     plus proposés pour l'obliger à répondre avec ce qu'il a ;
   - arguments parsés puis validés par zod ;
   - résultats sérialisés et tronqués (MAX_TOOL_RESULT_CHARS) ;
   - une erreur d'outil est loguée et renvoyée au modèle sous forme de
     message neutre, sans détail technique ;
   - le signal d'annulation est vérifié avant chaque appel.
═══════════════════════════════════════════════════════════════ */

const MAX_TURNS = 5;
const MAX_TOOL_RESULT_CHARS = 8000;

const NEUTRAL_TOOL_ERROR =
  "Les données n'ont pas pu être récupérées pour le moment. Dis-le simplement à l'utilisateur, sans inventer de réponse.";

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
  { user, signal, moduleName, addAction, messages },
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
 * @returns {Promise<{ content: string, actions: object[] }>} Texte de la
 *   réponse et actions d'interface demandées par les outils.
 */
export async function runAssistant({
  module,
  user,
  messages,
  pageContext,
  instructions,
  signal,
}) {
  const moduleName = module?.name ?? "?";

  const modulePrompt = await module.buildSystemPrompt({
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
    if (action?.type) actions.set(action.type, action);
  };
  const result = (content) => ({ content, actions: [...actions.values()] });

  const conversation = [
    { role: "system", content: systemPrompt },
    ...messages.map(({ role, content }) => ({ role, content })),
  ];

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    signal?.throwIfAborted();

    const isLastTurn = turn === MAX_TURNS;
    const reply = await chatCompletion({
      messages: conversation,
      tools: isLastTurn ? undefined : toolDefinitions,
      signal,
    });

    if (!reply.tool_calls?.length || isLastTurn) {
      if (reply.content) return result(reply.content);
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

    for (const call of toolCalls) {
      const content = await executeToolCall(call, toolsByName, {
        user,
        signal,
        moduleName,
        addAction,
        messages,
      });
      conversation.push({ role: "tool", tool_call_id: call.id, content });
    }
  }

  // Inatteignable (le dernier tour renvoie ou lève), gardé par sécurité.
  throw new Error("AI_UNAVAILABLE");
}
