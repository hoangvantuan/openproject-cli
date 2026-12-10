/** A count with its noun: "1 relation", "3 relations". */
export function plural(n: number, one: string, many: string): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/** Items as prose: "a", "a and b", "a, b and c". */
export function joinAnd(items: ReadonlyArray<string>): string {
  return items.length <= 1
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1] ?? ""}`;
}
