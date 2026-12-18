import express from "express";
import * as authMiddlewares from "../../core/middlewares/auth.middleware.js";
import * as controllers from "./controllers.js";

/* ─────────────────────────────────────────────
   CROISSANTAGE — journal des postes laissés déverrouillés
   Monté sous /api/croissantage (cf. modules/index.js)
   Schéma : sql/CROISSANTAGE.tables.sql

   PUBLIC (sans connexion, appelé par la page /croissantage/ à son ouverture)
   POST   /public/events                 enregistre le poste (IP + DNS inverse)
                                         — même IP déjà vue il y a moins de
                                           CROISSANTAGE_DEDUP_MINUTES (2) : ignoré

   RELAIS (en-tête X-Croissantage-Key = CROISSANTAGE_RELAY_KEY, pas de jeton)
   POST   /relay/events                  appelé par enregistrer.ashx (IIS, auth
                                         Windows) : { IPADDR, USRWIN, USRAGT } ;
                                         l'API ajoute poste (DNS) + email/nom (AD)

   JOURNAL (authVerifyMiddleware + PRMNAM ∈ CROISSANTAGE_PERMS / MODIFY_PERMS)
   GET    /events   ?FROM&TO&POSTE&USER&LIMIT  journal, plus récent d'abord
   GET    /stats    ?FROM&TO             synthèse par poste et par utilisateur
───────────────────────────────────────────── */

const router = express.Router();

function route(method, path, handler, { auth = true } = {}) {
  const middlewares = auth ? [authMiddlewares.authVerifyMiddleware] : [];
  router[method](path, ...middlewares, async (req, res, next) => {
    try {
      res.json(await handler(req));
    } catch (err) {
      next(err);
    }
  });
}

route("post", "/public/events", controllers.createEvent, { auth: false });
route("post", "/relay/events", controllers.createRelayEvent, { auth: false });

route("get", "/events", controllers.getEvents);
route("get", "/stats", controllers.getStats);

export default router;
