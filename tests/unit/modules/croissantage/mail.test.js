import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../../modules/croissantage/services.js", () => ({
  createEvent: vi.fn(),
  claimMail: vi.fn(),
  releaseMail: vi.fn().mockResolvedValue(),
  getEvents: vi.fn(),
  getStatsByPoste: vi.fn(),
  getStatsByUser: vi.fn(),
}));
vi.mock("../../../../core/services/ldap.service.js", async (orig) => ({
  ...(await orig()),
  ldapServiceSearch: vi.fn(),
}));
vi.mock("../../../../core/services/outlook.service.js", () => ({
  graphRequest: vi.fn().mockResolvedValue({ value: [] }),
}));
vi.mock("../../../../core/services/mail.service.js", () => ({
  sendTemplatedMail: vi.fn().mockResolvedValue({ messageId: "m1" }),
}));
vi.mock("../../../../core/utils/request.utils.js", () => ({
  getCachedResult: (_k, fn) => fn(),
  getRequestParams: vi.fn(),
}));

const services = await import("../../../../modules/croissantage/services.js");
const { ldapServiceSearch } = await import("../../../../core/services/ldap.service.js");
const { graphRequest } = await import("../../../../core/services/outlook.service.js");
const { sendTemplatedMail } = await import("../../../../core/services/mail.service.js");
const controllers = await import("../../../../modules/croissantage/controllers.js");
const utils = await import("../../../../modules/croissantage/utils.js");

const KEY = "0123456789abcdef0123456789abcdef";
const relayReq = (client, over = {}) => ({
  headers: { "x-croissantage-key": KEY },
  body: { USRWIN: "UVCDR\\j.dupont", IPADDR: "10.0.0.5", CLIENT: JSON.stringify(client), ...over },
});

const adUser = (mail, name) => ({ mail, displayName: name, objectClass: ["top", "person", "user"] });
const adGroup = (mail, name) => ({ mail, cn: name, objectClass: ["top", "group"] });

// 1er appel LDAP : lookupAdUser (la cible) ; suivants : annuaire.
function mockLdap(...answers) {
  for (const a of answers) ldapServiceSearch.mockResolvedValueOnce(a);
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CROISSANTAGE_RELAY_KEY = KEY;
  delete process.env.CROISSANTAGE_MAIL_FROM;
  services.releaseMail.mockResolvedValue();
  graphRequest.mockResolvedValue({ value: [] });
  delete process.env.CROISSANTAGE_GRAPH;
  sendTemplatedMail.mockResolvedValue({ messageId: "m1" });
});

describe("croissantage :: relais", () => {
  it("refuse sans clé de relais", async () => {
    await expect(
      controllers.sendCroissantsMail({ ...relayReq({}), headers: {} }),
    ).rejects.toThrow("ACCESS_DENIED_WO_LOGOUT");
  });

  it("refuse sans compte Windows (anonyme)", async () => {
    await expect(
      controllers.searchRelayDirectory(relayReq({ Q: "du" }, { USRWIN: "" })),
    ).rejects.toThrow();
  });

  it("CLIENT ne peut pas imposer un autre compte expéditeur", async () => {
    mockLdap([adUser("j.dupont@x.fr", "Jean DUPONT")], [adUser("a@x.fr", "A")]);
    services.claimMail.mockResolvedValue({ EVTID: 7, POSTE: "PC1", EVTDAT: "2026-12-21T09:41:00", MAILDAT: "2026-12-21T09:42:00" });

    await controllers.sendCroissantsMail(
      relayReq({ EVTID: 7, RECIPIENTS: ["a@x.fr"], USRWIN: "UVCDR\\pdg" }),
    );

    expect(services.claimMail.mock.calls[0][0].USRWIN).toBe("UVCDR\\j.dupont");
    expect(ldapServiceSearch.mock.calls[0][1].filter).toContain("sAMAccountName=j.dupont");
  });
});

