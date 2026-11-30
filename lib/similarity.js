'use strict';

// Similarity between exam answers, to point a teacher at pairs worth a closer look. It is a hint, never proof.
//
// Each answer is reduced to tokens with the parts students change to hide copying taken out: comments, #include lines,
// spacing, variable and function names (all become V), numbers (N), strings (S) and characters (C). Keywords, library
// names and operators stay. The token stream is cut into overlapping runs of K tokens ("grams"). Two answers are compared
// by how many grams they share. Grams that come from the starter code, or that most of the class has (the usual
// `for (i = 0; i < n; i++)`), are left out first, so honest answers to a simple task do not all look copied.

const K = 6; // tokens per gram
const MIN_GRAMS = 15; // an answer with fewer distinct grams left is too small to judge
const COMMON_SHARE = 0.5; // with enough answers, a gram more than half of them have is boilerplate
const COMMON_MIN_ANSWERS = 5;

// Names that are kept as themselves: C and C++ keywords and the library names every answer uses the same way.
const KEEP = new Set(`auto break case char const continue default do double else enum extern float for goto if inline int long
register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false
alignas alignof and asm catch class constexpr const_cast decltype delete dynamic_cast explicit export friend mutable namespace
new noexcept not nullptr operator or private protected public reinterpret_cast static_assert static_cast template this throw
try typeid typename using virtual xor NULL std cin cout cerr endl string vector map set pair queue stack deque
printf scanf puts gets fgets getchar putchar malloc calloc realloc free strlen strcpy strncpy strcmp strcat memset memcpy
sqrt pow abs fabs min max sort swap size push_back pop_back begin end main`.split(/\s+/));

const TOKEN_RE = /[A-Za-z_]\w*|\d[\w.]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|<<=|>>=|->|\+\+|--|<<|>>|<=|>=|==|!=|&&|\|\||[-+*/%=&|^!~<>?:;,.(){}[\]]/g;

/** Tokens of a C/C++ source, each { t, line }, with comments and preprocessor lines removed. */
function tokenize(code) {
  // Blank out comments but keep their newlines, so line numbers stay right.
  const text = String(code)
    .replace(/\r\n?/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '');
  const out = [];
  text.split('\n').forEach((lineText, i) => {
    if (/^\s*#/.test(lineText)) return;
    for (const m of lineText.matchAll(TOKEN_RE)) {
      const raw = m[0];
      let t = raw;
      if (/^[A-Za-z_]/.test(raw)) t = KEEP.has(raw) ? raw : 'V';
      else if (/^\d/.test(raw)) t = 'N';
      else if (raw[0] === '"') t = 'S';
      else if (raw[0] === "'") t = 'C';
      out.push({ t, line: i + 1 });
    }
  });
  return out;
}

/** gram -> the source lines it covers (first time it appears). */
function grams(code) {
  const toks = tokenize(code);
  const map = new Map();
  for (let i = 0; i + K <= toks.length; i++) {
    const g = toks.slice(i, i + K).map((x) => x.t).join(' ');
    if (!map.has(g)) map.set(g, [toks[i].line, toks[i + K - 1].line]);
  }
  return map;
}

/**
 * Compare every pair of answers to one question.
 * answers: [{ key, code }]; starter: the question's starter code. Returns pairs sorted from most to least alike:
 * [{ a, b, score, shared }], score = shared grams / grams of the smaller answer (0..1). Only pairs with score >= minScore.
 */
function comparePairs(answers, starter = '', { minScore = 0.4 } = {}) {
  const skip = new Set(grams(starter).keys());
  const sets = answers.map(({ key, code }) => ({ key, set: new Set([...grams(code).keys()].filter((g) => !skip.has(g))) }));
  if (sets.length >= COMMON_MIN_ANSWERS) {
    const count = new Map();
    for (const { set } of sets) for (const g of set) count.set(g, (count.get(g) || 0) + 1);
    const limit = sets.length * COMMON_SHARE;
    for (const s of sets) for (const g of [...s.set]) if (count.get(g) > limit) s.set.delete(g);
  }
  const usable = sets.filter((s) => s.set.size >= MIN_GRAMS);
  const pairs = [];
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const [small, big] = usable[i].set.size <= usable[j].set.size ? [usable[i].set, usable[j].set] : [usable[j].set, usable[i].set];
      let shared = 0;
      for (const g of small) if (big.has(g)) shared += 1;
      const score = shared / small.size;
      if (score >= minScore) pairs.push({ a: usable[i].key, b: usable[j].key, score: Math.round(score * 100) / 100, shared });
    }
  }
  return pairs.sort((x, y) => y.score - x.score || y.shared - x.shared);
}

/** The lines of each answer that take part in a shared gram (starter code left out), for a side-by-side view. */
function sharedLines(codeA, codeB, starter = '') {
  const skip = new Set(grams(starter).keys());
  const ga = grams(codeA);
  const gb = grams(codeB);
  const la = new Set();
  const lb = new Set();
  for (const [g, [from, to]] of ga) {
    if (skip.has(g) || !gb.has(g)) continue;
    for (let l = from; l <= to; l++) la.add(l);
    const [bf, bt] = gb.get(g);
    for (let l = bf; l <= bt; l++) lb.add(l);
  }
  return { a: [...la].sort((x, y) => x - y), b: [...lb].sort((x, y) => x - y) };
}

module.exports = { tokenize, grams, comparePairs, sharedLines, K, MIN_GRAMS };
