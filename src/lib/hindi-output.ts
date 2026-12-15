// Hindi output assembly for the DeepSeek solver.
//
// A Hindi question is translated to English, solved in English, and the answer
// translated back (see deepseek.server.ts for why: it keeps the DeepSeek bill
// low). The old return leg translated the WHOLE answer back, question and
// options included, and that second machine translation is what users saw as a
// "new question": "सुमेलित कीजिए" came back as "सारांशित किया गया", the option
// code "a-1, b-2" came back as "ए-1, बी-2", English options turned Hindi, and
// sometimes the option labels were scrambled or lost.
//
// This module keeps the model's STRUCTURE (numbering, Column A/B layout, option
// order, any recoding of match codes) but puts the user's ORIGINAL text back on
// every question/option line, and translates only the solution. It makes no
// DeepSeek call and changes nothing about the DeepSeek request, so the per-batch
// DeepSeek cost is exactly what it was. Only the free Google Translate leg sees
// less text.
//
// Matching works because the English the model received (`rawEn`) is a
// line-for-line translation of the original (`rawHi`): each model line is
// matched to the most similar English source cell, and that cell's Hindi
// original is used. Anything that cannot be matched with confidence is
// translated exactly as before, so the worst case is the old behaviour.

import { stripChatPrefix } from "./parse-questions";

export type Translate = (text: string, source: string, target: string) => Promise<string>;

type Cell = {
  hi: string;
  en: string;
  tokens: Set<string>;
  kind: "title" | "option" | "text";
  letter?: string;
  label?: string;
  /** One half of a "1 left - (a) right" match row; never joined with neighbours. */
  half?: boolean;
};

const ANSWER_LINE = /^\s*(?:Answer|Ans|उत्तर)\s*[:.\-]/i;
const HEADER_LINE = /^\s*(?:Column|List|कॉलम|स्तंभ|सूची)[\s\-]*\(?(?:A|B|I{1,2}|1|2)\)?\s*:?\s*$/i;
const QUESTION_PREFIX =
  /^\s*(?:#+\s*)?(?:(?:[Qq]\.?(?:uestion|ue|ues)?|Problem|MCQ)(?:\s*(?:No|Num|Number|#)\.?)?|प्रश्न(?:\s*(?:संख्या|सं\.?|क्र\.?))?|प्र\.?|सवाल)?\s*[:.\-]?\s*\d{1,4}\s*[.:\-)\]]?\s+/i;
// Option labels the source may use: A. (A) A) a) (a) क. (क) क)
const SOURCE_OPTION = /^\s*(?:([A-Ea-e])\)|\(([A-Ea-e])\)|([A-E])\.|([क-ङ])[.)]|\(([क-ङ])\))\s*/;
const HINDI_OPTION_LETTER: Record<string, string> = { क: "A", ख: "B", ग: "C", घ: "D", ङ: "E" };
const ITEM_LABEL =
  /^\s*(?:\(?(?:[a-hA-H]|[ivx]{1,4}|\d{1,2})\)|(?:[a-hA-H]|[ivx]{1,4}|\d{1,2})\.)\s*/i;
const PIPE = /\s*[|｜│]\s*/;
const STOPWORDS = new Set(
  "the of a an to in on at by for and or is are was were be been with from as that this which these those its it their his her following given below above".split(
    " ",
  ),
);
const MATCH_THRESHOLD = 0.5;
// Chat-export prefixes pasted along with questions ("[12/15/2026 1:13 PM] Name: ")
// are dropped from source lines; questions stored before the parser learned this
// format still carry them.
const stripChatStamp = stripChatPrefix;

/** The digits and single letters of a code, in order: "1-c, 2-a" -> "1c2a". */
function codeSignature(s: string): string {
  return (s.toLowerCase().match(/\d{1,2}|\b[a-h]\b/g) || []).join("");
}

function tokens(en: string): Set<string> {
  const out = new Set<string>();
  for (const t of en
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")) {
    if (!t) continue;
    if (/^[a-z]$/.test(t)) continue; // single letters are labels and initials
    if (STOPWORDS.has(t)) continue;
    // Crude stem: the model and Google often differ only by suffix
    // ("America" / "American", "elected" / "election").
    out.add(t.length > 5 ? t.slice(0, 5) : t);
  }
  return out;
}

