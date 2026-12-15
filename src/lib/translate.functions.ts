import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { splitPassage, withPassage } from "./batch-options";
import {
  normalizeOptionsInText,
  normalizeAnswerInText,
  protectOptionsForTranslation,
  splitHorizontalOptions,
} from "./normalize-options";

// Robust Google Translate endpoint using HTTP POST with retry and fallback to GET.
// Eliminates URL query length limits (preventing HTTP 400 Bad Request on large texts).
export async function gtranslate(text: string, source: string, target: string): Promise<string> {
  if (!text || !text.trim()) return text;

  // Split very long texts into chunks (<= 3500 chars) preserving double newlines
  if (text.length > 3500) {
    const paragraphs = text.split("\n\n");
    const chunks: string[] = [];
    let current = "";
    for (const p of paragraphs) {
      if (current.length + p.length + 2 > 3500 && current.length > 0) {
        chunks.push(current);
        current = p;
      } else {
        current = current ? `${current}\n\n${p}` : p;
      }
    }
    if (current) chunks.push(current);
    if (chunks.length > 1) {
      const translatedChunks = await Promise.all(
        chunks.map((chunk) => gtranslateChunk(chunk, source, target)),
      );
      return translatedChunks.join("\n\n");
    }
  }

  return gtranslateChunk(text, source, target);
}

async function gtranslateChunk(text: string, source: string, target: string): Promise<string> {
  const MAX_ATTEMPTS = 3;
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    Accept: "*/*",
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20_000);
    try {
      // 1. Try clients5 Google Translate endpoint (ultra reliable & fast)
      try {
        const c5Url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${source}&tl=${target}&q=${encodeURIComponent(text)}`;
        const c5Res = await fetch(c5Url, { headers, signal: ctl.signal });
        if (c5Res.ok) {
          const json = (await c5Res.json()) as unknown;
          if (Array.isArray(json) && typeof json[0] === "string") {
            return json.join("");
          }
          if (Array.isArray(json) && Array.isArray(json[0])) {
            return (json[0] as unknown[])
              .map((seg) =>
                Array.isArray(seg) && typeof seg[0] === "string"
                  ? (seg[0] as string)
                  : typeof seg === "string"
                    ? seg
                    : "",
              )
              .join("");
          }
        }
      } catch {}

      // 2. Try HTTP POST to translate.googleapis.com (no URL query length limits)
      const postRes = await fetch(
        `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${source}&tl=${target}&dt=t`,
        {
          method: "POST",
          headers: {
            ...headers,
            "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
          },
          body: new URLSearchParams({ q: text }),
          signal: ctl.signal,
        },
      );
      if (postRes.ok) {
        const json = (await postRes.json()) as unknown;
        if (Array.isArray(json) && Array.isArray(json[0])) {
          return (json[0] as unknown[])
            .map((seg) =>
              Array.isArray(seg) && typeof seg[0] === "string" ? (seg[0] as string) : "",
            )
            .join("");
        }
      }

      // 3. Fallback to GET on translate.googleapis.com
      const getUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${source}&tl=${target}&dt=t&q=${encodeURIComponent(text)}`;
      const getRes = await fetch(getUrl, { headers, signal: ctl.signal });
      if (getRes.ok) {
        const json = (await getRes.json()) as unknown;
        if (Array.isArray(json) && Array.isArray(json[0])) {
          return (json[0] as unknown[])
            .map((seg) =>
              Array.isArray(seg) && typeof seg[0] === "string" ? (seg[0] as string) : "",
            )
            .join("");
        }
      }

      throw new Error("All Google Translate endpoints returned non-OK status");
    } catch (e) {
      if (attempt === MAX_ATTEMPTS) {
        console.error(`Google Translate exhausted ${MAX_ATTEMPTS} attempts for chunk:`, e);
        return text;
      }
      await new Promise((r) => setTimeout(r, 400 * Math.pow(1.5, attempt) + Math.random() * 200));
    } finally {
      clearTimeout(timer);
    }
  }
  return text;
}

