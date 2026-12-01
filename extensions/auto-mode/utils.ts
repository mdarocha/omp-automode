export function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.trim().length > 0,
  );
}

export function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TRUNCATION_MARKER = "… […] …";

export function truncateMiddle(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const head = Math.floor(maxLength * 0.65);
  const tail = maxLength - head - 18;
  return `${text.slice(0, head)}${TRUNCATION_MARKER}${text.slice(text.length - tail)}`;
}

/** Whether `safeJson` left something out of the text: a long string or an array past 30 entries. */
export function wasTruncated(json: string): boolean {
  return json.includes(TRUNCATION_MARKER) || json.includes('"$truncatedArray"');
}

export function safeJson(value: unknown, maxLength = 4000): string {
  const seen = new WeakSet<object>();
  let text = "{}";
  try {
    text = JSON.stringify(
      value,
      (_key, current) => {
        if (typeof current === "string") {
          return truncateMiddle(
            current,
            Math.max(200, Math.floor(maxLength / 4)),
          );
        }
        if (Array.isArray(current)) {
          if (current.length <= 30) return current;
          return {
            $truncatedArray: true,
            items: current.slice(0, 30),
            omittedEntries: current.length - 30,
            totalEntries: current.length,
          };
        }
        if (current && typeof current === "object") {
          if (seen.has(current)) return "[Circular]";
          seen.add(current);
        }
        return current;
      },
      2,
    ) ?? "{}";
  } catch {
    text = String(value);
  }
  return truncateMiddle(text, maxLength);
}