function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return (2 * shared) / (a.size + b.size);
}

/** True for option/code text made only of short numbers, single letters and separators: "2 - 1 - 3 - 4", "a-3, b-1", "1 और 3". */
export function isCodeOnly(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return /^(?:\(?(?:\d{1,2}|[a-hA-H])\)?|[\s,;:\-–—/&]|and|or|और|तथा)+$/.test(t);
}

function stripItemLabel(s: string): string {
  return s.replace(ITEM_LABEL, "").trim();
}

/** Split one source line pair into aligned cells (handles "left | a. right" table rows). */
function lineCells(hi: string, en: string): { hi: string; en: string }[] {
  const hiParts = hi.split(PIPE).filter((p) => p.trim());
  if (hiParts.length < 2) return [{ hi, en }];
  const enParts = en.split(PIPE).filter((p) => p.trim());
  if (enParts.length === hiParts.length) return hiParts.map((h, i) => ({ hi: h, en: enParts[i] }));
  // Google Translate often drops the pipe. Recover the split from the right-hand
  // cell's own label ("a.", "b."), which survives translation.
  if (hiParts.length === 2) {
    const label = hiParts[1].trim().match(/^\(?([a-hA-H1-9])[.)]/);
    if (label) {
      const re = new RegExp(`\\s\\(?${label[1]}[.)]\\s`, "i");
      const at = en.search(re);
      if (at > 0)
        return [
          { hi: hiParts[0], en: en.slice(0, at) },
          { hi: hiParts[1], en: en.slice(at) },
        ];
    }
  }
  return [{ hi, en }];
}

function buildCells(rawHi: string, rawEn: string): Cell[] | null {
  const hiLines = rawHi.split("\n").map((l) => l.trim());
  const enLines = rawEn.split("\n").map((l) => l.trim());
  if (hiLines.length !== enLines.length) return null;
  const cells: Cell[] = [];
  let seenTitle = false;
  for (let i = 0; i < hiLines.length; i++) {
    const hi = stripChatStamp(hiLines[i]);
    const en = stripChatStamp(enLines[i]);
    if (!hi) continue;
    if (ANSWER_LINE.test(hi) || ANSWER_LINE.test(en)) continue;
    if (!seenTitle) {
      seenTitle = true;
      const h = hi.replace(QUESTION_PREFIX, "").trim();
      const e = en.replace(QUESTION_PREFIX, "").trim();
      cells.push({ hi: h, en: e, tokens: tokens(e), kind: "title" });
      continue;
    }
    const opt = hi.match(SOURCE_OPTION);
    if (opt && !PIPE.test(hi)) {
      const raw = opt[1] || opt[2] || opt[3] || opt[4] || opt[5];
      const letter = HINDI_OPTION_LETTER[raw] ?? raw.toUpperCase();
      const h = hi.slice(opt[0].length).trim();
      const e = en.replace(SOURCE_OPTION, "").trim();
      cells.push({ hi: h, en: e, tokens: tokens(e), kind: "option", letter });
      continue;
    }
    // A match row "1 कैगा - (a) गुजरात": the model often rebuilds it as Column A
    // "a. Kaiga" and Column B "1 Gujarat". Matching those against the whole row
    // printed the full row (or a broken piece of it) in each column. The row's two
    // halves are offered as extra candidates; the whole row stays for models that
    // keep the row layout. Halves never join with neighbours (see rebuildQuestion).
    const halves = matchRowHalves(hi, en);
    for (const c of lineCells(hi, en)) {
      // "कथन 1. ..." -> label kept aside; the model numbers statements itself.
      const lab = stripItemLabel(c.hi).match(STATEMENT_LABEL_HI);
      const h = stripItemLabel(c.hi).replace(STATEMENT_LABEL_HI, "").trim();
      const e = stripItemLabel(c.en).replace(STATEMENT_LABEL_EN, "").trim();
      if (!h) continue;
      cells.push({
        hi: h,
        en: e,
        tokens: tokens(e),
        kind: "text",
        label: lab ? lab[0] : undefined,
      });
    }
    for (const c of halves) cells.push({ ...c, tokens: tokens(c.en), kind: "text", half: true });
  }
  return cells;
}