// Re-force canonical labels + question number after translation. Google Translate
// sometimes reorders/renames "Answer:", "Solution:", "Column A:" — restore them.
export function normalizeTranslated(text: string, idx: number): string {
  let s = text.replace(/\r\n?/g, "\n");
  // Lowercase item labels shielded for translation: "__LC_a__" -> "a."
  s = s.replace(/_+\s*LC\s*_*\s*([a-hA-H])\s*_+\s*/g, (_m, l: string) => `${l.toLowerCase()}. `);
  // Google turns match-row labels "(a)" "(b)" into "(ए)" "(बी)". "(सी)" then became a
  // fake "C." option. Put the Latin labels back (question and options only).
  {
    const DEV: Record<string, string> = { ए: "a", बी: "b", सी: "c", डी: "d", ई: "e", एफ: "f" };
    const solAt = s.search(/^\s*(?:Solution|हल|समाधान)\s*[:：]/m);
    const head = solAt >= 0 ? s.slice(0, solAt) : s;
    const isAR = /\(\s*आर\s*\)|कारण|Reason/.test(head);
    const fixed = head
      // Assertion-Reason ("कथन (ए)", "दावा (ए)", "कारण (आर)") uses capital A / R.
      // Everywhere else - match rows "कैगा - (ए)", statements "(ए) केरल...",
      // "केवल (ए) और (बी)" - it is a lowercase a / b label.
      .replace(
        /((?:अभिकथन|कथन|दावा|दावे|कारण|Assertion|Reason)\s*)?\(\s*(एफ|बी|सी|डी|ए|ई|आर)\s*\)/g,
        (_m, ar: string | undefined, l: string) =>
          l === "आर"
            ? `${ar ?? ""}(R)`
            : `${ar ?? ""}(${ar || (isAR && l === "ए") ? DEV[l].toUpperCase() : DEV[l]})`,
      )
      // option codes "ए-1, बी-2" -> "a-1, b-2", and "1-डी, 2-सी" -> "1-d, 2-c"
      .replace(/(?<![ऀ-ॿ])(एफ|बी|सी|डी|ए|ई)(?=\s*[-–—]\s*\d)/g, (_m, l: string) => DEV[l])
      .replace(/(?<=\d\s*[-–—]\s*)(एफ|बी|सी|डी|ए|ई)(?![ऀ-ॿ])/g, (_m, l: string) => DEV[l]);
    s = fixed + (solAt >= 0 ? s.slice(solAt) : "");
  }
  s = s.replace(
    /^\s*(?:(?:[Qq]\.?(?:uestion|ue|ues)?|Problem|Prob|MCQ|Item|Task|Case)(?:[ \t]*(?:No|Num|Number|#)\.?)?|प्रश्न(?:[ \t]*(?:संख्या|सं\.?|क्र\.?|क्रमांक))?|प्र\.?[ \t]*(?:संख्या|सं\.?|क्र\.?|क्रमांक)?|सवाल(?:[ \t]*(?:संख्या|सं\.?|क्र\.?|क्रमांक))?|क्र\.?[ \t]*(?:सं\.?|संख्या)?|[?¿\uFFFD]+)?[ \t]*[:.-]?[ \t]*\d{1,4}\s*[:.\-)\s]\s*/i,
    `${idx}. `,
  );

  // Reunite orphaned numbers that are on a line by themselves: "1\nText..." -> "1 Text..."
  s = s.replace(/(?:^|\n)\s*(\((?:[1-9]|10|i{1,3}|iv|v)\)|[1-9]|10)[.)]?\s*\n\s*(?=\S)/g, "\n$1 ");

  // Break inline numbered statements inside question body before options (protect decimal numbers!)
  // A ratio "1:2" is not a list ("A. 1:2" became "A. 1:" + "2"), and the statement
  // must continue on the same line.
  s = s.replace(
    /((?<!\d)[:：])\s*(?=(?:[1-9]|10|\((?:[1-9]|10|i{1,3}|iv|v)\))\s*[.,):\-–—]?[^\S\n]+\S)/g,
    "$1\n",
  );
  // The dot of an option label ("A. 2") is never a sentence end: "A. 2 / B. 4"
  // became "A. 2 B." + "4".
  s = s.replace(
    /([।\?!;]|(?<!\d)(?<!^[ \t]*[A-Ha-h])\.(?!\d))\s*(?=(?:[2-9]|10|\((?:[2-9]|10|i{1,3}|iv|v)\))\s*[.,):\-–—]?[^\S\n]+[^\s\d\-–—])/gm,
    "$1\n",
  );
  s = s.replace(
    /([।\?!;]|(?<!\d)\.(?!\d))\s*(?=(?:उपर्युक्त|उपरोक्त|इनमें|निम्न|Which of the|Of the above)[^\n]*[\?？:])/gi,
    "$1\n",
  );

  s = s.replace(/^\s*(Ans(?:wer)?|उत्तर)\s*[:.-]\s*/gim, "Answer: ");
  s = s.replace(/^\s*(Sol(?:ution)?|समाधान|हल)\s*[:.-]\s*/gim, "Solution: ");
  s = s.replace(
    /^\s*(?:Column|कॉलम|स्तंभ|List|सूची|[?¿\uFFFD]+)[\s\-]*\(?([ABI12]|II)\)?(?:\([^\)\n]+\))?\s*[:.-]?\s*$/gim,
    (m, p1) => {
      return `Column ${/A|I|1/i.test(p1) ? "A" : "B"}:`;
    },
  );

  s = s.replace(/(?<=\S)[^\S\r\n]*(?=Solution:)/gi, "\n\n");
  s = s.replace(/^(Solution:\s*)(\S)/gim, "$1\n$2");

  // Fix "Code:" / "कूट :" glued to previous text or to options
  s = s.replace(
    /(?<=\S)[^\S\r\n]+((?:उत्तर\s*)?(?:कूट|कोड|Code|Codes)\s*(?::|:-|[-–—]|(?=\s*(?:[A-Ha-h]\.|\([a-hA-H1-8]\)|[A-Ha-h]\)))))/gim,
    "\n$1",
  );
  s = s.replace(
    /^((?:उत्तर\s*)?(?:कूट|कोड|Code|Codes)\s*[:.\-]*)[^\S\r\n]+(?=(?:[A-Ha-h]\.|\([a-hA-H1-8]\)|[A-Ha-h]\)))/gim,
    "$1\n",
  );
  // Only add space after option label if at line start or after 2+ spaces, and NOT followed by an abbreviation like B.C., A.D., C.E.
  s = s.replace(/(?:^|[^\S\r\n]{2,})([A-Ha-h]\.)(?!\s*[A-Za-z]\.)([^\s.])/gm, (m, g1, g2) => {
    return m.slice(0, m.length - g1.length - g2.length) + g1 + " " + g2;
  });
  s = s.replace(/(?<![A-Za-z0-9])(\([a-hA-H1-8]\)|[A-Ha-h]\))(?=[^\s:.\-])/g, "$1 ");
  s = s.replace(/(?<=\S)[^\S\r\n]{2,}(?=\((?:[1-9]|10|i{1,3}|iv|v|vi)\)\s+)/gi, "\n");

  // Remove dots/commas from sub-statements (e.g. "1. Text" -> "1 Text")
  s = s.replace(
    /(?<=\n)\s*(?:\(([1-9]|10)\)|([1-9]|10))\s*[.,):\-–—]?\s+(?=\S)/g,
    (m, g1, g2) => `${g2 || g1.replace(/[\(\)]/g, "")} `,
  );

  // Strictly enforce Column B numbers with NO dot (e.g., "1 Item", "2 Item")
  const colBMatch = s.match(/(Column\s*B:[\s\S]*)/i);
  if (colBMatch) {
    const colBPart = colBMatch[1];
    const cleanedColB = colBPart.replace(/(?:^|\n)\s*([1-5])\s*[.,):\-–—]\s*(?=\S)/g, "\n$1 ");
    s = s.slice(0, colBMatch.index) + cleanedColB;
  }

  s = splitHorizontalOptions(s);
  s = s.replace(/(?<=\S)\s+(?=(?:Answer|Ans)\s*[:.-])/gi, "\n");
  s = s.replace(/^((?:[A-Ha-h]\.)|(?:\([a-h1-8]\)))\s*\n\s*/gm, "$1 ");

  // Normalize step labels emitted by translation ("Step 1:", "चरण 1:", etc.) to "1 "
  s = s.replace(/(?:^|\n)\s*(?:Step|Chran|Pad|चरण|पद)\s*(\d+)\s*[:.\-)]\s*/gi, "\n$1 ");
  // Break inline numbered steps onto their own line ("... .  2. ..." -> newline, never splitting decimals)
  // A number followed by " - " is an ordering code ("A. 2 - 1 - 3 - 4"), never a step.
  // The dot of an option label ("C. 1 और 2 दोनों") is never a sentence end: that
  // split emptied option C and pushed its text down under a second "D.".
  s = s.replace(/((?<!\d)(?<!^[ \t]*[A-Ha-h])\.\s+)(?=\d{1,2}\s+[^\s\d\-–—])/gm, ".\n");
  // Clean dots after step numbers in Solution
  const solMatch = s.match(/(Solution:[\s\S]*)/i);
  if (solMatch) {
    let solText = solMatch[1];
    solText = solText.replace(
      /^([ \t]*)(?:\((\d+)\)|(\d+))\s*[.,):\-–—]?\s+/gm,
      (m, indent, g1, g2) => `${indent}${g2 || g1} `,
    );
    s = s.slice(0, solMatch.index) + solText;
  }
  // Some translations rewrite bullets — restore leading "* " for lines that start with a bullet char.
  s = s.replace(/^\s*[•·●○◦]\s+/gm, "* ");

  s = normalizeAnswerInText(s);
  s = normalizeOptionsInText(s);

  // Guarantee the question begins with canonical idx. prefix
  if (!/^\s*\d{1,4}\.\s+/.test(s)) {
    s = s.replace(/^\s*\d{1,4}[.:\-)\]\s]+/, `${idx}. `);
  }

  // Collapse 3+ blank lines
  s = s.replace(/\n{3,}/g, "\n\n").trim();
  return s;
}

