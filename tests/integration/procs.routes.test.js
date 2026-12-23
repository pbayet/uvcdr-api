import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import request from "supertest";
import { buildTestApp } from "../helpers/buildTestApp.js";
import { buildFormattedUser, buildRawUserRow } from "../helpers/fixtures.js";
import * as jwtUtils from "../../core/utils/jwt.utils.js";

// Dossier des documents propre à ce fichier : Express refuse d'envoyer un
// fichier rangé sous un dossier caché (./tests/.tmp, valeur par défaut).
const uploadDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  return (process.env.UPLOAD_PATH = mkdtempSync(join(tmpdir(), "procs-test-")));
});

vi.mock("../../modules/procs/services.js", async (importOriginal) => {
  const actual = await importOriginal();
  const mocked = Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === "function" ? vi.fn() : v]),
  );
  // Fonction pure (découpage de la recherche) : implémentation réelle.
  mocked.parseSearchTerms = actual.parseSearchTerms;
  return mocked;
});
vi.mock("../../modules/procs/extract.js", () => ({
  ALLOWED_EXTENSIONS: ["pdf", "docx", "doc", "odt", "rtf", "txt", "docm", "dotx"],
  extractDocumentText: vi.fn().mockResolvedValue({ status: "OK", text: "texte", pages: 1 }),
  needsPreview: vi.fn(() => false),
  generatePdfPreview: vi.fn(),
}));
vi.mock("../../core/services/storage.service.js", () => ({
  StorageService: class {
    async saveUploadedFile({ file }) {
      return {
        FILECODE: "01TESTFILECODE",
        CHECKSUMSHA256: "a".repeat(64),
        SIZEBYTES: file.size,
        RELATIVEPATH: "PROCS/2026/11/19/01/01TESTFILECODE.pdf",
      };
    }
  },
}));
vi.mock("../../modules/usersmanager/services.js", () => ({ getUserByEmail: vi.fn() }));
vi.mock("../../config/websocket/wsManager.js", () => ({ broadcastToAll: vi.fn() }));

const services = await import("../../modules/procs/services.js");
const usersmanagerServices = await import("../../modules/usersmanager/services.js");
const extract = await import("../../modules/procs/extract.js");
const { broadcastToAll } = await import("../../config/websocket/wsManager.js");
const { default: router } = await import("../../modules/procs/routes.js");
const { clearCache } = await import("../../core/utils/request.utils.js");

const app = buildTestApp(router, "/api/procs");

async function tokenFor({ email, appcode = "PROCS", permissionName = "USER" }) {
  const overrides = { EMAIL: email, appcode, permissionName };
  const user = await buildFormattedUser(overrides);
  const payload = jwtUtils.generatePayload(user, user.PERMISSIONS[0].PERMISSION, appcode);
  return { token: jwtUtils.generateJWT(payload), raw: buildRawUserRow(overrides) };
}

const PROC_ROW = {
  PRCID: 7,
  REFCODE: "PROC-QUA-001",
  TITLE: "Nettoyage des cuves",
  SUMMARY: "Mode opératoire",
  OWNER: "Qualité",
  STATUS: "PUBLISHED",
  REVIEWDAT: new Date("2020-01-01T00:00:00Z"),
  DLTD: false,
  CREUSR: 1,
  CREUSRNAM: "Jean Test",
  CATID: 2,
  CATNAME: "Qualité",
  CURVERID: 11,
  VERNUM: 3,
  ORIGINALNAME: "nettoyage.pdf",
  EXTENSION: "pdf",
  TEXTSTATUS: "OK",
  HASPREVIEW: 0,
  KEYWORDS: "cuve|hygiène",
  VERSIONCOUNT: 3,
  ACKED: 0,
  SCORE: 110,
  SNIPPET: "rincer la cuve à l'eau chaude",
  SNIPPETCUT: 1,
  MATCHINCONTENT: 1,
};