const ROW_START = /^\s*\(?\d{1,2}\)?[.)]?\s+/;

function matchRowHalves(hi: string, en: string): { hi: string; en: string }[] {
  if (PIPE.test(hi) || !ROW_START.test(hi)) return [];
  const mh = hi.match(/^(.+?)\s*[-–—:]+\s*\(([a-h])\)\s*(\S.*)$/);
  if (!mh) return [];
  const re = new RegExp(`^(.+?)\\s*[-–—:]*\\s*\\(\\s*${mh[2]}\\s*\\)\\s*(\\S.*)$`, "i");
  const me = en.match(re);
  if (!me) return [];
  const left = { hi: mh[1].replace(ROW_START, "").trim(), en: me[1].replace(ROW_START, "").trim() };
  const right = { hi: mh[3].trim(), en: me[2].trim() };
  if (!left.hi || !right.hi || !left.en || !right.en) return [];
  return [left, right];
}

const STATEMENT_LABEL_HI = /^\s*(?:कथन|अभिकथन|Statement)\s*[-–]?\s*\(?\d{1,2}\)?\s*[.:\-)]?\s*/i;
const STATEMENT_LABEL_EN = /^\s*Statement\s*[-–]?\s*\(?\d{1,2}\)?\s*[.:\-)]?\s*/i;

/**
 * The source's options can be trusted letter-for-letter only when they are a
 * clean set: each letter once, one per line, none holding another option inline.
 */
function cleanOptionSet(cells: Cell[]): Map<string, Cell> | null {
  const opts = cells.filter((c) => c.kind === "option");
  const byLetter = new Map<string, Cell>();
  for (const c of opts) {
    if (!c.letter || byLetter.has(c.letter)) return null;
    if (/\s\(?[B-E][.)]\s/.test(c.hi)) return null;
    byLetter.set(c.letter, c);
  }
  return byLetter.size >= 2 ? byLetter : null;
}

type HeadLine = {
  prefix: string;
  content: string;
  kind: "title" | "option" | "text";
  letter?: string;
  keep?: boolean;
};

function parseHead(head: string): HeadLine[] {
  const out: HeadLine[] = [];
  let seenTitle = false;
  for (const line of head.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (HEADER_LINE.test(t)) {
      out.push({ prefix: t, content: "", kind: "text", keep: true });
      continue;
    }
    if (!seenTitle) {
      seenTitle = true;
      const m = t.match(/^\s*(?:Q\.?\s*)?\d{1,4}\s*[.)]?\s+/i);
      out.push({ prefix: m ? m[0] : "", content: m ? t.slice(m[0].length) : t, kind: "title" });
      continue;
    }
    let m = t.match(/^([A-H])[.)]\s*/);
    if (m) {
      out.push({
        prefix: `${m[1]}. `,
        content: t.slice(m[0].length),
        kind: "option",
        letter: m[1],
      });
      continue;
    }
    // "(a) text" statements keep their "(a)" label.
    m = t.match(/^(?:\(?[a-h][.)]|\(\d{1,2}\)|\d{1,2}\s*[.)]?)\s+/);
    if (m) {
      out.push({ prefix: m[0], content: t.slice(m[0].length), kind: "text" });
      continue;
    }
    out.push({ prefix: "", content: t, kind: "text" });
  }
  return out;
}

/**
 * Rebuild the question part in the source language. Returns the lines, plus the
 * indexes whose content still needs translating (no confident source match).
 */