describe("croissantage :: sendCroissantsMail", () => {
  it("envoie au nom de la cible, redirigé vers BASE_RECIPIENT_EMAIL hors production", async () => {
    mockLdap(
      [adUser("j.dupont@x.fr", "Jean DUPONT")],
      [adUser("a@x.fr", "Alice"), adGroup("compta@x.fr", "Compta")],
    );
    services.claimMail.mockResolvedValue({ EVTID: 7, POSTE: "PC1", EVTDAT: "2026-12-21T09:41:00", MAILDAT: "2026-12-21T09:42:00" });

    const res = await controllers.sendCroissantsMail(
      relayReq({ EVTID: 7, RECIPIENTS: ["A@x.fr", "compta@x.fr"] }),
    );

    expect(services.claimMail).toHaveBeenCalledWith(
      expect.objectContaining({ EVTID: 7, MAILTO: "a@x.fr, compta@x.fr" }),
    );
    const mail = sendTemplatedMail.mock.calls[0][0];
    expect(mail.template).toBe("croissantage/annonce");
    expect(mail.from).toBe('"Jean DUPONT" <j.dupont@x.fr>');
    expect(mail.to).toBe(process.env.BASE_RECIPIENT_EMAIL);
    expect(mail.data).toMatchObject({ NOM: "Jean DUPONT", POSTE: "PC1", DATE: "21/12/2026 à 09:41" });
    expect(res.RECIPIENTS).toHaveLength(2);
  });

  it("mode noreply : nom de la cible, adresse EMAIL_FROM, réponse à la cible", async () => {
    process.env.CROISSANTAGE_MAIL_FROM = "noreply";
    mockLdap([adUser("j.dupont@x.fr", "Jean DUPONT")], [adUser("a@x.fr", "A")]);
    services.claimMail.mockResolvedValue({ EVTID: 7, EVTDAT: "2026-12-21T09:41:00" });

    await controllers.sendCroissantsMail(relayReq({ EVTID: 7, RECIPIENTS: ["a@x.fr"] }));

    const mail = sendTemplatedMail.mock.calls[0][0];
    expect(mail.from).toMatch(/^"Jean DUPONT" <(?!j\.dupont)/);
    expect(mail.replyTo).toBe("j.dupont@x.fr");
  });

  it("refuse une adresse absente de l'annuaire, sans rien réserver", async () => {
    mockLdap([adUser("j.dupont@x.fr", "Jean DUPONT")], [adUser("a@x.fr", "A")]);

    await expect(
      controllers.sendCroissantsMail(relayReq({ EVTID: 7, RECIPIENTS: ["a@x.fr", "pirate@ext.com"] })),
    ).rejects.toThrow("CRS_MAIL_RECIPIENT_INVALID");
    expect(services.claimMail).not.toHaveBeenCalled();
  });

  it("refuse si déjà envoyé / expiré / autre compte", async () => {
    mockLdap([adUser("j.dupont@x.fr", "Jean DUPONT")], [adUser("a@x.fr", "A")]);
    services.claimMail.mockResolvedValue(null);

    await expect(
      controllers.sendCroissantsMail(relayReq({ EVTID: 7, RECIPIENTS: ["a@x.fr"] })),
    ).rejects.toThrow("CRS_MAIL_EVENT_INVALID");
    expect(sendTemplatedMail).not.toHaveBeenCalled();
  });

  it("refuse une cible sans email AD", async () => {
    mockLdap([]);
    await expect(
      controllers.sendCroissantsMail(relayReq({ EVTID: 7, RECIPIENTS: ["a@x.fr"] })),
    ).rejects.toThrow("CRS_MAIL_TARGET_UNKNOWN");
  });

  it("limite le nombre de destinataires", async () => {
    const many = Array.from({ length: 11 }, (_, i) => `u${i}@x.fr`);
    await expect(
      controllers.sendCroissantsMail(relayReq({ EVTID: 7, RECIPIENTS: many })),
    ).rejects.toThrow();
    expect(ldapServiceSearch).not.toHaveBeenCalled();
  });

  it("libère la réservation si l'envoi SMTP échoue", async () => {
    mockLdap([adUser("j.dupont@x.fr", "Jean DUPONT")], [adUser("a@x.fr", "A")]);
    services.claimMail.mockResolvedValue({ EVTID: 7 });
    sendTemplatedMail.mockRejectedValueOnce(new Error("SMTP down"));

    await expect(
      controllers.sendCroissantsMail(relayReq({ EVTID: 7, RECIPIENTS: ["a@x.fr"] })),
    ).rejects.toThrow("SMTP down");
    expect(services.releaseMail).toHaveBeenCalledWith({ EVTID: 7 });
  });
});

