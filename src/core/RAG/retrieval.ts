import { type EvidenceDocument, type RetrievedEvidence } from "./evidence.ts";

/**
 * 只做「全形空白→半形」與「小寫」。
 * CJK 不受影響、拉丁字元長度不變，因此正規化後的字元位移可直接套回原文。
 */
function normalize(text: string): string {
  return text.replace(/\u3000/g, " ").toLowerCase();
}

/**
 * 合格文件：本專案 + 未刪除 + 該 sourceId 的最大版本。
 * 注意：若最新版被刪除，整份文件視為撤回，不回退到舊版。
 */
export function selectEligible(
  documents: EvidenceDocument[],
  projectId: string,
): EvidenceDocument[] {
  const latestVersion = new Map<string, number>();
  for (const doc of documents) {
    if (doc.projectId !== projectId) continue;
    const known = latestVersion.get(doc.sourceId) ?? 0;
    if (doc.version > known) latestVersion.set(doc.sourceId, doc.version);
  }

  return documents.filter(
    (doc) =>
      doc.projectId === projectId &&
      !doc.deleted &&
      doc.version === latestVersion.get(doc.sourceId),
  );
}

/** 分詞：拉丁數字按非字母切；CJK 取相鄰二字 bigram（單字段落取單字） */
export function tokenize(text: string): string[] {
  const normalized = normalize(text);
  const tokens: string[] = [];

  for (const match of normalized.matchAll(/[a-z0-9]+/g)) tokens.push(match[0]);

  for (const segment of normalized.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (segment.length === 1) tokens.push(segment);
    for (let i = 0; i + 1 < segment.length; i += 1) {
      tokens.push(segment.slice(i, i + 2));
    }
  }

  return tokens;
}

/** 以「idf 最高且在文中出現」的 query term 為錨點，左右各取 30 字 */
function excerptFor(
  text: string,
  terms: string[],
  idf: Map<string, number>,
): { excerpt: string; span: [number, number] } {
  const normalized = normalize(text);
  const lengthPreserved = normalized.length === text.length;

  let anchor = -1;
  let anchorLength = 0;
  let bestWeight = -1;

  for (const term of terms) {
    const index = normalized.indexOf(term);
    if (index < 0) continue;
    const weight = idf.get(term) ?? 0;
    if (weight > bestWeight) {
      bestWeight = weight;
      anchor = index;
      anchorLength = term.length;
    }
  }

  if (anchor < 0) {
    const end = Math.min(40, text.length);
    return { excerpt: text.slice(0, end), span: [0, end] };
  }

  const start = Math.max(0, anchor - 30);
  const end = Math.min(text.length, anchor + anchorLength + 30);
  return {
    excerpt: lengthPreserved ? text.slice(start, end) : normalized.slice(start, end),
    span: [start, end],
  };
}

/**
 * TF-IDF 檢索。
 * 分數 = Σ (tf/文長) × idf，其中 idf = log(1 + N/df)。
 * 排序：分數降序，同分按 sourceId 升序 → 同一輸入永遠得到同一結果。
 */
export function retrieve(
  query: string,
  documents: EvidenceDocument[],
  projectId: string,
  k = 3,
): RetrievedEvidence[] {
  const eligible = selectEligible(documents, projectId);
  if (eligible.length === 0) return [];

  const queryTerms = [...new Set(tokenize(query))];
  if (queryTerms.length === 0) return [];

  const docTokens = eligible.map((doc) => tokenize(`${doc.title} ${doc.text}`));

  const idf = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const tokens of docTokens) if (tokens.includes(term)) df += 1;
    idf.set(term, Math.log(1 + eligible.length / Math.max(1, df)));
  }

  const scored = eligible.map((doc, index) => {
    const tf = new Map<string, number>();
    for (const token of docTokens[index]) tf.set(token, (tf.get(token) ?? 0) + 1);
    const length = docTokens[index].length || 1;

    let score = 0;
    for (const term of queryTerms) {
      const count = tf.get(term) ?? 0;
      if (count === 0) continue;
      score += (count / length) * (idf.get(term) ?? 0);
    }
    return { doc, score };
  });

  return scored
    .filter((entry) => entry.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score || a.doc.sourceId.localeCompare(b.doc.sourceId),
    )
    .slice(0, k)
    .map(({ doc, score }) => {
      const { excerpt, span } = excerptFor(doc.text, queryTerms, idf);
      return {
        sourceId: doc.sourceId,
        docVersion: doc.version,
        excerpt,
        span,
        score: Number(score.toFixed(6)),
      };
    });
}