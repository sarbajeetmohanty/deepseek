// Per-question settings that ride inside the stored text, so no database change
// is needed:
//
// - Option count (4 or 5). A 4-option question is stored EXACTLY as before (no
//   marker), so its DeepSeek request, cache key and cost are unchanged.
// - Reading passage ("Subjective" tab). The passage is stored on the first
//   question of its group and shown above it. It is NOT sent to DeepSeek, so the
//   request (and its cost) is the same as for the question alone.
//
// raw_text is never shown to users; formatted_output is, so every place that
// shows, copies, translates or exports it goes through splitPassage().
import { parseQuestions, stripChatPrefix } from "./parse-questions";

export type OptionCount = 4 | 5;

const OPTIONS_5 = "⟦⟦OPTIONS 5⟧⟧";
const PASSAGE_OPEN = "⟦⟦PASSAGE⟧⟧";
const PASSAGE_CLOSE = "⟦⟦/PASSAGE⟧⟧";

/** Build the stored raw_text for one question. */
export function packRaw(
  text: string,
  opts: { optionCount?: OptionCount; passage?: string | null },
) {
  let out = "";
  if (opts.optionCount === 5) out += `${OPTIONS_5}\n`;
  if (opts.passage && opts.passage.trim())
    out += `${PASSAGE_OPEN}\n${opts.passage.trim()}\n${PASSAGE_CLOSE}\n`;
  return out + text;
}

/** Read the stored raw_text back into the question text and its settings. */
export function unpackRaw(raw: string): {
  text: string;
  optionCount: OptionCount;
  passage: string | null;
} {
  let s = raw;
  let optionCount: OptionCount = 4;
  let passage: string | null = null;
  if (s.startsWith(`${OPTIONS_5}\n`)) {
    optionCount = 5;
    s = s.slice(OPTIONS_5.length + 1);
  }
  if (s.startsWith(`${PASSAGE_OPEN}\n`)) {
    const end = s.indexOf(`\n${PASSAGE_CLOSE}\n`);
    if (end > 0) {
      passage = s.slice(PASSAGE_OPEN.length + 1, end);
      s = s.slice(end + PASSAGE_CLOSE.length + 2);
    }
  }
  return { text: s, optionCount, passage };
}

/** Put the passage above a finished answer. */
export function withPassage(output: string, passage: string | null): string {
  if (!passage || !passage.trim()) return output;
  return `${PASSAGE_OPEN}\n${passage.trim()}\n${PASSAGE_CLOSE}\n${output}`;
}

/** Separate a shown answer into its passage (if any) and the question itself. */
export function splitPassage(text: string): { passage: string | null; body: string } {
  if (!text || !text.startsWith(`${PASSAGE_OPEN}\n`)) return { passage: null, body: text };
  const end = text.indexOf(`\n${PASSAGE_CLOSE}`);
  if (end < 0) return { passage: null, body: text };
  return {
    passage: text.slice(PASSAGE_OPEN.length + 1, end),
    body: text.slice(end + PASSAGE_CLOSE.length + 1).replace(/^\n/, ""),
  };
}

/** Plain text for copying: the passage as an ordinary paragraph, then the question. */
export function toPlainText(text: string): string {
  const { passage, body } = splitPassage(text);
  return passage ? `${passage}\n\n${body}` : text;
}

/**
 * Keep at most 4 options when 4 were chosen. An extra option (E.) is removed,
 * except when it is the answer - dropping the correct option would be worse.
 */
export function limitOptions(text: string, optionCount: OptionCount): string {
  if (optionCount !== 4) return text;
  const answerAt = text.search(/^\s*Answer\s*:/im);
  if (answerAt < 0) return text;
  const answer = (text.slice(answerAt).match(/^\s*Answer\s*:\s*\(?([A-H])\b/i) || [])[1];
  const head = text.slice(0, answerAt);
  const kept = head
    .split("\n")
    .filter((l) => {
      const m = l.match(/^\s*\(?([E-H])[.)]\s/);
      return !m || m[1] === answer?.toUpperCase();
    })
    .join("\n");
  return kept + text.slice(answerAt);
}

// --- Subjective (reading passage) parsing ----------------------------------

// A line that opens a reading passage.
const PASSAGE_HEAD =
  /^\s*(?:directions?\b|read the (?:following|given|below)\b|(?:the )?following (?:passage|paragraph)\b|(?:unseen )?passage\b|comprehension\b|निर्देश|गद्यांश|अनुच्छेद|निम्नलिखित (?:गद्यांश|अनुच्छेद))/i;
// A line that starts a numbered question: "1.", "Q1.", "1)", "प्रश्न 1.".
const QUESTION_START = /^\s*(?:Q\.?\s*|प्रश्न\s*|प्र\.?\s*)?\d{1,4}\s*[.):]\s*\S/i;

/**
 * Split pasted text into questions, keeping each reading passage with the first
 * question that follows it. Text above the first question is a passage; later
 * passages start at a "Directions / Read the following passage" line.
 */
export function parseSubjective(
  raw: string,
): { idx: number; text: string; passage: string | null }[] {
  if (typeof raw !== "string") return [];
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => stripChatPrefix(l));

  type Seg = { passage: string[]; body: string[] };
  const segs: Seg[] = [{ passage: [], body: [] }];
  let cur = segs[0];
  let inPassage = true;
  for (const line of lines) {
    if (!line.trim()) {
      (inPassage ? cur.passage : cur.body).push("");
      continue;
    }
    if (!inPassage && PASSAGE_HEAD.test(line)) {
      cur = { passage: [line], body: [] };
      segs.push(cur);
      inPassage = true;
      continue;
    }
    if (inPassage) {
      if (QUESTION_START.test(line)) {
        inPassage = false;
        cur.body.push(line);
      } else {
        cur.passage.push(line);
      }
      continue;
    }
    cur.body.push(line);
  }

  const out: { idx: number; text: string; passage: string | null }[] = [];
  let orphan = ""; // a passage with no question after it is kept with the next one
  for (const seg of segs) {
    const passage = [orphan, seg.passage.join("\n")]
      .filter((p) => p.trim())
      .join("\n\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const qs = seg.body.some((l) => l.trim()) ? parseQuestions(seg.body.join("\n")) : [];
    if (qs.length === 0) {
      orphan = passage;
      continue;
    }
    orphan = "";
    qs.forEach((q, i) =>
      out.push({ idx: q.idx, text: q.text, passage: i === 0 && passage ? passage : null }),
    );
  }

  // Same rule as parseQuestions: duplicate or out-of-order numbers (each passage
  // restarting at 1) are renumbered 1..n so the output stays coherent.
  const idxs = out.map((q) => q.idx);
  const monotonic = idxs.every((v, i) => i === 0 || v > idxs[i - 1]);
  if (new Set(idxs).size !== idxs.length || !monotonic)
    return out.map((q, i) => ({ ...q, idx: i + 1 }));
  return out;
}
