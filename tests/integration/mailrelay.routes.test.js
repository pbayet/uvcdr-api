import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import { buildTestApp } from "../helpers/buildTestApp.js";

vi.mock("../../core/services/mail.service.js", () => ({
  sendMail: vi.fn().mockResolvedValue({ messageId: "m1" }),
}));

const { sendMail } = await import("../../core/services/mail.service.js");
const { default: router } = await import("../../modules/mailrelay/routes.js");

const app = buildTestApp(router, "/api/mailrelay");
const mail = { to: "chef@test.com", subject: "Sujet", html: "<p>x</p>" };

describe("POST /api/mailrelay/send", () => {
  beforeEach(() => {
    process.env.MAIL_RELAY_TOKEN = "secret";
    sendMail.mockClear();
  });

  afterEach(() => {
    delete process.env.MAIL_RELAY_TOKEN;
  });

  it("404 si MAIL_RELAY_TOKEN n'est pas configuré", async () => {
    delete process.env.MAIL_RELAY_TOKEN;
    const res = await request(app).post("/api/mailrelay/send").set("X-Mail-Relay-Token", "").send(mail);
    expect(res.status).toBe(404);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("404 en production même avec un jeton", async () => {
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const res = await request(app).post("/api/mailrelay/send").set("X-Mail-Relay-Token", "secret").send(mail);
      expect(res.status).toBe(404);
    } finally {
      process.env.NODE_ENV = env;
    }
  });

  it("401 avec un mauvais jeton", async () => {
    const res = await request(app).post("/api/mailrelay/send").set("X-Mail-Relay-Token", "nope").send(mail);
    expect(res.status).toBe(401);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("400 sans contenu", async () => {
    const res = await request(app)
      .post("/api/mailrelay/send")
      .set("X-Mail-Relay-Token", "secret")
      .send({ to: "chef@test.com", subject: "Sujet" });
    expect(res.status).toBe(400);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("envoie en SMTP (noRelay, sans recopie) avec pièces jointes décodées", async () => {
    const res = await request(app)
      .post("/api/mailrelay/send")
      .set("X-Mail-Relay-Token", "secret")
      .send({ ...mail, attachments: [{ filename: "a.txt", content: Buffer.from("hello").toString("base64") }] });

    expect(res.status).toBe(200);
    expect(res.body.messageId).toBe("m1");
    const args = sendMail.mock.calls[0][0];
    expect(args).toMatchObject({ ...mail, noRelay: true, noMailCopies: true });
    expect(args.attachments[0].content.toString()).toBe("hello");
  });
});