export function rebuildQuestion(
  headEn: string,
  rawHi: string,
  rawEn: string,
): {
  lines: HeadLine[];
  unmatched: number[];
  sourceOptions: Map<string, Cell> | null;
  recoded: boolean;
} | null {
  const cells = buildCells(rawHi, rawEn);
  if (!cells || cells.length === 0) return null;
  const lines = parseHead(headEn);
  if (lines.length === 0) return null;
  const used = new Set<number>();
  const unmatched: number[] = [];
  const srcOpts = cleanOptionSet(cells);
  const modelLetters = lines.filter((l) => l.kind === "option").map((l) => l.letter!);
  // Letter alignment needs the same option letters on both sides (a source E the
  // model dropped is fine: it is added back afterwards).
  const lettersAgree =
    !!srcOpts && modelLetters.length > 0 && modelLetters.every((l) => srcOpts.has(l));
  // True once any code option was re-coded by the model (e.g. "1-c" -> "a-3"); the
  // source's codes then no longer fit the layout and must not be added back.
  let recoded = false;

  lines.forEach((ln, li) => {
    if (ln.keep) return;
    if (!ln.content.trim()) {
      // An option label the model left empty ("D.") gets the source's text.
      const same = ln.kind === "option" && lettersAgree ? srcOpts!.get(ln.letter!) : undefined;
      if (same) {
        ln.content = same.hi;
        ln.keep = true;
      }
      return;
    }

    if (ln.kind === "option") {
      const same = lettersAgree ? srcOpts!.get(ln.letter!) : undefined;
      // Codes and orderings ("2 - 1 - 3 - 4", "a-3, b-1") are language-neutral.
      // The model may have re-coded them to fit its own column labels, so the
      // source text is used only when it encodes exactly the same code.
      if (isCodeOnly(ln.content)) {
        if (same && codeSignature(same.hi) === codeSignature(ln.content)) ln.content = same.hi;
        else recoded = true;
        ln.keep = true;
        return;
      }
      if (same) {
        // Same letter, same option - unless another source option is clearly the
        // better match, which would mean the model reordered the options.
        const want = tokens(ln.content);
        const sameScore = dice(want, same.tokens);
        let other = 0;
        for (const [l, c] of srcOpts!)
          if (l !== ln.letter) other = Math.max(other, dice(want, c.tokens));
        if (!(other >= MATCH_THRESHOLD && other - sameScore >= 0.2)) {
          ln.content = same.hi;
          ln.keep = true;
          return;
        }
      }
    } else if (ln.kind !== "title" && isCodeOnly(ln.content)) {
      ln.keep = true;
      return;
    }
    const want = tokens(ln.content);
    let best = -1;
    let bestScore = 0;
    let bestHi = "";
    // Best score among candidates whose text DIFFERS from the winner. Two near-equal
    // but different candidates ("women of England" / "women of America") mean the
    // match is a guess, and a guess is not good enough to print as the question.
    // A joined span that contains the winner (or is contained by it) is the same
    // text, not a rival. Rivals are tracked per candidate so the check is exact.
    const seen: { hi: string; score: number }[] = [];
    let rivalScore = 0;
    const consider = (score: number, hi: string, idx: number) => {
      // Prefer an unused cell when scores tie, so duplicate rows map one-to-one.
      const adj = score - (used.has(idx) ? 0.01 : 0);
      seen.push({ hi, score: adj });
      if (adj > bestScore) {
        bestScore = adj;
        best = idx;
        bestHi = hi;
      }
    };
    for (let ci = 0; ci < cells.length; ci++) {
      const c = cells[ci];
      let s = dice(want, c.tokens);
      if (ln.kind === "title" && c.kind === "title") s += 0.2;
      if (ln.kind === "option" && c.kind === "option") s += c.letter === ln.letter ? 0.15 : 0.05;
      if (ln.kind !== "option" && c.kind === "option") s -= 0.2;
      consider(s, c.hi, ci);
      // A model line may join a statement the source split across 2-3 lines.
      if (c.kind !== "option" && !c.half) {
        let enJoin = c.en;
        let hiJoin = c.hi;
        for (
          let k = 1;
          k <= 2 && ci + k < cells.length && cells[ci + k].kind === "text" && !cells[ci + k].half;
          k++
        ) {
          enJoin += " " + cells[ci + k].en;
          hiJoin += " " + cells[ci + k].hi;
          consider(
            dice(want, tokens(enJoin)) + (ln.kind === "title" && c.kind === "title" ? 0.2 : 0),
            hiJoin,
            ci,
          );
        }
      }
    }
    for (const c of seen) {
      if (c.hi === bestHi || c.hi.includes(bestHi) || bestHi.includes(c.hi)) continue;
      rivalScore = Math.max(rivalScore, c.score);
    }
    if (best >= 0 && bestScore >= MATCH_THRESHOLD && bestScore - rivalScore >= 0.05) {
      used.add(best);
      // Keep "कथन 1." only where the model itself wrote "Statement 1".
      const label = /^\s*Statement\s*\(?\d/i.test(ln.content) ? (cells[best].label ?? "") : "";
      // The source may number its statements "1 text" (no dot), which survives into
      // the cell; the model's own "1 " prefix would then print "1 1 text".
      let hiText = bestHi;
      const own = ln.prefix.trim().match(/^\(?(\d{1,2}|[a-h])\)?[.)]?$/i);
      if (own) {
        hiText = hiText.replace(new RegExp(`^\\(?${own[1]}\\)?\\s*[.)]?\\s+`, "i"), "");
        // A source bullet ("* जिला") under the model's number would print "1 * जिला".
        hiText = hiText.replace(/^[*•●▪◦]\s+/, "");
      }
      ln.content = label + hiText;
      ln.keep = true;
    } else {
      unmatched.push(li);
    }
  });

  return { lines, unmatched, sourceOptions: lettersAgree ? srcOpts : null, recoded };
}

