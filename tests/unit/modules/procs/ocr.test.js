import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ocrPdf } from "../../../../modules/procs/ocr.js";
import { extractDocumentText } from "../../../../modules/procs/extract.js";

/** PDF « scanné » : une image JPEG par page, sans couche texte. */
async function buildScan(sizes, { rotate = 0 } = {}) {
  const chunks = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets = [];
  const length = () => chunks.reduce((n, c) => n + c.length, 0);
  const add = (...parts) => {
    offsets.push(length());
    chunks.push(Buffer.from(`${offsets.length} 0 obj\n`), ...parts.map((p) => Buffer.from(p, "latin1")), Buffer.from("\nendobj\n"));
  };
  const kids = sizes.map((_, i) => `${3 + i * 3} 0 R`).join(" ");
  add("<</Type/Catalog/Pages 2 0 R>>");
  add(`<</Type/Pages/Kids[${kids}]/Count ${sizes.length}>>`);
  for (const [i, [width, height]] of sizes.entries()) {
    const id = 3 + i * 3;
    const jpeg = await sharp({ create: { width, height, channels: 3, background: "#fff" } }).jpeg().toBuffer();
    const draw = "q 600 0 0 800 0 0 cm /Im1 Do Q";
    add(`<</Type/Page/Parent 2 0 R/Rotate ${rotate}/MediaBox[0 0 600 800]/Contents ${id + 1} 0 R/Resources<</XObject<</Im1 ${id + 2} 0 R>>>>>>`);
    add(`<</Length ${draw.length}>>stream\n${draw}\nendstream`);
    add(
      `<</Type/XObject/Subtype/Image/Width ${width}/Height ${height}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${jpeg.length}>>stream\n`,
      jpeg,
      "\nendstream",
    );
  }
  const xref = length();
  const rows = offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("");
  chunks.push(
    Buffer.from(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${rows}trailer<</Size ${offsets.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`),
  );
  return Buffer.concat(chunks);
}

describe("ocrPdf", () => {
  let dir;
  const scan = async (name, ...args) => {
    const file = path.join(dir, name);
    await fsp.writeFile(file, await buildScan(...args));
    return file;
  };
  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "procs-ocr-test-"));
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => fsp.rm(dir, { recursive: true, force: true }));

  it("lit l'image de chaque page, dans l'ordre", async () => {
    let n = 0;
    const seen = [];
    const text = await ocrPdf(await scan("deux.pdf", [[800, 1000], [900, 1000]]), async (png) => {
      seen.push((await sharp(png).metadata()).width);
      return `page ${++n}`;
    });
    expect(seen).toEqual([800, 900]);
    expect(text).toBe("page 1\n\npage 2");
  });

  it("redresse une page tournée et ignore les petites images", async () => {
    const recognize = vi.fn(async (png) => String((await sharp(png).metadata()).width));
    expect(await ocrPdf(await scan("tournee.pdf", [[800, 1000]], { rotate: 90 }), recognize)).toBe("1000");
    recognize.mockClear();
    expect(await ocrPdf(await scan("logo.pdf", [[100, 100]]), recognize)).toBe("");
    expect(recognize).not.toHaveBeenCalled();
  });

  it("PROCS_OCR_MAX_PAGES borne la lecture, PROCS_OCR=false la désactive", async () => {
    const file = await scan("long.pdf", [[800, 1000], [800, 1000], [800, 1000]]);
    const recognize = vi.fn().mockResolvedValue("x");
    vi.stubEnv("PROCS_OCR_MAX_PAGES", "2");
    await ocrPdf(file, recognize);
    expect(recognize).toHaveBeenCalledTimes(2);
    vi.stubEnv("PROCS_OCR", "false");
    expect(await ocrPdf(file, recognize)).toBe("");
    expect(recognize).toHaveBeenCalledTimes(2);
  });

  it("échec d'une lecture : texte vide, et le document suivant est lu", async () => {
    const file = await scan("echec.pdf", [[800, 1000]]);
    expect(await ocrPdf(file, vi.fn().mockRejectedValue(new Error("délai")))).toBe("");
    expect(await ocrPdf(file, vi.fn().mockResolvedValue("ok"))).toBe("ok");
  });

  it("sans Tesseract, un scan reste « sans texte » (EMPTY), sans erreur", async () => {
    vi.stubEnv("TESSERACT_PATH", path.join(dir, "absent.exe"));
    expect(await extractDocumentText(await scan("scan.pdf", [[800, 1000]]), "pdf")).toEqual({
      status: "EMPTY",
      text: null,
      pages: 1,
    });
  });
});
