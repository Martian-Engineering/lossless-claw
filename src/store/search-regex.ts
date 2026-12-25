const MAX_SEARCH_REGEX_PATTERN_LENGTH = 500;
const REGEX_QUANTIFIER_PATTERN = String.raw`(?:[+*?]|\{\d+(?:,\d*)?\})`;
const NESTED_QUANTIFIER_PATTERN = new RegExp(
  `${REGEX_QUANTIFIER_PATTERN}\\)${REGEX_QUANTIFIER_PATTERN}`,
);
const QUANTIFIED_ALTERNATION_GROUP_PATTERN =
  /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)(?:[+*?]|\{\d)/;

/** One escape, one character class, or one other character of a pattern. */
const REGEX_TOKEN_PATTERN = /\\[^]|\[(?:\\[^]|[^\]\\])*\]|[^]/g;
/** An unbounded single-character wildcard such as `.*`, `[\s\S]*` or `\w+`. */
const LEADING_WILDCARD_PATTERN = /^(\.|\\[wWsSdD]|\[(?:\\[^]|[^\]\\])*\])(?:[*+]|\{\d+,\})/;

/**
 * Keep an alternative that starts with a wildcard from being retried at every
 * position, which takes quadratic time when the rest of it is not in the text.
 *
 * If `W*rest` matches right after a character that `W` accepts, it also matches
 * one character earlier. The leftmost match therefore never starts there, and
 * `(?<!W)` skips those positions without changing the result.
 */
function anchorLeadingWildcards(pattern: string): string {
  let result = "";
  let index = 0;
  let depth = 0;
  let startsAlternative = true;
  for (const [token] of pattern.matchAll(REGEX_TOKEN_PATTERN)) {
    if (startsAlternative) {
      const wildcard = LEADING_WILDCARD_PATTERN.exec(pattern.slice(index));
      if (wildcard) {
        result += `(?<!${wildcard[1]})`;
      }
    }
    if (token === "(") {
      depth++;
    } else if (token === ")") {
      depth--;
    }
    startsAlternative = token === "|" && depth === 0;
    result += token;
    index += token.length;
  }
  return result;
}

/**
 * Compile a user-provided search regex only after applying the shared search
 * safety guard used by JS-backed message, summary, and large-file scans.
 *
 * With the sticky flag, or on the first `exec` of any other regex, the result
 * is that of the plain pattern. To continue a global search from `lastIndex`,
 * try a sticky regex there first: a match may start in the middle of a wildcard
 * run at that position only.
 */
export function compileSafeSearchRegex(pattern: string, flags?: string): RegExp | null {
  if (
    pattern.length > MAX_SEARCH_REGEX_PATTERN_LENGTH ||
    NESTED_QUANTIFIER_PATTERN.test(pattern) ||
    QUANTIFIED_ALTERNATION_GROUP_PATTERN.test(pattern)
  ) {
    return null;
  }
  try {
    const regex = new RegExp(pattern, flags);
    return regex.sticky ? regex : new RegExp(anchorLeadingWildcards(pattern), flags);
  } catch {
    return null;
  }
}