// --- Solution leg ----------------------------------------------------------

// Option letters in the English solution ("Option B", "options C and D",
// "A is the correct answer") are shielded so Google keeps them in English
// instead of writing "विकल्प बी". ZX..ZX was verified to pass through intact.
function shieldLetters(s: string): string {
  const mark = (l: string) => `ZX${l}ZX`;
  // Letters are matched upper-case only, so the article "a" is never touched.
  return s
    .replace(
      /\b([Oo]ptions?\s*)((?:\(?[A-E]\)?(?![A-Za-z])(?:\s*(?:,|and|or|&)\s*)?)+)/g,
      (_m, w: string, list: string) =>
        w + list.replace(/\(?([A-E])\)?/g, (_x, l: string) => mark(l)),
    )
    .replace(/\(([A-E])\)/g, (_m, l: string) => mark(l))
    .replace(
      /\b([A-E])(?=\s+is\s+(?:the\s+)?(?:correct|incorrect|right|wrong|true|false)\b)/g,
      (_m, l: string) => mark(l),
    )
    .replace(
      /(\b[Aa]nswer\s*(?:is\s*)?:?\s*)([A-E])(?![A-Za-z])/g,
      (_m, w: string, l: string) => w + mark(l),
    );
}
function unshieldLetters(s: string): string {
  return s.replace(/ZX\s*([A-E])\s*ZX/gi, (_m, l: string) => l.toUpperCase());
}

type SolLine = { prefix: string; body: string; translate: boolean };

function parseTail(tailEn: string): SolLine[] {
  const out: SolLine[] = [];
  for (const raw of tailEn.split("\n")) {
    const t = raw.trim();
    if (!t) continue;
    const ans = t.match(/^(?:Answer|Ans|उत्तर)\s*[:.\-]\s*(?:Option\s*)?\(?([A-E])\)?\.?\s*(.*)$/i);
    if (ans) {
      const rest = ans[2].trim();
      out.push({
        prefix: `Answer: ${ans[1].toUpperCase()}${rest ? " " : ""}`,
        body: rest,
        translate: !!rest && !isCodeOnly(rest),
      });
      continue;
    }
    const sol = t.match(/^(?:Solution|Sol)\s*[:.\-]\s*(.*)$/i);
    if (sol) {
      out.push({ prefix: "Solution:", body: "", translate: false });
      if (sol[1].trim())
        out.push({ prefix: "", body: sol[1].trim(), translate: !isCodeOnly(sol[1]) });
      continue;
    }
    const step = t.match(/^(\d{1,2})\s*[.)]?\s+(.*)$/) || t.match(/^([-*•])\s+(.*)$/);
    if (step) {
      out.push({ prefix: `${step[1]} `, body: step[2], translate: !isCodeOnly(step[2]) });
      continue;
    }
    out.push({ prefix: "", body: t, translate: !isCodeOnly(t) });
  }
  return out;
}

/**
 * Translate a list of English lines to Hindi in ONE call, keeping line count.
 * Returns null if Google merged or split lines, so the caller can fall back.
 */
async function translateLines(lines: string[], translate: Translate): Promise<string[] | null> {
  if (lines.length === 0) return [];
  const joined = lines.map((l) => shieldLetters(l).replace(/\n/g, " ")).join("\n");
  const out = await translate(joined, "en", "hi");
  const parts = out.replace(/\r\n?/g, "\n").split("\n");
  if (parts.length !== lines.length) return null;
  return parts.map((p) => unshieldLetters(p).trim());
}