describe("Intégration :: /api/procs", () => {
  const users = {};

  beforeAll(async () => {
    users.reader = await tokenFor({ email: "lecteur@union-vignerons.com", permissionName: "USER" });
    users.admin = await tokenFor({ email: "admin@union-vignerons.com", permissionName: "ADMIN" });
    users.otherApp = await tokenFor({ email: "faq@union-vignerons.com", appcode: "FAQ", permissionName: "ADMIN" });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    clearCache();
    const byEmail = Object.fromEntries(Object.values(users).map((u) => [u.raw.EMAIL, u.raw]));
    usersmanagerServices.getUserByEmail.mockImplementation(async (email) => [byEmail[email]]);
    services.addHistory.mockResolvedValue(undefined);
  });

  afterAll(() => fs.rmSync(uploadDir, { recursive: true, force: true }));

  const auth = (who) => ({ Authorization: `Bearer ${users[who].token}` });

  it("sans token → 401", async () => {
    const res = await request(app).get("/api/procs/procedures");
    expect(res.status).toBe(401);
  });

  it("jeton d'une autre application (même ADMIN) → refusé sans déconnexion (460)", async () => {
    const res = await request(app).get("/api/procs/me").set(auth("otherApp"));
    expect(res.status).toBe(460);
  });

  it("GET /me : rédacteur selon la permission (ADMIN oui, USER non)", async () => {
    const admin = await request(app).get("/api/procs/me").set(auth("admin"));
    const reader = await request(app).get("/api/procs/me").set(auth("reader"));
    expect(admin.body.data).toEqual({ EDITOR: true });
    expect(reader.body.data).toEqual({ EDITOR: false });
  });

  it("GET /procedures (lecteur) : recherche transmise, filtres rédacteurs ignorés, extrait formaté", async () => {
    services.listProcedures.mockResolvedValue([PROC_ROW]);

    const res = await request(app)
      .get("/api/procs/procedures")
      .query({ SEARCH: "cuve", STATUS: "DRAFT", DLTD: "true" })
      .set(auth("reader"));

    expect(res.status).toBe(200);
    const [ctx, filters] = services.listProcedures.mock.calls[0];
    expect(ctx).toMatchObject({ ISEDITOR: false });
    expect(filters).toEqual({ SEARCH: "cuve" });
    expect(res.body.data[0]).toMatchObject({
      PRCID: 7,
      KEYWORDS: ["cuve", "hygiène"],
      OVERDUE: true,
      CURRENT: { VERID: 11, VERNUM: 3, HASPREVIEW: false },
      SNIPPET: "…rincer la cuve à l'eau chaude…",
      MATCHINCONTENT: true,
    });
  });

  it("POST /procedures par un lecteur → refusé", async () => {
    const res = await request(app)
      .post("/api/procs/procedures")
      .set(auth("reader"))
      .field("TITLE", "Test")
      .attach("file", Buffer.from("%PDF-1.4"), "test.pdf");
    expect(res.status).toBe(460);
    expect(services.createProcedure).not.toHaveBeenCalled();
  });

  it("POST /procedures sans document → 400", async () => {
    const res = await request(app)
      .post("/api/procs/procedures")
      .set(auth("admin"))
      .field("TITLE", "Test")
      .field("CATID", "2");
    expect(res.status).toBe(400);
  });

  it("POST /procedures avec un format refusé → 400", async () => {
    const res = await request(app)
      .post("/api/procs/procedures")
      .set(auth("admin"))
      .field("TITLE", "Test")
      .field("CATID", "2")
      .attach("file", Buffer.from("MZ"), "virus.exe");
    expect(res.status).toBe(400);
    expect(services.createProcedure).not.toHaveBeenCalled();
  });

  it("POST /procedures (rédacteur) : crée, enregistre le fichier, trace, publie", async () => {
    services.isRefcodeTaken.mockResolvedValue(false);
    services.getCategory.mockResolvedValue({ CATID: 2 });
    services.createProcedure.mockResolvedValue({ PRCID: 7, VERID: 11 });
    services.getProcedure.mockResolvedValue(PROC_ROW);
    services.getVersions.mockResolvedValue([]);

    const res = await request(app)
      .post("/api/procs/procedures")
      .set(auth("admin"))
      .field("TITLE", "Nettoyage des cuves")
      .field("REFCODE", "PROC-QUA-001")
      .field("CATID", "2")
      .field("KEYWORDS", JSON.stringify(["cuve", "hygiène"]))
      .field("PUBLISH", "true")
      .attach("file", Buffer.from("%PDF-1.4"), "Procédure nettoyage.pdf");

    expect(res.status).toBe(201);
    const [data, file] = services.createProcedure.mock.calls[0];
    expect(data).toMatchObject({ TITLE: "Nettoyage des cuves", CATID: 2, KEYWORDS: ["cuve", "hygiène"], PUBLISH: true });
    expect(file).toMatchObject({ EXTENSION: "pdf", ORIGINALNAME: "Procédure nettoyage.pdf" });
    expect(services.attachVersionFile).toHaveBeenCalledWith(11, expect.objectContaining({ FILECODE: "01TESTFILECODE" }));
    expect(services.setStatus).toHaveBeenCalledWith(7, "PUBLISHED", expect.any(Number));
    expect(services.addHistory.mock.calls.map((c) => c[0].ACTION)).toEqual(["CREATE", "PUBLISH"]);
    expect(broadcastToAll).toHaveBeenCalledWith({ type: "procs.procedure.created", payload: { PRCID: 7 } });
  });

  it("POST /procedures sans catégorie ni application → 400", async () => {
    const res = await request(app)
      .post("/api/procs/procedures")
      .set(auth("admin"))
      .field("TITLE", "Sans catégorie")
      .attach("file", Buffer.from("%PDF-1.4"), "a.pdf");
    expect(res.status).toBe(400);
    expect(services.createProcedure).not.toHaveBeenCalled();
  });

  it("POST /procedures sans catégorie mais avec une application : créée, référence PROC-APP-", async () => {
    services.getApplication.mockResolvedValue({ APPID: 20, APPNAM: "Fiches" });
    services.createProcedure.mockResolvedValue({ PRCID: 7, VERID: 11 });
    services.getProcedure.mockResolvedValue(PROC_ROW);
    services.getVersions.mockResolvedValue([]);
    const res = await request(app)
      .post("/api/procs/procedures")
      .set(auth("admin"))
      .field("TITLE", "Saisir une fiche")
      .field("CATID", "")
      .field("APPID", "20")
      .attach("file", Buffer.from("%PDF-1.4"), "a.pdf");
    expect(res.status).toBe(201);
    expect(services.createProcedure.mock.calls[0][0]).toMatchObject({ CATID: null, APPID: 20, REFPREFIX: "PROC-APP-" });
  });

  it("GET /procedures : filtre DIRECT transmis (masquer les sous-catégories)", async () => {
    services.listProcedures.mockResolvedValue([]);
    await request(app).get("/api/procs/procedures").query({ CATID: 1, DIRECT: "true" }).set(auth("reader"));
    expect(services.listProcedures.mock.calls[0][1]).toEqual({ CATID: 1, DIRECT: true });
  });

  it("POST /categories : 4ᵉ niveau refusé (400)", async () => {
    services.getCategoryLinks.mockResolvedValue([
      { CATID: 1, PARENTID: null },
      { CATID: 2, PARENTID: 1 },
      { CATID: 3, PARENTID: 2 },
    ]);
    const res = await request(app).post("/api/procs/categories").set(auth("admin")).send({ NAME: "Trop profond", PARENTID: 3 });
    expect(res.status).toBe(400);
    expect(services.createCategory).not.toHaveBeenCalled();
  });

  it("DELETE /categories/:catid : catégorie inutilisée supprimée", async () => {
    services.getCategory.mockResolvedValue({ CATID: 5, NAME: "Vide" });
    services.getCategoryUsage.mockResolvedValue({ PROCCOUNT: 0, CHILDCOUNT: 0 });
    const res = await request(app).delete("/api/procs/categories/5").set(auth("admin"));
    expect(res.status).toBe(200);
    expect(res.body.data ?? res.body).toEqual({ CATID: 5 });
    expect(services.deleteCategory).toHaveBeenCalledWith(5);
    expect(broadcastToAll).toHaveBeenCalled();
  });

  it("DELETE /categories/:catid : catégorie utilisée → 409", async () => {
    services.getCategory.mockResolvedValue({ CATID: 2, NAME: "Réseau" });
    services.getCategoryUsage.mockResolvedValue({ PROCCOUNT: 1, CHILDCOUNT: 2 });
    const res = await request(app).delete("/api/procs/categories/2").set(auth("admin"));
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain("2 sous-catégories");
    expect(services.deleteCategory).not.toHaveBeenCalled();
  });

  it("DELETE /categories/:catid : réservé aux rédacteurs", async () => {
    const res = await request(app).delete("/api/procs/categories/5").set(auth("reader"));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(services.deleteCategory).not.toHaveBeenCalled();
  });

  it("POST /procedures : référence générée d'après la catégorie, celle envoyée est ignorée", async () => {
    services.getCategory.mockResolvedValue({ CATID: 2 });
    services.getRootCategoryName.mockResolvedValue("Qualité");
    services.createProcedure.mockResolvedValue({ PRCID: 7, VERID: 11, REFCODE: "PROC-QUA-002" });
    services.getProcedure.mockResolvedValue(PROC_ROW);
    services.getVersions.mockResolvedValue([]);
    const res = await request(app)
      .post("/api/procs/procedures")
      .set(auth("admin"))
      .field("TITLE", "Doublon")
      .field("CATID", "2")
      .field("REFCODE", "PROC-QUA-001")
      .attach("file", Buffer.from("%PDF-1.4"), "a.pdf");
    expect(res.status).toBe(201);
    const [data] = services.createProcedure.mock.calls[0];
    expect(data.REFPREFIX).toBe("PROC-QUA-");
    expect(data).not.toHaveProperty("REFCODE");
  });

  it("DELETE /procedures/:prcid (restauration) : référence réutilisée entre-temps → 409", async () => {
    services.getProcedureRow.mockResolvedValue({ ...PROC_ROW, DLTD: true });
    services.isRefcodeTaken.mockResolvedValue(true);
    const res = await request(app).delete("/api/procs/procedures/7").set(auth("admin")).send({ DLTD: false });
    expect(res.status).toBe(409);
    expect(services.isRefcodeTaken).toHaveBeenCalledWith("PROC-QUA-001", 7);
    expect(services.setDeleted).not.toHaveBeenCalled();
  });

  it("PUT /procedures/:prcid : ne trace que les champs réellement modifiés", async () => {
    services.getProcedureRow.mockResolvedValue({ ...PROC_ROW, DLTD: false });
    services.getKeywords.mockResolvedValue(["cuve", "hygiène"]);
    services.isRefcodeTaken.mockResolvedValue(false);
    services.getProcedure.mockResolvedValue(PROC_ROW);
    services.getVersions.mockResolvedValue([]);

    const res = await request(app)
      .put("/api/procs/procedures/7")
      .set(auth("admin"))
      .send({ TITLE: "Nettoyage des cuves inox", OWNER: "Qualité", KEYWORDS: ["hygiène", "cuve"] });

    expect(res.status).toBe(200);
    expect(services.addHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        ACTION: "UPDATE",
        DETAILS: { TITLE: { from: "Nettoyage des cuves", to: "Nettoyage des cuves inox" } },
      }),
    );
  });

  describe("application UNIS affiliée", () => {
    const update = async (before, body) => {
      services.getProcedureRow.mockResolvedValue({ ...PROC_ROW, APPID: null, APPRESTRICT: false, ...before });
      services.getKeywords.mockResolvedValue([]);
      services.getProcedure.mockResolvedValue(PROC_ROW);
      services.getVersions.mockResolvedValue([]);
      services.getApplication.mockImplementation(async (id) => (id === 20 ? { APPID: 20, APPNAM: "Fiches" } : null));
      return request(app).put("/api/procs/procedures/7").set(auth("admin")).send(body);
    };

    it("ajoutée : fiche réservée par défaut, nom de l'application au journal", async () => {
      const res = await update({}, { APPID: "20" });
      expect(res.status).toBe(200);
      expect(services.updateProcedure.mock.calls[0][1]).toMatchObject({ APPID: 20, APPRESTRICT: true });
      expect(services.addHistory.mock.calls[0][0].DETAILS).toEqual({
        APPID: { from: null, to: "Fiches" },
        APPRESTRICT: { from: false, to: true },
      });
    });

    it("choix « visible de tous » respecté", async () => {
      await update({}, { APPID: "20", APPRESTRICT: false });
      expect(services.updateProcedure.mock.calls[0][1]).toMatchObject({ APPID: 20, APPRESTRICT: false });
    });

    it("retirée : plus de restriction", async () => {
      await update({ APPID: 20, APPRESTRICT: true }, { APPID: "", APPRESTRICT: true });
      expect(services.updateProcedure.mock.calls[0][1]).toMatchObject({ APPID: null, APPRESTRICT: false });
    });

    it("catégorie retirée : acceptée avec une application, refusée sans", async () => {
      expect((await update({ APPID: 20 }, { CATID: "" })).status).toBe(200);
      expect(services.updateProcedure.mock.calls[0][1]).toMatchObject({ CATID: null });
      services.updateProcedure.mockClear();
      expect((await update({}, { CATID: "" })).status).toBe(400);
      expect((await update({ CATID: null, APPID: 20 }, { APPID: "" })).status).toBe(400);
      expect(services.updateProcedure).not.toHaveBeenCalled();
      // Ni catégorie ni application envoyée : ancienne fiche modifiable.
      expect((await update({ CATID: null }, { TITLE: "Autre titre" })).status).toBe(200);
    });

    it("inconnue → refusée", async () => {
      const res = await update({}, { APPID: "99" });
      expect(res.status).toBe(404);
      expect(services.updateProcedure).not.toHaveBeenCalled();
    });

    it("GET /applications : réservé aux rédacteurs", async () => {
      services.getApplications.mockResolvedValue([{ APPID: 20 }]);
      expect((await request(app).get("/api/procs/applications").set(auth("reader"))).status).toBe(460);
      expect((await request(app).get("/api/procs/applications").set(auth("admin"))).body.data).toEqual([{ APPID: 20 }]);
    });

    it("GET /owners : postes et utilisateurs, réservé aux rédacteurs", async () => {
      const POSITIONS = [{ POSID: 1, POSNAM: "Caviste", SRVNAM: "Cave" }];
      const USERS = [{ USRID: 2, USRNAM: "Jean Test", POSNAM: "Caviste", SRVNAM: "Cave" }];
      services.getOwnerPositions.mockResolvedValue(POSITIONS);
      services.getOwnerUsers.mockResolvedValue(USERS);
      expect((await request(app).get("/api/procs/owners").set(auth("reader"))).status).toBe(460);
      expect(services.getOwnerUsers).not.toHaveBeenCalled();
      expect((await request(app).get("/api/procs/owners").set(auth("admin"))).body.data).toEqual({ POSITIONS, USERS });
    });

    it("catégorie d'application : ni supprimée ni renommée (409)", async () => {
      services.getCategory.mockResolvedValue({ CATID: 9, PARENTID: 8, NAME: "Fiches", SYSCODE: "APP", APPID: 20 });
      expect((await request(app).delete("/api/procs/categories/9").set(auth("admin"))).status).toBe(409);
      expect((await request(app).put("/api/procs/categories/9").set(auth("admin")).send({ NAME: "X" })).status).toBe(409);
      expect(services.deleteCategory).not.toHaveBeenCalled();
      expect(services.updateCategory).not.toHaveBeenCalled();
    });

    it("GET /categories répond même si la synchronisation des applications échoue", async () => {
      services.syncAppCategories.mockRejectedValue(new Error("SQL"));
      services.getCategories.mockResolvedValue([]);
      expect((await request(app).get("/api/procs/categories").set(auth("reader"))).status).toBe(200);
    });
  });

  it("PUT /procedures/:prcid/status : publication sans document → 409", async () => {
    services.getProcedureRow.mockResolvedValue({ ...PROC_ROW, STATUS: "DRAFT", CURVERID: null, DLTD: false });
    const res = await request(app)
      .put("/api/procs/procedures/7/status")
      .set(auth("admin"))
      .send({ STATUS: "PUBLISHED" });
    expect(res.status).toBe(409);
    expect(services.setStatus).not.toHaveBeenCalled();
  });

  it("GET /history : réservé aux rédacteurs", async () => {
    services.getHistory.mockResolvedValue([]);
    const reader = await request(app).get("/api/procs/history").set(auth("reader"));
    const admin = await request(app).get("/api/procs/history").set(auth("admin"));
    expect(reader.status).toBe(460);
    expect(admin.status).toBe(200);
  });

  it("GET /versions/:verid/file : un lecteur ouvre une ancienne version d'une procédure visible", async () => {
    fs.writeFileSync(path.join(uploadDir, "ancienne.pdf"), "%PDF-1.4 ancienne");
    services.getVersion.mockResolvedValue({
      VERID: 5, PRCID: 7, VERNUM: 1, ISCURRENT: 0, FILECODE: "X", ORIGINALNAME: "ancienne.pdf", EXTENSION: "pdf",
    });
    services.getProcedure.mockResolvedValue(PROC_ROW);
    services.getAttachment.mockResolvedValue({ RELATIVEPATH: "ancienne.pdf", MIMETYPE: "application/pdf" });
    services.addConsult.mockResolvedValue(undefined);
    const res = await request(app).get("/api/procs/versions/5/file").set(auth("reader"));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(res.body.toString()).toBe("%PDF-1.4 ancienne");
    expect(services.addConsult).toHaveBeenCalledWith(expect.objectContaining({ PRCID: 7, VERID: 5, KIND: "VIEW" }));
  });

  it("GET /versions/:verid/file : procédure non visible du lecteur → 404, fichier non lu", async () => {
    services.getVersion.mockResolvedValue({ VERID: 5, PRCID: 7, ISCURRENT: 1, FILECODE: "X" });
    services.getProcedure.mockResolvedValue(null);
    const res = await request(app).get("/api/procs/versions/5/file").set(auth("reader"));
    expect(res.status).toBe(404);
    expect(services.getAttachment).not.toHaveBeenCalled();
    expect(services.addConsult).not.toHaveBeenCalled();
  });

  describe("PUT /versions/:verid/file", () => {
    const VERSION = { VERID: 5, PRCID: 7, VERNUM: 2, FILECODE: "OLDCODE", ORIGINALNAME: "ancien.docx", CHECKSUM: "b" };
    const replace = (who) =>
      request(app)
        .put("/api/procs/versions/5/file")
        .set(auth(who))
        .attach("file", Buffer.from("%PDF-1.4"), "corrigé.pdf");

    beforeEach(() => {
      services.getVersion.mockResolvedValue(VERSION);
      services.getProcedureRow.mockResolvedValue({ PRCID: 7, DLTD: false, CURVERID: 11, STATUS: "PUBLISHED" });
      services.getProcedure.mockResolvedValue(PROC_ROW);
      services.getVersions.mockResolvedValue([]);
    });

    it("rédacteur : remplace le fichier sans changer de version, et le trace", async () => {
      const res = await replace("admin").field("COMMENT", "Faute de frappe");
      expect(res.status).toBe(200);
      expect(services.replaceVersionFile).toHaveBeenCalledWith(
        7,
        5,
        expect.objectContaining({ ORIGINALNAME: "corrigé.pdf", EXTENSION: "pdf" }),
        expect.objectContaining({ FILECODE: "01TESTFILECODE" }),
        expect.any(Number),
      );
      expect(services.createVersion).not.toHaveBeenCalled();
      expect(services.setCurrentVersion).not.toHaveBeenCalled();
      expect(services.addHistory.mock.calls[0][0]).toMatchObject({
        ACTION: "REPLACE_FILE",
        VERID: 5,
        DETAILS: { VERNUM: 2, FILE: "corrigé.pdf", PREVIOUSFILECODE: "OLDCODE", COMMENT: "Faute de frappe" },
      });
    });

    it("sans motif → 400", async () => {
      expect((await replace("admin")).status).toBe(400);
      expect(services.replaceVersionFile).not.toHaveBeenCalled();
    });

    it("lecteur → refusé", async () => {
      expect((await replace("reader").field("COMMENT", "x")).status).toBe(460);
      expect(services.replaceVersionFile).not.toHaveBeenCalled();
    });

    it("procédure supprimée → 404", async () => {
      services.getProcedureRow.mockResolvedValue({ PRCID: 7, DLTD: true });
      expect((await replace("admin").field("COMMENT", "x")).status).toBe(404);
      expect(services.replaceVersionFile).not.toHaveBeenCalled();
    });
  });

  describe("brouillons de version", () => {
    let USRID;
    const draft = (extra = {}) => ({
      VERID: 12, PRCID: 7, VERNUM: 4, STATE: "DRAFT", CREUSR: 9999, FILEUSR: 9999,
      FILECODE: "CODE12", ORIGINALNAME: "v4.pdf", EXTENSION: "pdf", ...extra,
    });
    const put = (action, who = "admin", body = {}) =>
      request(app).put(`/api/procs/versions/12/${action}`).set(auth(who)).send(body);
    const deposit = () =>
      request(app)
        .post("/api/procs/procedures/7/versions")
        .set(auth("admin"))
        .field("COMMENT", "Dosages")
        .field("DRAFT", "true")
        .field("PUBLISH", "true")
        .attach("file", Buffer.from("%PDF-1.4"), "v4.pdf");

    beforeEach(() => {
      USRID = users.admin.raw.USRID;
      services.getProcedureRow.mockResolvedValue({ PRCID: 7, DLTD: false, CURVERID: 11, STATUS: "PUBLISHED" });
      services.getProcedure.mockResolvedValue(PROC_ROW);
      services.getVersions.mockResolvedValue([{ VERID: 11, VERNUM: 3, STATE: "VALID" }, draft()]);
      services.getVersion.mockResolvedValue(draft());
      services.getDraftVersion.mockResolvedValue(null);
      services.createVersion.mockResolvedValue({ VERID: 12, VERNUM: 4 });
      services.validateVersion.mockResolvedValue(true);
      services.rejectVersion.mockResolvedValue(true);
    });

    it("dépôt : la version en vigueur ne change pas", async () => {
      expect((await deposit()).status).toBe(201);
      expect(services.createVersion.mock.calls[0][4]).toBe("DRAFT");
      expect(services.setCurrentVersion).not.toHaveBeenCalled();
      expect(services.setStatus).not.toHaveBeenCalled();
      expect(services.addHistory.mock.calls.map((c) => c[0].ACTION)).toEqual(["DRAFT_VERSION"]);
    });

    it("un seul brouillon à la fois (409)", async () => {
      services.getDraftVersion.mockResolvedValue({ VERID: 12, VERNUM: 4 });
      expect((await deposit()).status).toBe(409);
      expect(services.createVersion).not.toHaveBeenCalled();
    });

    it("validé par un autre rédacteur : mis en vigueur et tracé", async () => {
      expect((await put("validate")).status).toBe(200);
      expect(services.validateVersion).toHaveBeenCalledWith(7, 12, "CODE12", USRID);
      expect(services.addHistory.mock.calls[0][0]).toMatchObject({ ACTION: "VALIDATE_VERSION", VERID: 12 });
    });

    it("jamais validé par celui qui a déposé le fichier actuel", async () => {
      services.getVersion.mockResolvedValue(draft({ FILEUSR: USRID }));
      expect((await put("validate")).status).toBe(403);
      services.getVersion.mockResolvedValue(draft({ FILEUSR: null, CREUSR: USRID }));
      expect((await put("validate")).status).toBe(403);
      expect(services.validateVersion).not.toHaveBeenCalled();
      // Fichier remplacé depuis par un autre : l'auteur d'origine peut valider.
      services.getVersion.mockResolvedValue(draft({ CREUSR: USRID }));
      expect((await put("validate")).status).toBe(200);
    });

    it("déjà traité ou fichier remplacé entre-temps → 409, rien n'est tracé", async () => {
      services.validateVersion.mockResolvedValue(false);
      expect((await put("validate")).status).toBe(409);
      services.getVersion.mockResolvedValue(draft({ STATE: "VALID" }));
      expect((await put("validate")).status).toBe(409);
      expect((await put("reject", "admin", { COMMENT: "Non" })).status).toBe(409);
      expect(services.addHistory).not.toHaveBeenCalled();
    });

    it("refus : motif obligatoire", async () => {
      expect((await put("reject")).status).toBe(400);
      expect((await put("reject", "admin", { COMMENT: "Dosage faux" })).status).toBe(200);
      expect(services.addHistory.mock.calls[0][0]).toMatchObject({
        ACTION: "REJECT_VERSION",
        DETAILS: { VERNUM: 4, COMMENT: "Dosage faux" },
      });
    });

    it("aucun contournement : ni rétablissement, ni texte appliqué à la recherche, ni refusée modifiée", async () => {
      expect((await put("restore")).status).toBe(409);
      expect((await put("reindex", "admin", { APPLY: true })).status).toBe(409);
      expect(services.setCurrentVersion).not.toHaveBeenCalled();
      services.getVersion.mockResolvedValue(draft({ STATE: "REJECTED" }));
      const res = await request(app)
        .put("/api/procs/versions/12/file")
        .set(auth("admin"))
        .field("COMMENT", "x")
        .attach("file", Buffer.from("%PDF-1.4"), "a.pdf");
      expect(res.status).toBe(409);
      expect(services.replaceVersionFile).not.toHaveBeenCalled();
    });

    it("lecteur : ni action, ni version listée, ni fichier", async () => {
      expect((await put("validate", "reader")).status).toBe(460);
      expect((await put("reject", "reader", { COMMENT: "x" })).status).toBe(460);
      const get = (who) => request(app).get("/api/procs/procedures/7").set(auth(who));
      expect((await get("reader")).body.data.VERSIONS.map((ver) => ver.VERNUM)).toEqual([3]);
      clearCache();
      expect((await get("admin")).body.data.VERSIONS[1]).toMatchObject({ STATE: "DRAFT", CANVALIDATE: true });
      expect((await request(app).get("/api/procs/versions/12/file").set(auth("reader"))).status).toBe(404);
      expect(services.getAttachment).not.toHaveBeenCalled();
    });

    it("filtres « à valider » et « non indexées » réservés aux rédacteurs", async () => {
      services.listProcedures.mockResolvedValue([]);
      const list = (who) =>
        request(app).get("/api/procs/procedures").query({ TOVALIDATE: "true", NOTINDEXED: "true" }).set(auth(who));
      await list("reader");
      await list("admin");
      expect(services.listProcedures.mock.calls.map((c) => c[1])).toEqual([{}, { TOVALIDATE: true, NOTINDEXED: true }]);
    });
  });

  describe("PUT /versions/:verid/restore : texte indexé", () => {
    const restore = async (extraction) => {
      services.getVersion.mockResolvedValue({
        VERID: 5, PRCID: 7, VERNUM: 2, FILECODE: "CODE5", EXTENSION: "pdf", ORIGINALNAME: "v2.pdf", TEXTSTATUS: "OK",
      });
      services.getProcedureRow.mockResolvedValue({ PRCID: 7, DLTD: false, CURVERID: 11 });
      services.getProcedure.mockResolvedValue(PROC_ROW);
      services.getVersions.mockResolvedValue([]);
      services.getAttachment.mockResolvedValue({ RELATIVEPATH: "PROCS/v2.pdf" });
      extract.extractDocumentText.mockResolvedValueOnce(extraction);
      const res = await request(app).put("/api/procs/versions/5/restore").set(auth("admin"));
      expect(res.status).toBe(200);
      expect(services.setCurrentVersion).toHaveBeenCalledWith(7, 5, expect.any(Number));
      // Évènement du changement de version, puis fin de l'extraction.
      await vi.waitFor(() => expect(broadcastToAll).toHaveBeenCalledTimes(2));
    };

    it("extrait à nouveau le texte du document rétabli", async () => {
      await restore({ status: "OK", text: "texte v2", pages: 3 });
      expect(services.setVersionText).toHaveBeenCalledWith(
        5,
        { TEXTSTATUS: "OK", CONTENTTEXT: "texte v2", PAGES: 3 },
        "CODE5",
      );
    });

    it("document sans texte (scan) : garde le texte existant", async () => {
      await restore({ status: "EMPTY", text: null, pages: 3 });
      expect(services.setVersionText).not.toHaveBeenCalled();
    });
  });

  describe("PUT /versions/:verid/reindex", () => {
    const reindex = async (body, { ISCURRENT = 0, status = "OK" } = {}) => {
      services.getVersion.mockImplementation(async (id) =>
        id === 5
          ? { VERID: 5, PRCID: 7, VERNUM: 1, FILECODE: "CODE5", EXTENSION: "pdf", ORIGINALNAME: "v1.pdf", ISCURRENT }
          : { VERID: 11, PRCID: 7, VERNUM: 2, FILECODE: "CODE11", ISCURRENT: 1 },
      );
      services.getProcedureRow.mockResolvedValue({ PRCID: 7, DLTD: false, CURVERID: 11 });
      services.getAttachment.mockResolvedValue({ RELATIVEPATH: "PROCS/v1.pdf" });
      extract.extractDocumentText.mockResolvedValueOnce({ status, text: status === "OK" ? "texte v1" : null, pages: 1 });
      const res = await request(app).put("/api/procs/versions/5/reindex").set(auth("admin")).send(body);
      expect(res.status).toBe(200);
      await vi.waitFor(() => expect(broadcastToAll).toHaveBeenCalled());
    };

    it("APPLY : la version en vigueur reprend le texte de la version choisie", async () => {
      await reindex({ APPLY: true });
      expect(services.setVersionContentText).toHaveBeenCalledWith(11, "texte v1", "CODE11");
    });

    it("sans APPLY, version déjà en vigueur ou document sans texte : rien n'est copié", async () => {
      await reindex({});
      broadcastToAll.mockClear();
      await reindex({ APPLY: true }, { ISCURRENT: 1 });
      broadcastToAll.mockClear();
      await reindex({ APPLY: true }, { status: "EMPTY" });
      expect(services.setVersionContentText).not.toHaveBeenCalled();
    });
  });

  it("PUT /procedures/:prcid/acknowledge : accusé de lecture sur la version courante", async () => {
    services.getProcedure.mockResolvedValue(PROC_ROW);
    services.acknowledge.mockResolvedValue(undefined);
    const res = await request(app).put("/api/procs/procedures/7/acknowledge").set(auth("reader"));
    expect(res.status).toBe(200);
    expect(services.acknowledge).toHaveBeenCalledWith(7, 11, expect.any(Number));
    expect(res.body.data).toEqual({ PRCID: 7, VERID: 11, ACKED: true });
  });
});
