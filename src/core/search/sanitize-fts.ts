/**
 * Sanitize free text for safe FTS5 MATCH.
 *
 * FTS5 reserves `"` `*` `:` `(` `)` `-` `+` and others as syntax. A bareword
 * query like `trust-metadata` is parsed as `trust NOT metadata` and a column
 * filter, which throws. Daemion's sanitizer fixed the throw by replacing those
 * chars with spaces — but that ALSO splits `foo.bar.ts` into `foo bar ts`,
 * which never matches the single code-aware token `foo.bar.ts` indexed under
 * our `tokenchars '_-.'` tokenizer.
 *
 * Improvement: split on whitespace, strip embedded double-quotes from each
 * term, and wrap each surviving term in double quotes. Inside a quoted string
 * FTS5 treats `-` `.` `_` literally, so `"foo.bar.ts"` matches the whole token
 * while a plain word like `alamo` still matches normally.
 *
 * Vietnamese `đ`/`Đ` is not canonically decomposable, so SQLite's
 * `unicode61 remove_diacritics 2` leaves `đ` distinct from `d`. In Vietnamese
 * orthography `đ` only appears word-initially, so an unaccented ASCII word
 * starting with `d`/`D` (length >= 2) expands to `("dang" OR "đang")`. When
 * any term expands to a parenthesized OR group, terms are joined with explicit
 * `AND` because FTS5 rejects implicit AND adjacent to parentheses.
 */
const UNACCENTED_LEADING_D = /^[dD][a-zA-Z]+$/;

function formatTerm(term: string): { expr: string; expanded: boolean } {
  if (UNACCENTED_LEADING_D.test(term)) {
    const stroked = (term[0] === "D" ? "Đ" : "đ") + term.slice(1);
    return { expr: `("${term}" OR "${stroked}")`, expanded: true };
  }
  return { expr: `"${term}"`, expanded: false };
}

export function sanitizeFtsQuery(query: string): string {
  const terms = query
    .split(/\s+/)
    .map((term) => term.replace(/"/g, "").trim())
    .filter((term) => term.length > 0);
  if (terms.length === 0) return "";
  const formatted = terms.map(formatTerm);
  const joiner = formatted.some((t) => t.expanded) ? " AND " : " ";
  return formatted.map((t) => t.expr).join(joiner);
}
