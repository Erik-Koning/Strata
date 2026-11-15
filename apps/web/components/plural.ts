// A count with its noun, the way the governance pages say it: "1 memory", "1,234 events", "0 prompts".
// A plain module with no server-only imports, so client components (the memories list) can use it too.
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