// Simple concurrency-limited map.
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, i: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers: Promise<void>[] = [];
  const runWorker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i], i);
    }
  };
  for (let i = 0; i < Math.min(limit, items.length); i++) workers.push(runWorker());
  await Promise.all(workers);
  return results;
}

export const translateBatchToOpposite = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: { batchId: string }) => {
    if (!data?.batchId) throw new Error("batchId required");
    return data;
  })
  .handler(async ({ data, context }) => {
    const { supabase } = context;
    const { data: rows, error } = await supabase
      .from("questions")
      .select("id, idx, formatted_output")
      .eq("batch_id", data.batchId)
      .eq("status", "done")
      .order("idx", { ascending: true });
    if (error) throw new Error(`Could not load questions: ${error.message}`);
    if (!rows || rows.length === 0)
      throw new Error("Nothing to translate — no completed questions.");

    // Extract the question/options portion (before Solution:) to detect whether the source question is English or Hindi.
    // Gemini solution is in Hindi by default, so we only evaluate the question body to detect the original language.
    let devanagariCount = 0;
    let latinCount = 0;
    for (const r of rows) {
      const text = splitPassage(r.formatted_output ?? "").body;
      const match = text.match(/\b(?:Solution|हल|समाधान)\s*:/i);
      const questionPrefix = match ? text.slice(0, match.index) : text;
      devanagariCount += (questionPrefix.match(/[\u0900-\u097F]/g) || []).length;
      latinCount += (questionPrefix.match(/[a-zA-Z]/g) || []).length;
    }

    // If question body is predominantly Hindi (Devanagari), translate to English ("en").
    // If question body is predominantly English (Latin), translate to Hindi ("hi").
    const isHindiSource = devanagariCount > latinCount;
    const majorityTarget: "en" | "hi" = isHindiSource ? "en" : "hi";

    const translated = await mapLimit(rows, 8, async (r) => {
      const full = (r.formatted_output ?? "").trim();
      if (!full) return { idx: r.idx, formatted_output: "" };
      // A reading passage is translated as plain prose, apart from the question
      // formatter, then put back above the question.
      const { passage, body } = splitPassage(full);
      const src = body.trim();
      try {
        const textToTranslate = majorityTarget === "hi" ? protectOptionsForTranslation(src) : src;
        const [out, passageOut] = await Promise.all([
          gtranslate(textToTranslate, "auto", majorityTarget),
          passage ? gtranslate(passage, "auto", majorityTarget).catch(() => passage) : null,
        ]);
        return {
          idx: r.idx,
          formatted_output: withPassage(normalizeTranslated(out, r.idx), passageOut),
        };
      } catch (e) {
        console.error("translate failed for idx", r.idx, e);
        // Fall back to the original so the download never fully fails.
        return { idx: r.idx, formatted_output: full };
      }
    });
    return { questions: translated, targetLang: majorityTarget };
  });
