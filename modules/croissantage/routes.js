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

   JOURNAL (authVerifyMiddleware + PRMNAM ∈ CROISSANTAGE_PERMS / MODIFY_PERMS)
   GET    /events   ?FROM&TO&POSTE&LIMIT journal, plus récent d'abord
   GET    /stats    ?FROM&TO             synthèse par poste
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

route("get", "/events", controllers.getEvents);
route("get", "/stats", controllers.getStats);

export default router;
