import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Ni SMTP ni SQL réels : nodemailer et runQuery sont remplacés par des doubles.
const sendMailMock = vi.fn();
const runQueryMock = vi.fn();

vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail: sendMailMock }) },
}));
vi.mock("../../../core/utils/db.utils.js", () => ({ runQuery: runQueryMock }));

process.env.HOST = process.env.HOST || "smtp.test.local";
process.env.EMAIL_USER = process.env.EMAIL_USER || "user";
process.env.EMAIL_PASS = process.env.EMAIL_PASS || "pass";

const { sendMail, resolveMailCopies } = await import("../../../core/services/mail.service.js");

const base = { subject: "Sujet", html: "<p>x</p>" };

describe("core/services/mail.service :: sendMail (copies mails)", () => {
  beforeEach(() => {
    sendMailMock.mockResolvedValue({ messageId: "m1" });
  });

  it("ajoute en BCC les utilisateurs qui suivent les mails des destinataires", async () => {
    runQueryMock.mockResolvedValue({ recordset: [{ EMAIL: "assistante@test.com" }] });

    await sendMail({ ...base, to: "Chef <Chef@Test.com>", cc: ["autre@test.com"], bcc: "cache@test.com" });

    const lookup = runQueryMock.mock.calls[0][0];
    expect(lookup.dbConnectionName).toBe("usersmanager");
    expect(JSON.parse(lookup.inputs.EMAILS.value)).toEqual([
      "chef@test.com",
      "autre@test.com",
      "cache@test.com",
    ]);
    expect(sendMailMock.mock.calls[0][0].bcc).toEqual(["cache@test.com", "assistante@test.com"]);
  });

  it("n'ajoute pas une copie déjà destinataire", async () => {
    runQueryMock.mockResolvedValue({ recordset: [{ EMAIL: "autre@test.com" }] });

    await sendMail({ ...base, to: "chef@test.com, autre@test.com" });

    expect(sendMailMock.mock.calls[0][0].bcc).toBeUndefined();
  });

  it("n'interroge pas la base si noMailCopies est passé", async () => {
    await sendMail({ ...base, to: "chef@test.com", noMailCopies: true });

    expect(runQueryMock).not.toHaveBeenCalled();
    expect(sendMailMock).toHaveBeenCalledTimes(1);
  });

  it("envoie quand même le mail si la recherche des copies échoue", async () => {
    runQueryMock.mockRejectedValue(new Error("Invalid object name 'dbo.USRMAILCPY'"));

    await sendMail({ ...base, to: "chef@test.com" });

    expect(sendMailMock).toHaveBeenCalledTimes(1);
    expect(sendMailMock.mock.calls[0][0].to).toBe("chef@test.com");
  });

  it("resolveMailCopies renvoie les copies sans envoyer de mail", async () => {
    runQueryMock.mockResolvedValue({ recordset: [{ EMAIL: "valerie@test.com" }] });

    const copies = await resolveMailCopies("Sylvie@Test.com,dev@test.com");

    expect(JSON.parse(runQueryMock.mock.calls.at(-1)[0].inputs.EMAILS.value)).toEqual([
      "sylvie@test.com",
      "dev@test.com",
    ]);
    expect(copies).toEqual(["valerie@test.com"]);
    expect(sendMailMock).not.toHaveBeenCalled();
  });
});

describe("core/services/mail.service :: sendMail (relais DEV)", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    process.env.MAIL_RELAY_URL = "https://dev.example.test/api/";
    process.env.MAIL_RELAY_TOKEN = "secret";
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, messageId: "r1" }) });
    runQueryMock.mockResolvedValue({ recordset: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.MAIL_RELAY_URL;
    delete process.env.MAIL_RELAY_TOKEN;
  });

  it("POSTe le mail déjà rendu au relais au lieu du SMTP", async () => {
    const info = await sendMail({
      ...base,
      to: "chef@test.com",
      attachments: [{ filename: "a.txt", content: Buffer.from("hello") }],
    });

    expect(sendMailMock).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://dev.example.test/api/mailrelay/send");
    expect(init.headers["X-Mail-Relay-Token"]).toBe("secret");
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ to: "chef@test.com", subject: "Sujet", html: "<p>x</p>" });
    expect(body.attachments[0]).toMatchObject({ filename: "a.txt", content: Buffer.from("hello").toString("base64") });
    expect(info.messageId).toBe("r1");
  });

  it("noRelay force l'envoi SMTP (anti-boucle côté serveur)", async () => {
    await sendMail({ ...base, to: "chef@test.com", noRelay: true });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(sendMailMock).toHaveBeenCalledTimes(1);
  });

  it("remonte une erreur si le relais refuse", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({ success: false, message: "UNAUTHORIZED" }) });

    await expect(sendMail({ ...base, to: "chef@test.com" })).rejects.toThrow("MAIL_RELAY_FAILED_[401 UNAUTHORIZED]");
  });
});
