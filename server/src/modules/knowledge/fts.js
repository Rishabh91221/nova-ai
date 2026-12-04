/**
 * Full-text query helpers (SQLite FTS5).
 *
 * User input never reaches the FTS parser as raw syntax: every token is reduced
 * to letters and digits and quoted, so quotes, AND/OR/NOT, and punctuation in a
 * search box cannot break the query or change its meaning.
 */

const MAX_TERMS = 12;

/**
 * Turn free text into an FTS5 MATCH expression, or null if nothing searchable.
 * Terms are ANDed: every term must appear.
 * @param {string} text
 * @returns {string|null}
 */
export function toMatchQuery(text) {
  const terms = (text ?? '')
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, MAX_TERMS);
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}

// Common words that carry no retrieval signal. Kept short on purpose.
export const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'did', 'do', 'does', 'for', 'from', 'has', 'have',
  'how', 'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'so', 'tell', 'that', 'the', 'their',
  'this', 'to', 'was', 'we', 'what', 'when', 'where', 'which', 'who', 'why', 'with', 'you', 'your',
]);

/**
 * Match expression for natural-language retrieval: any meaningful term may match,
 * and bm25 ranking decides which chunks come first.
 * @param {string} text
 * @returns {string|null}
 */
export function toRetrievalQuery(text) {
  const terms = (text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .slice(0, MAX_TERMS);
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

/**
 * Run an FTS query, returning [] (never throwing) for queries that have no terms.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} sql  must contain one `?` for the MATCH expression, then a LIMIT `?`
 * @param {string} text
 * @param {...unknown} rest  extra bind values placed after the MATCH expression, before LIMIT
 */
export function ftsRun(db, sql, text, limit, ...rest) {
  const match = toMatchQuery(text);
  if (!match) return [];
  return db.prepare(sql).all(match, ...rest, limit);
}
