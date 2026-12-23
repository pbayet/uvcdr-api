import { describe, it, expect } from "vitest";
import {
  checkCategoryPlacement,
  formatCategory,
  formatProcedure,
  systemCategoryError,
  visibleCategories,
} from "../../../../modules/procs/utils.js";
import { procedureUpdateSchema } from "../../../../modules/procs/validators.js";

// 1 Applications UNIS › 2 FSA › 3 Tournées ; 4 FAQ (vide) ; 5 ancienne appli (vide)
// 6 Qualité (vide)
const row = (CATID, PARENTID, extra = {}) => ({ CATID, PARENTID, NAME: `C${CATID}`, PROCCOUNT: 0, CANDELETE: 0, ...extra });
const ROWS = [
  row(1, null, { SYSCODE: "APPROOT" }),
  row(2, 1, { SYSCODE: "APP", APPID: 20, APPACTIVE: 1 }),
  row(3, 2, { PROCCOUNT: 1 }),
  row(4, 1, { SYSCODE: "APP", APPID: 40, APPACTIVE: 1, CANDELETE: 1 }),
  row(5, 1, { SYSCODE: "APP", APPID: 50, APPACTIVE: 0, CANDELETE: 1 }),
  row(6, null, { CANDELETE: 1 }),
];
const ids = (rows) => rows.map((r) => r.CATID);

describe("procs :: catégories des applications UNIS", () => {
  it("lecteur : seulement les applications où il a une procédure à lire", () => {
    expect(ids(visibleCategories(ROWS, false))).toEqual([1, 2, 3, 6]);
    const none = ROWS.map((r) => ({ ...r, PROCCOUNT: 0 }));
    expect(ids(visibleCategories(none, false))).toEqual([6]);
  });

  it("lecteur : application visible par une fiche affiliée rangée ailleurs", () => {
    const linked = ROWS.map((r) => ({ ...r, PROCCOUNT: 0, LINKEDCOUNT: r.CATID === 4 ? 1 : 0 }));
    expect(ids(visibleCategories(linked, false))).toEqual([1, 4, 6]);
    expect(formatCategory(linked[3]).LINKEDCOUNT).toBe(1);
    expect(formatCategory({ ...linked[3], UNFILEDCOUNT: 2 }).UNFILEDCOUNT).toBe(2);
    expect(formatCategory(linked[3]).UNFILEDCOUNT).toBe(0);
  });

  it("rédacteur : toutes, sauf une application désactivée jamais utilisée", () => {
    expect(ids(visibleCategories(ROWS, true))).toEqual([1, 2, 3, 4, 6]);
  });

  it("ne sont ni supprimables, ni renommables, ni déplaçables", () => {
    expect(formatCategory(ROWS[3])).toMatchObject({ CANDELETE: false, SYSCODE: "APP", APPID: 40 });
    expect(formatCategory(ROWS[5])).toMatchObject({ CANDELETE: true, SYSCODE: null });
    expect(systemCategoryError(ROWS[1], { NAME: "C2", PARENTID: 1, COLOR: "#fff" })).toBeNull();
    expect(systemCategoryError(ROWS[1], { NAME: "Autre" })).toMatch(/automatiquement/);
    expect(systemCategoryError(ROWS[1], { PARENTID: null })).toMatch(/automatiquement/);
    expect(systemCategoryError(ROWS[5], { NAME: "Autre" })).toBeNull();
  });

  it("exposent le logo de l'application (vide → aucun)", () => {
    expect(formatCategory({ ...ROWS[1], APPLOGO: "wine-glass" }).APPLOGO).toBe("wine-glass");
    expect(formatCategory({ ...ROWS[1], APPLOGO: "" }).APPLOGO).toBeNull();
    expect(formatCategory(ROWS[5]).APPLOGO).toBeNull();
  });

  it("acceptent des sous-catégories dans une application, pas à sa place", () => {
    expect(checkCategoryPlacement(ROWS, null, 2)).toBeNull();
    expect(checkCategoryPlacement(ROWS, null, 1)).toMatch(/ne contient que les applications/);
  });
});

describe("procs :: application affiliée à une procédure", () => {
  it("est exposée avec sa restriction, ignorée sans application", () => {
    const base = { PRCID: 1, TITLE: "A", STATUS: "PUBLISHED" };
    expect(formatProcedure({ ...base, APPID: 20, APPCOD: "FSA", APPNAM: "Fiches", APPRESTRICT: true })).toMatchObject({
      APP: { APPID: 20, APPCOD: "FSA", APPNAM: "Fiches" },
      APPRESTRICT: true,
    });
    expect(formatProcedure({ ...base, APPID: null, APPRESTRICT: true })).toMatchObject({ APP: null, APPRESTRICT: false });
  });

  it("absente : inchangée ; vide : retirée", () => {
    expect(procedureUpdateSchema.parse({ TITLE: "B" }).APPID).toBeUndefined();
    expect(procedureUpdateSchema.parse({ APPID: "" }).APPID).toBeNull();
  });
});
