import express from "express";
import * as authMiddlewares from "../../core/middlewares/auth.middleware.js";
import * as controllers from "./controllers.js";
import * as assistantControllers from "./assistant/controllers.js";
import { scheduleDailyTask } from "../../core/utils/scheduler.utils.js";
import {
  createSseReply,
  wantsEventStream,
} from "../../core/utils/sse.utils.js";

const router = express.Router();

// Purge quotidienne de l'historique de l'assistant IA de users-manager
// (conversations sans échange depuis AI_HISTORY_RETENTION_DAYS jours).
scheduleDailyTask(assistantControllers.purgeAssistantHistory, 4, 0);

router.get("/me", authMiddlewares.authVerifyMiddleware, (req, res) => {
  res.json(controllers.getMe(req));
});

/* ─────────────────────────────────────────────
   USERS
───────────────────────────────────────────── */
router.get(
  "/",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getUsers(req));
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.upsertUser(req));
    } catch (err) {
      next(err);
    }
  },
);

// Nouveau mot de passe temporaire pour un utilisateur externe (gestionnaires).
router.post(
  "/password/reset",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.resetExternalUserPassword(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/user",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getUser(req));
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────────────────────────────────────
   APPLICATIONS
───────────────────────────────────────────── */
router.get(
  "/applications",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getApplications(req));
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/application",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.upsertApplication(req));
    } catch (err) {
      next(err);
    }
  },
);

// Public (comme en V1.0.0) : consultée avant authentification par les clients
// pour détecter une mise à jour disponible.
router.get("/application/current/version", async (req, res, next) => {
  try {
    res.json(await controllers.getApplicationCurrentVersion(req));
  } catch (err) {
    next(err);
  }
});

router.get(
  "/home/applications",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getHomeApplications(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/global/activity",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getGeneralActivity(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/global/activity/stats",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getActivityStats(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/global/activity/stats/details",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getActivityDetails(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/global/activity/params",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getActivityParams(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/user/activity",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      const user = await controllers.getUserActivity(req);
      res.json(user);
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────────────────────────────────────
   UNISSON — conversations d'un utilisateur (DEV, SUPERADMIN, ADMIN)
───────────────────────────────────────────── */
router.get(
  "/user/assistant/conversations",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getUserAssistantConversations(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/global/assistant/stats",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getAssistantStats(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/global/assistant/export",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getAssistantExport(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/user/assistant/conversation",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getUserAssistantConversation(req));
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────────────────────────────────────
   Assistant IA Unisson de users-manager (LECTURE SEULE) — relais vers
   l'IA interne (cf. core/services/ai.service.js et ./unisson/). Si le
   client abandonne (bouton « Stop », chat fermé), on annule aussi l'appel
   au modèle. Avec `Accept: text/event-stream`, la réponse est transmise au
   fur et à mesure (cf. core/utils/sse.utils.js) ; sinon en JSON à la fin.
───────────────────────────────────────────── */
router.post(
  "/assistant/chat",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const sse = wantsEventStream(req) ? createSseReply(req, res) : null;
    try {
      const reply = await assistantControllers.postAssistantChat(
        req,
        controller.signal,
        sse ? (event) => sse.send(event.type, event) : undefined,
      );
      if (sse) sse.end(reply);
      else res.json(reply);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (sse) sse.fail(err, next);
      else next(err);
    }
  },
);

/* Droit d'accès de l'utilisateur (application Unisson) :
   { ACCESS: { PRMNAM, PRMLVL } | null }. */
router.get(
  "/assistant/access",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await assistantControllers.getAssistantAccess(req));
    } catch (err) {
      next(err);
    }
  },
);

/* Historique des conversations de l'utilisateur connecté (adaptateur
   `history` d'AiChat, cf. UsersManagerAssistant.tsx côté front). */
router.get(
  "/assistant/conversations",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await assistantControllers.getAssistantConversations(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/assistant/conversations/:id",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await assistantControllers.getAssistantConversation(req));
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  "/assistant/conversations/:id",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await assistantControllers.deleteAssistantConversation(req));
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────────────────────────────────────
   PERMISSIONS
───────────────────────────────────────────── */
router.get(
  "/permissions",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getPermissions());
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/permission",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getPermission(req));
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────────────────────────────────────
   SERVICES & POSITIONS
───────────────────────────────────────────── */
router.get(
  "/services",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getServices());
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/services/all",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getServicesAll());
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/service",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.upsertService(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/positions",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getPositions());
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/position",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.upsertPosition(req));
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/service/position",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.patchServicePosition(req));
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────────────────────────────────────
   GROUPS
───────────────────────────────────────────── */
router.get(
  "/groups",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getGroups());
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/group",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.upsertGroup(req));
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────────────────────────────────────
   THÈMES (préférences de l'utilisateur connecté)
───────────────────────────────────────────── */
router.get(
  "/themes",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getThemes(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/theme",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getTheme(req));
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/theme",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.setTheme(req));
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────────────────────────────────────
   VERSIONS APPLICATIVES (changelog / notifs)
───────────────────────────────────────────── */
router.get("/last-version-details", async (req, res, next) => {
  try {
    res.json(await controllers.getLastVersionDetails(req));
  } catch (err) {
    next(err);
  }
});

router.post(
  "/last-version",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.setLastVersion(req));
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/versions",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.getAppVersions(req));
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  "/version",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.deleteAppVersion(req));
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/last-version-details/opened",
  authMiddlewares.authVerifyMiddleware,
  async (req, res, next) => {
    try {
      res.json(await controllers.setLastVersionDetailsOpened(req));
    } catch (err) {
      next(err);
    }
  },
);

export default router;
