// The body as text, or undefined once it has run past the limit; the rest is then left unread.
export const readBodyUpTo = async (
  response: Response,
  limit: number,
): Promise<string | undefined> => {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      void reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
};

// Node reports a failed fetch as "fetch failed" and keeps the reason (refused, not found) in cause.
// Whatever was thrown, text comes back: a caller that returns errors as values must not be made to
// throw by a value that cannot be written out.
export const describeFetchFailure = (e: unknown): string => {
  try {
    if (!(e instanceof Error)) return String(e);
    const cause: unknown = e.cause;
    return cause instanceof Error ? `${e.message}: ${cause.message}` : String(e.message);
  } catch {
    return 'the request failed';
  }
};
