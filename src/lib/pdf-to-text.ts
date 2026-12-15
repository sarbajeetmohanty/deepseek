// Client-side PDF reader for the "PDF to MCQ" tab.
//
// Uses exactly the same engine as the /pdf page: every page is rendered to a
// JPEG (scale 1.5, quality 0.7) and read by extractTextFromImage with the
// default prompt - one Gemini OCR call per page, nothing more. The only
// difference is speed: each page is OCR'd as soon as it is rendered instead of
// waiting for the whole file to render first.
import { extractTextFromImage, generateFromContext } from "./ocr.functions";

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

// Same instructions the /pdf page adds to a saved custom prompt, word for word.
const STRICT_SUFFIX = `

CRITICAL FORMATTING INSTRUCTION:
You MUST number every single generated question sequentially using the exact prefix 'Q1.', 'Q2.', 'Q3.', etc. (e.g. Q1. What is...). Do NOT use any other numbering format like '1.' or just 'Q.'. You must include the 'Q' followed by the number and a dot. Do NOT use markdown bold/italics for the question numbering (e.g. do NOT write **Q1.**, just write plain Q1.). This is strictly required for our parser to detect the questions.

CRITICAL ACCURACY INSTRUCTION:
1. You MUST extract the options (A, B, C, D) exactly as they appear in the source text. DO NOT alter, swap, or rephrase them. Each option must be on its own separate line (A., B., C., D.).
2. For questions with statements (1), (2), (3), (4) or match columns, place each statement on its own line and place 'कूट :' or 'Code:' on its own line before the 4 options.
3. You MUST provide the 100% correct Answer. Look for the answer key in the text and match it perfectly. Do NOT hallucinate or guess the answer.
4. If you are generating new questions based on the text, the facts, options, and answers MUST be 100% logically sound and strictly derived from the provided context.`;

/**
 * With a saved custom prompt, the /pdf page's two-step flow is used unchanged:
 * the pages are read (one Gemini call each) and then ONE Gemini call applies the
 * prompt to the whole document. If that call fails, the plain page text is used.
 */
export async function pdfToTextWithPrompt(
  file: File,
  customPrompt: string | undefined,
  onProgress: (done: number, total: number) => void,
  onPhase2?: () => void,
): Promise<{ text: string; promptFailed: boolean }> {
  const pages: string[] = [];
  const plain = await pdfToText(file, onProgress, pages);
  if (!customPrompt || !customPrompt.trim()) return { text: plain, promptFailed: false };
  onPhase2?.();
  const fullContext = pages
    .map((t, i) => (t ? `--- PAGE ${i + 1} ---\n${t}` : ""))
    .filter(Boolean)
    .join("\n\n");
  try {
    const res = await generateFromContext({
      data: { contextText: fullContext, customPrompt: customPrompt + STRICT_SUFFIX },
    });
    const text = cleanPageText(typeof res === "string" ? res : JSON.stringify(res));
    if (!text) return { text: plain, promptFailed: true };
    return { text, promptFailed: false };
  } catch (err) {
    console.warn("Custom prompt step failed, using the plain PDF text:", err);
    return { text: plain, promptFailed: true };
  }
}

export async function pdfToText(
  file: File,
  onProgress: (done: number, total: number) => void,
  pagesOut?: string[],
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
  if (pagesOut) pagesOut.push(...pages);
  // Pages are joined with a plain line break so a question that runs onto the
  // next page stays in one piece.
  return pages.filter(Boolean).join("\n");
}
