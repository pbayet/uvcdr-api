import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { extractImages, getDocumentProxy } from "unpdf";
import { logger } from "../../config/logger.config.js";

/* ═══════════════════════════════════════════════════════════════
   PROCS — Reconnaissance de caractères (OCR) des PDF scannés

   Les images de chaque page (un scan = une grande image par page) sont
   extraites du PDF puis lues par Tesseract, programme externe à installer
   sur le serveur avec la langue française, comme LibreOffice. Sans lui, le
   document reste « sans texte » (TEXTSTATUS = EMPTY), sans erreur.

   Variables d'env, toutes optionnelles :
     TESSERACT_PATH        chemin de tesseract.exe s'il n'est pas trouvé seul
     PROCS_OCR             "false" pour désactiver
     PROCS_OCR_LANG        langue(s) Tesseract, ex. "fra+eng" (défaut "fra")
     PROCS_OCR_MAX_PAGES   pages lues au plus par document (défaut 50)
     PROCS_OCR_TIMEOUT_MS  délai max par image (défaut 60000)
═══════════════════════════════════════════════════════════════ */

const WINDOWS_TESSERACT_PATH = "C:\\Program Files\\Tesseract-OCR\\tesseract.exe";

/** Images plus petites ignorées : logos, tampons, signatures (pixels). */
const MIN_WIDTH = 600;
const MIN_HEIGHT = 200;

const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

export function resolveTesseractCommand() {
  if (process.env.TESSERACT_PATH) return process.env.TESSERACT_PATH;
  if (process.platform === "win32" && fs.existsSync(WINDOWS_TESSERACT_PATH)) return WINDOWS_TESSERACT_PATH;
  return "tesseract";
}

/** Texte d'une image PNG. */
function runTesseract(imagePath) {
  return new Promise((resolve, reject) => {
    execFile(
      resolveTesseractCommand(),
      [imagePath, "stdout", "-l", process.env.PROCS_OCR_LANG || "fra"],
      {
        timeout: positive(process.env.PROCS_OCR_TIMEOUT_MS, 60_000),
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
        // Un cœur par document : l'API reste disponible pendant la lecture.
        env: { ...process.env, OMP_THREAD_LIMIT: "1" },
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        err.details = String(stderr || "").trim();
        reject(err);
      },
    );
  });
}

async function ocrDocument(filePath, recognize) {
  const pdf = await getDocumentProxy(new Uint8Array(await fsp.readFile(filePath)));
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "procs-ocr-"));
  try {
    const maxPages = positive(process.env.PROCS_OCR_MAX_PAGES, 50);
    if (pdf.numPages > maxPages) {
      logger.warn(
        `[PROCS][OCR] ${path.basename(filePath)} : ${maxPages} premières pages lues sur ${pdf.numPages} (PROCS_OCR_MAX_PAGES)`,
      );
    }

    const pages = [];
    for (let num = 1; num <= Math.min(pdf.numPages, maxPages); num++) {
      const { rotate } = await pdf.getPage(num);
      const texts = [];
      for (const image of await extractImages(pdf, num)) {
        if (image.width < MIN_WIDTH || image.height < MIN_HEIGHT) continue;
        const png = path.join(dir, `${num}.png`);
        await sharp(image.data, {
          raw: { width: image.width, height: image.height, channels: image.channels },
        })
          .rotate(rotate)
          .png()
          .toFile(png);
        texts.push(await recognize(png));
      }
      pages.push(texts.join("\n"));
    }
    return pages.join("\n\n");
  } finally {
    await pdf.destroy?.().catch?.(() => {});
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

let queue = Promise.resolve();

/**
 * Texte d'un PDF scanné, ou "" si l'OCR est désactivé, absent ou en échec
 * (journalisé). Un document à la fois. `recognize` : lecture d'une image
 * (remplacée dans les tests).
 */
export function ocrPdf(filePath, recognize = runTesseract) {
  if (process.env.PROCS_OCR === "false") return Promise.resolve("");
  const run = queue.then(async () => {
    try {
      return await ocrDocument(filePath, recognize);
    } catch (err) {
      logger.warn(
        `[PROCS][OCR] ${path.basename(filePath)} | ${err.code === "ENOENT" ? `Tesseract introuvable (${resolveTesseractCommand()}) — l'installer ou renseigner TESSERACT_PATH` : err.message} ${err.details ?? ""}`,
      );
      return "";
    }
  });
  queue = run;
  return run;
}
