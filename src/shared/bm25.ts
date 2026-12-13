const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was',
  'were', 'have', 'has', 'had', 'into', 'onto', 'not', 'but', 'you',
  'your', 'its', 'our', 'can', 'will', 'all', 'any', 'use', 'using',
]);

const ASCII_RUN = /[A-Za-z0-9]+/g;
const CJK_RUN = /[\u3400-\u9FFF\uF900-\uFAFF]+/g;

/**
 * Tokenizes text into normalized terms supporting:
 * - English words, camelCase / PascalCase splitting, and alphanumeric/digit tokens
 * - Chinese / CJK overlapping bigrams (falling back to unigram for single CJK chars)
 */
export function tokenize(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];

  for (const match of text.matchAll(ASCII_RUN)) {
    const raw = match[0];
    const parts = raw
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([A-Za-z])([0-9])/g, '$1 $2')
      .replace(/([0-9])([A-Za-z])/g, '$1 $2')
      .split(' ')
      .map((p) => p.toLowerCase())
      .filter((p) => p.length > 0);

    const whole = raw.toLowerCase();
    if (parts.length > 1 && whole.length >= 2 && !STOP_WORDS.has(whole)) {
      tokens.push(whole);
    }
    for (const part of parts) {
      const isDigit = /^[0-9]+$/.test(part);
      if ((isDigit || part.length >= 2) && !STOP_WORDS.has(part)) {
        tokens.push(part);
      }
    }
  }

  for (const match of text.matchAll(CJK_RUN)) {
    const run = match[0];
    if (run.length === 1) {
      tokens.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

export interface BM25Document<T> {
  id: string;
  payload: T;
  tokens: string[];
  boostFields?: Array<{
    name: string;
    tokens: string[];
    weight: number;
  }>;
}

export interface BM25Hit<T> {
  id: string;
  payload: T;
  score: number;
  matchedTerms: string[];
  matchedFields: Record<string, string[]>;
}

export class BM25Index<T> {
  private readonly k1: number;
  private readonly b: number;
  private readonly docs: Array<{
    id: string;
    payload: T;
    length: number;
    tf: Map<string, number>;
    boostFields: Array<{ name: string; set: Set<string>; weight: number }>;
  }> = [];
  private readonly df = new Map<string, number>();
  private avgDocLen = 0;

  constructor(documents: BM25Document<T>[], k1 = 1.5, b = 0.75) {
    this.k1 = k1;
    this.b = b;

    let totalLen = 0;
    for (const doc of documents) {
      const tf = new Map<string, number>();
      const seen = new Set<string>();

      for (const term of doc.tokens) {
        tf.set(term, (tf.get(term) ?? 0) + 1);
        seen.add(term);
      }

      const boostFields = (doc.boostFields ?? []).map((f) => {
        const set = new Set(f.tokens);
        for (const term of set) seen.add(term);
        return { name: f.name, set, weight: f.weight };
      });

      for (const term of seen) {
        this.df.set(term, (this.df.get(term) ?? 0) + 1);
      }

      const length = Math.max(1, doc.tokens.length);
      totalLen += length;
      this.docs.push({ id: doc.id, payload: doc.payload, length, tf, boostFields });
    }

    this.avgDocLen = this.docs.length > 0 ? totalLen / this.docs.length : 1;
  }

  search(query: string, limit = 5): BM25Hit<T>[] {
    const queryTerms = Array.from(new Set(tokenize(query)));
    if (queryTerms.length === 0 || this.docs.length === 0) return [];

    const N = this.docs.length;
    const hits: BM25Hit<T>[] = [];

    for (const doc of this.docs) {
      let score = 0;
      const matchedTerms: string[] = [];
      const matchedFields: Record<string, string[]> = {};

      for (const term of queryTerms) {
        const df = this.df.get(term) ?? 0;
        if (df === 0) continue;
        // Non-negative Lucene-style BM25 IDF
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const freq = doc.tf.get(term) ?? 0;

        let termMatched = false;
        if (freq > 0) {
          const denom = freq + this.k1 * (1 - this.b + this.b * (doc.length / this.avgDocLen));
          score += idf * ((freq * (this.k1 + 1)) / denom);
          termMatched = true;
        }

        for (const field of doc.boostFields) {
          if (field.set.has(term)) {
            score += idf * field.weight;
            termMatched = true;
            if (!matchedFields[field.name]) matchedFields[field.name] = [];
            matchedFields[field.name].push(term);
          }
        }

        if (termMatched) matchedTerms.push(term);
      }

      if (score > 0) {
        hits.push({
          id: doc.id,
          payload: doc.payload,
          score: Number(score.toFixed(4)),
          matchedTerms,
          matchedFields,
        });
      }
    }

    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return hits.slice(0, limit);
  }
}
