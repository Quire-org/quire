/**
 * Names compared as a person means them: any case, and an accent the same whether it is one
 * character (typed) or a letter plus a mark (how macOS writes the names of folders).
 */
export const fold = (s: string): string => s.normalize("NFC").trim().toLowerCase();

export const sameName = (a: string, b: string): boolean => fold(a) === fold(b);
