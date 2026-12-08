import { errorHandler } from "../middlewares/error.middleware.js";

/* ═══════════════════════════════════════════════════════════════
   Réponse en flux (Server-Sent Events) pour une requête longue
   (ex. assistant IA : texte transmis au fur et à mesure).

   Le flux n'est ouvert qu'au premier événement, ou au premier battement
   de cœur (HEARTBEAT_MS sans rien à envoyer) pour que le reverse proxy
   (IIS/ARR) ne coupe pas une requête qui attend encore le modèle. Tant
   qu'il n'est pas ouvert, la réponse reste une réponse JSON classique :
   une erreur de validation ou de droits garde son code HTTP, et une
   réponse sans événement (ex. texte fourni par un outil) part en JSON.

   Une fois le flux ouvert, le code HTTP est déjà parti (200) :
     event: <type>   data: <JSON>     (ex. delta, reset)
     event: done     data: <réponse finale> (= `data` de la réponse JSON)
     event: error    data: <même corps que errorHandler> ({ success: false, error })
   Côté IIS/ARR, la réponse n'est transmise au fil de l'eau qu'avec ces
   réglages de system.webServer/proxy, au niveau du serveur
   (applicationHost.config : la section est refusée dans un web.config) :
     responseBufferLimit="0"
     bufferChunkedResponses="false"  (sinon ARR garde toute la réponse
                                     chunked et l'envoie d'un bloc avec
                                     un Content-Length)
     minResponseBuffer="0"
   appcmd set config -section:system.webServer/proxy
     /responseBufferLimit:"0" /bufferChunkedResponses:"false"
     /minResponseBuffer:"0" /commit:apphost
   Sur la route du flux, couper aussi la compression dynamique
   (<urlCompression doDynamicCompression="false" />) et éviter les
   règles sortantes URL Rewrite, qui peuvent elles aussi retenir la
   réponse.
   Symptôme d'un tampon : réponse text/event-stream avec un
   Content-Length, texte affiché d'un seul coup.
═══════════════════════════════════════════════════════════════ */

const HEARTBEAT_MS = 15_000;

/** Le client demande-t-il une réponse en flux (Accept: text/event-stream) ? */
export const wantsEventStream = (req) =>
  String(req.headers?.accept ?? "").includes("text/event-stream");

/**
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @param {{ heartbeatMs?: number }} [options]
 */
export function createSseReply(req, res, { heartbeatMs = HEARTBEAT_MS } = {}) {
  let open = false;
  let closed = false;

  const openStream = () => {
    if (open) return;
    open = true;
    res.status(200);
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
  };

  const heartbeat = setInterval(() => {
    if (closed || res.writableEnded) return;
    openStream();
    res.write(": ping\n\n");
  }, heartbeatMs);
  heartbeat.unref?.();

  const close = () => {
    closed = true;
    clearInterval(heartbeat);
  };
  res.on("close", close);

  const write = (event, data) => {
    openStream();
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  /** Envoie un événement (ouvre le flux si besoin). */
  const send = (event, data) => {
    if (closed || res.writableEnded) return;
    write(event, data);
  };

  return {
    send,

    /** Réponse finale : événement `done`, ou JSON si le flux n'est pas ouvert. */
    end(data) {
      close();
      if (res.writableEnded) return;
      if (!open) {
        res.json(data);
        return;
      }
      write("done", data);
      res.end();
    },

    /**
     * Erreur : passée à `next` (errorHandler, code HTTP) si le flux n'est
     * pas ouvert ; sinon envoyée comme événement `error`, avec le corps
     * qu'aurait produit errorHandler (journalisation comprise).
     */
    fail(err, next) {
      close();
      if (res.writableEnded) return;
      if (!open) {
        next(err);
        return;
      }
      const capture = {
        locals: res.locals,
        status() {
          return capture;
        },
        json(body) {
          write("error", body);
          return capture;
        },
      };
      errorHandler(err, req, capture, () => {});
      res.end();
    },
  };
}
