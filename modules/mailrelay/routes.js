import express from "express";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { logger } from "../../config/logger.config.js";
import { sendMail } from "../../core/services/mail.service.js";

/**
 * Module mailrelay — relais SMTP pour l'API lancée en local (DEV).
 * Monté automatiquement par modules/index.js sur /api/mailrelay.
 *
 * Le poste de dev ne peut pas joindre le relais SMTP, les serveurs si. Quand
 * MAIL_RELAY_URL est renseigné (dans le .env LOCAL uniquement), sendMail()
 * (core/services/mail.service.js) n'utilise plus SMTP : il POSTe ici le mail
 * DÉJÀ RENDU (sujet, HTML, destinataires, pièces jointes). Le serveur n'a donc
 * besoin d'aucun template : un template en cours de dev, absent du serveur,
 * fonctionne quand même.
 *
 * Sécurité (cf. audit V1.0.0 : GET /emails/send permettait d'envoyer un mail
 * arbitraire sans authentification) :
 * - route inactive (404) si MAIL_RELAY_TOKEN n'est pas renseigné sur le
 *   serveur, et toujours inactive en production ;
 * - secret partagé obligatoire dans l'en-tête X-Mail-Relay-Token, comparé en
 *   temps constant ;
 * - corps validé par zod.
 *
 * Les copies mails (USRMAILCPY) sont déjà résolues par l'API locale avant
 * l'envoi : le relais envoie avec noMailCopies pour ne pas les ajouter deux
 * fois.
 */

const router = express.Router();

const recipients = z.union([
  z.string().trim().min(1).max(5000),
  z.array(z.string().trim().min(1).max(320)).min(1).max(500),
]);

const relaySchema = z
  .object({
    to: recipients,
    cc: recipients.optional(),
    bcc: recipients.optional(),
    from: z.string().trim().min(1).max(320).optional(),
    replyTo: z.string().trim().min(1).max(320).optional(),
    subject: z.string().min(1).max(998),
    html: z.string().optional(),
    text: z.string().optional(),
    attachments: z
      .array(
        z.object({
          filename: z.string().min(1).max(255),
          content: z.string(), // base64
          contentType: z.string().max(255).optional(),
          cid: z.string().max(255).optional(),
        }),
      )
      .max(20)
      .optional(),
  })
  .refine((b) => b.html || b.text, { message: "MISSING_CONTENT" });

function isRelayEnabled() {
  return (
    Boolean(process.env.MAIL_RELAY_TOKEN) &&
    process.env.NODE_ENV !== "production"
  );
}

function isTokenValid(received) {
  const expected = Buffer.from(process.env.MAIL_RELAY_TOKEN);
  const actual = Buffer.from(String(received ?? ""));
  return (
    actual.length === expected.length && timingSafeEqual(actual, expected)
  );
}

router.post("/send", async (req, res, next) => {
  if (!isRelayEnabled()) return res.status(404).end();

  if (!isTokenValid(req.get("x-mail-relay-token"))) {
    logger.warn(`[MAIL RELAY] Jeton invalide depuis ${req.ip}`);
    return res.status(401).json({ success: false, message: "UNAUTHORIZED" });
  }

  try {
    const body = relaySchema.parse(req.body);

    const info = await sendMail({
      ...body,
      attachments: body.attachments?.map((a) => ({
        ...a,
        content: Buffer.from(a.content, "base64"),
      })),
      noMailCopies: true,
      noRelay: true,
    });

    logger.info(`[MAIL RELAY] Relayé depuis ${req.ip}`);
    res.status(200).json({ success: true, messageId: info.messageId });
  } catch (err) {
    next(err);
  }
});

export default router;
