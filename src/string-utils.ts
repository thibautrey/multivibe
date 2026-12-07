/** Trim in one pass; an unanchored trailing-run regex can rescan the suffix. */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

function isHeaderWhitespace(character: string | undefined): boolean {
  return character === " " || character === "\t";
}

/**
 * Extract the token from an `authorization` header, in one pass.
 *
 * `^Bearer\s+(.+)$` lets `\s+` and the captured tail both consume whitespace,
 * so a crafted value can make the engine backtrack quadratically. Slicing the
 * fixed scheme prefix keeps the scan linear whatever the caller sends.
 */
export function bearerTokenFromAuthorization(
  authorization: string | null | undefined,
): string | undefined {
  if (!authorization || authorization.length <= 6) return undefined;
  if (authorization.slice(0, 6).toLowerCase() !== "bearer") return undefined;
  if (!isHeaderWhitespace(authorization[6])) return undefined;
  let start = 6;
  while (start < authorization.length && isHeaderWhitespace(authorization[start])) {
    start++;
  }
  const token = authorization.slice(start).trim();
  return token.length > 0 ? token : undefined;
}
