export const FIND_QUERY_MAX_LENGTH = 4_096;
export const FIND_REPLACEMENT_MAX_LENGTH = 65_536;
export const FIND_MATCH_LIMIT = 10_000;

interface TextMatch {
  start: number;
  end: number;
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createLiteralMatcher(
  query: string,
  matchCase: boolean,
): ((
  text: string,
  maximumMatches?: number,
) => TextMatch[]) {
  const expression =
    query.length === 0
      ? undefined
      : new RegExp(escapeRegularExpression(query), matchCase ? "gu" : "giu");
  return (
    text: string,
    maximumMatches = Number.POSITIVE_INFINITY,
  ): TextMatch[] => {
    if (!expression || maximumMatches <= 0) {
      return [];
    }
    expression.lastIndex = 0;
    const matches: TextMatch[] = [];
    for (const match of text.matchAll(expression)) {
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
      });
      if (matches.length >= maximumMatches) {
        break;
      }
    }
    return matches;
  };
}

export function findLiteralMatches(
  text: string,
  query: string,
  matchCase: boolean,
  maximumMatches = Number.POSITIVE_INFINITY,
): TextMatch[] {
  return createLiteralMatcher(query, matchCase)(text, maximumMatches);
}
