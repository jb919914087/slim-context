export const SKILL_TOKEN_BUDGET = 800;
export const MCP_SCHEMA_TOKEN_BUDGET = 1500;

const CJK_REGEX = /[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/g;

/**
 * Deterministic, conservative token estimator (zero external dependencies).
 * Counts CJK code points at ~1.0 token each and Latin/code/JSON chars at ~1/3.5 token each.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount + otherCount / 3.5);
}

export function estimateJsonTokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value));
}
