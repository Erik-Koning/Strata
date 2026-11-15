// What a sign-in or sign-up form says when a field is left empty: it names only the fields that are missing, and
// `field` is the first of them, where focus goes, so the person isn't told to fill in what they already have.
export type AuthField = "name" | "email" | "password";

const words: Record<AuthField, string> = { name: "your name", email: "your email", password: "your password" };

export function missing(
  fields: Partial<Record<AuthField, string>>,
  order: AuthField[],
): { error: string; field: AuthField } | null {
  const empty = order.filter((f) => !fields[f]);
  const [first] = empty;
  if (!first) return null;
  const named = empty.map((f) => words[f]);
  const list = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0];
  return { error: `Enter ${list}.`, field: first };
}