/**
 * English solver output -> Hindi, keeping the user's original question text.
 * Returns null when the output cannot be split safely; the caller then uses the
 * previous whole-text translation, unchanged.
 */
export async function assembleHindiOutput(
  outEn: string,
  rawHi: string,
  rawEn: string,
  translate: Translate,
): Promise<string | null> {
  const text = outEn.replace(/\r\n?/g, "\n");
  const ansAt = text.search(/^\s*(?:Answer|Ans)\s*[:.\-]/im);
  if (ansAt <= 0) return null;
  const headEn = text.slice(0, ansAt);
  const tailEn = text.slice(ansAt);

  const rebuilt = rebuildQuestion(headEn, rawHi, rawEn);
  if (!rebuilt) return null;
  const tail = parseTail(tailEn);

  // Question lines the source could not supply, and the solution, go out in two
  // parallel calls, so this is no slower than the single call it replaces.
  const headTodo = rebuilt.unmatched.map((i) => rebuilt.lines[i].content);
  const tailTodoIdx = tail.map((l, i) => (l.translate ? i : -1)).filter((i) => i >= 0);
  const [headHi, tailHi] = await Promise.all([
    translateLines(headTodo, translate),
    translateLines(
      tailTodoIdx.map((i) => tail[i].body),
      translate,
    ),
  ]);
  if (!headHi || !tailHi) return null;

  rebuilt.unmatched.forEach((li, k) => {
    rebuilt.lines[li].content = headHi[k];
  });
  tailTodoIdx.forEach((ti, k) => {
    tail[ti].body = tailHi[k];
  });

  const headOut: string[] = [];
  for (const ln of rebuilt.lines)
    headOut.push(ln.content ? `${ln.prefix}${ln.content}` : ln.prefix);

  // Every option in the source is kept, even one the model left out - a fifth
  // option (E.) above all, since the model's format names only A-D.
  if (rebuilt.sourceOptions && !rebuilt.recoded) {
    for (const [letter, cell] of [...rebuilt.sourceOptions].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (headOut.some((l) => l.startsWith(`${letter}. `))) continue;
      // After the last option with an earlier letter, else before the first option.
      const after = lastIndexWhere(headOut, (l) => /^[A-H]\.\s/.test(l) && l[0] < letter);
      const at = after >= 0 ? after + 1 : headOut.findIndex((l) => /^[A-H]\.\s/.test(l));
      if (at < 0) break;
      headOut.splice(at, 0, `${letter}. ${cell.hi}`);
    }
  }

  const tailOut = tail.map((l) =>
    l.prefix === "Solution:" ? l.prefix : `${l.prefix}${l.body}`.trimEnd(),
  );
  return `${headOut.join("\n")}\n${tailOut.join("\n")}`;
}

/**
 * English questions: the model's text is kept as-is, but if the source had a
 * fifth option (E.) that the model dropped, put it back verbatim.
 */
export function restoreMissingFifthOption(out: string, raw: string): string {
  const ansAt = out.search(/^\s*(?:Answer|Ans)\s*[:.\-]/im);
  if (ansAt <= 0) return out;
  const head = out.slice(0, ansAt);
  if (/^\s*E[.)]\s/m.test(head) || !/^\s*D[.)]\s/m.test(head)) return out;
  const e = raw.split(/\r?\n/).find((l) => /^\s*(?:E[.)]|\(E\)|\(e\)|e\))\s*\S/.test(l));
  if (!e) return out;
  const eText = e.replace(/^\s*(?:E[.)]|\(E\)|\(e\)|e\))\s*/, "").trim();
  const lines = head.replace(/\s+$/, "").split("\n");
  const lastOpt = lastIndexWhere(lines, (l) => /^\s*[A-D][.)]\s/.test(l));
  if (lastOpt < 0) return out;
  lines.splice(lastOpt + 1, 0, `E. ${eText}`);
  return `${lines.join("\n")}\n${out.slice(ansAt)}`;
}

// Array.prototype.findLastIndex is ES2023; the project targets ES2022.
function lastIndexWhere<T>(arr: T[], pred: (v: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) return i;
  return -1;
}