describe("croissantage :: searchDirectory", () => {
  it("échappe la saisie et trie utilisateurs puis groupes", async () => {
    mockLdap([adGroup("g@x.fr", "Groupe"), adUser("b@x.fr", "Bruno"), adUser("a@x.fr", "Alice")]);

    const res = await controllers.searchRelayDirectory(relayReq({ Q: "a*)(" }));

    expect(ldapServiceSearch.mock.calls[0][1].filter).toContain("a\\2a\\29\\28");
    expect(res.map((r) => r.NAME)).toEqual(["Alice", "Bruno", "Groupe"]);
    expect(res[2]).toMatchObject({ TYPE: "group", EMAIL: "g@x.fr" });
  });

  it("ne cherche pas en dessous de 2 caractères", async () => {
    expect(await utils.searchDirectory("a")).toEqual([]);
    expect(ldapServiceSearch).not.toHaveBeenCalled();
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it("ajoute boîtes partagées et groupes Microsoft 365, sans doublon AD", async () => {
    mockLdap([adUser("service.qualite@x.fr", "Service Qualité")]);
    graphRequest.mockImplementation(async (_m, path) =>
      path.startsWith("/users")
        ? { value: [
            { mail: "service-communication@x.fr", displayName: "Service Communication", accountEnabled: false },
            { mail: "service.qualite@x.fr", displayName: "Doublon synchronisé", onPremisesSyncEnabled: true },
            { mail: "invite@ext.com", displayName: "Service invité", userType: "Guest" },
          ] }
        : { value: [
            { mail: "SERVICECOMPTA@x.fr", displayName: "SERVICE COMPTA", mailEnabled: true },
            { mail: null, displayName: "Service sans email", mailEnabled: false },
          ] },
    );

    const res = await utils.searchDirectory("service");

    expect(res.map((r) => r.EMAIL)).toEqual([
      "service-communication@x.fr", "service.qualite@x.fr", "servicecompta@x.fr",
    ]);
    expect(res.find((r) => r.EMAIL === "service.qualite@x.fr").NAME).toBe("Service Qualité");
    expect(graphRequest.mock.calls[0][3]).toEqual({ ConsistencyLevel: "eventual" });
    expect(decodeURIComponent(graphRequest.mock.calls[0][1])).toContain('"displayName:service"');
  });

  it("garde les résultats AD si Microsoft 365 ne répond pas", async () => {
    mockLdap([adUser("a@x.fr", "Alice")]);
    graphRequest.mockRejectedValue(new Error("OUTLOOK_GRAPH_ERROR"));
    expect((await utils.searchDirectory("al")).map((r) => r.EMAIL)).toEqual(["a@x.fr"]);
  });

  it("CROISSANTAGE_GRAPH=false : AD seul", async () => {
    process.env.CROISSANTAGE_GRAPH = "false";
    mockLdap([]);
    await utils.searchDirectory("service");
    expect(graphRequest).not.toHaveBeenCalled();
  });
});

describe("croissantage :: resolveRecipients", () => {
  it("cherche dans Microsoft 365 seulement les adresses absentes de l'AD", async () => {
    mockLdap([adUser("a@x.fr", "A")]);
    graphRequest.mockImplementation(async (_m, path) =>
      path.startsWith("/groups")
        ? { value: [{ mail: "Service-Com@x.fr", displayName: "Service Com", mailEnabled: true }] }
        : { value: [] },
    );

    const res = await utils.resolveRecipients(["a@x.fr", "service-com@x.fr"]);

    expect(res.map((r) => r.TYPE)).toEqual(["user", "group"]);
    const filter = decodeURIComponent(graphRequest.mock.calls[0][1]);
    expect(filter).toContain("mail in ('service-com@x.fr')");
    expect(filter).not.toContain("a@x.fr");
  });

  it("n'appelle pas Graph si tout est dans l'AD", async () => {
    mockLdap([adUser("a@x.fr", "A")]);
    await utils.resolveRecipients(["a@x.fr"]);
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it("échappe l'apostrophe et refuse une adresse inconnue partout", async () => {
    mockLdap([]);
    await expect(utils.resolveRecipients(["o'brien@x.fr"])).rejects.toThrow("CRS_MAIL_RECIPIENT_INVALID");
    expect(decodeURIComponent(graphRequest.mock.calls[0][1])).toContain("'o''brien@x.fr'");
  });
});
