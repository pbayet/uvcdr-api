import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractDocumentText } from "../../../../modules/procs/extract.js";

/** PDF minimal d'une page contenant `text`. */
function buildPdf(text) {
  const stream = `BT /F1 24 Tf 50 100 Td (${text}) Tj ET`;
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${stream.length}>>stream\n${stream}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((obj, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  const rows = offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `xref\n0 6\n0000000000 65535 f \n${rows}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, "latin1");
}

describe("extractDocumentText (pdf)", () => {
  let dir;
  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "procs-pdf-test-"));
  });
  afterAll(() => fsp.rm(dir, { recursive: true, force: true }));

  it("extrait le texte et le nombre de pages", async () => {
    const file = path.join(dir, "doc.pdf");
    await fsp.writeFile(file, buildPdf("Bonjour procedure"));
    expect(await extractDocumentText(file, "pdf")).toEqual({
      status: "OK",
      text: "Bonjour procedure",
      pages: 1,
    });
  });
});
