/** Conservative local relation heuristic used when no retrieval provider is mounted. */

/** Words that do not identify a subject. */
const STOP_WORDS = new Set(['about', 'after', 'also', 'does', 'from', 'have', 'how', 'that', 'the', 'this', 'what', 'when', 'where', 'which', 'with', 'would', 'your'])

/**
 * Extract stable subject terms from one piece of text.
 * @param text - question or recent user message.
 * @returns unique lowercase terms after removing common words.
 */
export function subjectTerms(text: string): ReadonlySet<string> {
  const terms = new Set<string>()
  for (const word of text.toLocaleLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/gu) ?? []) {
    if (!STOP_WORDS.has(word)) terms.add(word)
  }
  return terms
}

/**
 * Compare a question with recent user messages.
 * @param question - side question to classify.
 * @param context - user messages available for comparison.
 * @returns whether the question and context share a subject term.
 */
export function hasSubjectOverlap(question: string, context: readonly string[]): boolean {
  const query = subjectTerms(question)
  if (query.size === 0) return false
  const known = new Set<string>()
  for (const text of context) for (const term of subjectTerms(text)) known.add(term)
  for (const term of query) if (known.has(term)) return true
  return false
}
