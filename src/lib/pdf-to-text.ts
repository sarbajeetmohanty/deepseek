// Client-side PDF reader for the "PDF to MCQ" tab.
//
// Uses exactly the same engine as the /pdf page: every page is rendered to a
// JPEG (scale 1.5, quality 0.7) and read by extractTextFromImage with the
// default prompt - one Gemini OCR call per page, nothing more. The only
// difference is speed: each page is OCR'd as soon as it is rendered instead of
// waiting for the whole file to render first.
import { extractTextFromImage } from "./ocr.functions";

const MAX_CONCURRENCY = 8;

type Pdfjs = typeof import("pdfjs-dist");

let pdfjsPromise: Promise<Pdfjs> | null = null;

function loadPdfjs(): Promise<Pdfjs> {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist").then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${pdfjs.version}/build/pdf.worker.min.mjs`;
      return pdfjs;
    });
    pdfjsPromise.catch(() => {
      pdfjsPromise = null;
    });
  }
  return pdfjsPromise;
}

// OCR output sometimes arrives wrapped in a markdown code fence; the fence
// lines would otherwise end up inside a question.
function cleanPageText(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*```/.test(line))
    .join("\n")
    .trim();
}

export async function pdfToText(
  file: File,
  onProgress: (done: number, total: number) => void,
): Promise<string> {
  const pdfjs = await loadPdfjs();
  const loadingTask = pdfjs.getDocument({ data: await file.arrayBuffer() });
  const pdf = await loadingTask.promise;
  const total = pdf.numPages;
  const pages: string[] = new Array(total).fill("");
  let next = 1;
  let done = 0;
  let failed = 0;
  onProgress(0, total);

  const worker = async () => {
    while (next <= total) {
      const pageNum = next++;
      try {
        const page = await pdf.getPage(pageNum);
        const viewport = page.getViewport({ scale: 1.5 });
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Could not create canvas context");
        canvas.height = viewport.height;
        canvas.width = viewport.width;
        await page.render({ canvas, canvasContext: context, viewport }).promise;
        const url = canvas.toDataURL("image/jpeg", 0.7);
        page.cleanup();
        canvas.width = 0;
        canvas.height = 0;

        const res = await extractTextFromImage({ data: { data: url, customPrompt: undefined } });
        const text = typeof res === "string" ? res : JSON.stringify(res);
        pages[pageNum - 1] = cleanPageText(text ?? "");
      } catch (err) {
        console.error(`Page ${pageNum} OCR failed:`, err);
        failed++;
      } finally {
        done++;
        onProgress(done, total);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, total) }, () => worker()));
  void loadingTask.destroy();

  if (failed === total) throw new Error("Could not read any page of this PDF. Please try again.");
  // Pages are joined with a plain line break so a question that runs onto the
  // next page stays in one piece.
  return pages.filter(Boolean).join("\n");
}
