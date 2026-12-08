import { createHash } from "node:crypto";

const CHUNK_SIZE = 16 * 1024;

class HashWriter {
  private readonly hash = createHash("sha256");
  private readonly pending: string[] = [];
  private pendingSize = 0;

  write(fragment: string): void {
    if (this.pendingSize + fragment.length > CHUNK_SIZE) this.flush();
    if (fragment.length >= CHUNK_SIZE) {
      this.hash.update(fragment);
    } else {
      this.pending.push(fragment);
      this.pendingSize += fragment.length;
    }
  }

  writeString(value: string): void {
    if (value.length <= CHUNK_SIZE) {
      this.write(JSON.stringify(value));
      return;
    }
    this.write('"');
    for (let start = 0; start < value.length;) {
      let end = Math.min(start + CHUNK_SIZE, value.length);
      // Keep a valid surrogate pair in one slice so JSON.stringify does not escape it.
      if (end < value.length && isHighSurrogate(value.charCodeAt(end - 1)) && isLowSurrogate(value.charCodeAt(end))) {
        end++;
      }
      this.write(JSON.stringify(value.slice(start, end)).slice(1, -1));
      start = end;
    }
    this.write('"');
  }

  digest(): string {
    this.flush();
    return this.hash.digest("hex");
  }

  private flush(): void {
    if (this.pendingSize === 0) return;
    this.hash.update(this.pending.join(""));
    this.pending.length = 0;
    this.pendingSize = 0;
  }
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function omittedFromObject(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function isArrayIndex(key: string): boolean {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key;
}

function writeRecord(writer: HashWriter, value: Record<string, unknown>): void {
  const keys = Object.keys(value);
  // The old sort-then-Object.fromEntries path still lets JSON.stringify emit
  // integer-index property names first, in their ordinary enumeration order.
  let indexKeyCount = 0;
  while (indexKeyCount < keys.length && isArrayIndex(keys[indexKeyCount])) indexKeyCount++;
  const sortedKeys = keys.slice(indexKeyCount).sort();

  writer.write("{");
  let needsComma = false;
  for (let position = 0; position < keys.length; position++) {
    const key = position < indexKeyCount ? keys[position] : sortedKeys[position - indexKeyCount];
    const entry = value[key];
    if (omittedFromObject(entry)) continue;
    if (needsComma) writer.write(",");
    writer.writeString(key);
    writer.write(":");
    writeValue(writer, entry);
    needsComma = true;
  }
  writer.write("}");
}

function writeArrayItem(writer: HashWriter, item: unknown): void {
  writeValue(writer, omittedFromObject(item) ? null : item);
}

function writeValue(writer: HashWriter, value: unknown): void {
  if (typeof value === "string") {
    writer.writeString(value);
  } else if (Array.isArray(value)) {
    writer.write("[");
    for (let position = 0; position < value.length; position++) {
      if (position > 0) writer.write(",");
      writeArrayItem(writer, value[position]);
    }
    writer.write("]");
  } else if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    writeRecord(writer, value as Record<string, unknown>);
  } else {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError("Top-level value cannot be serialized as canonical JSON");
    writer.write(serialized);
  }
}

/** Hash PostgreSQL/JSON values using the promotion plan's canonical JSON encoding. */
export function hashCanonicalJson(value: unknown): string {
  const writer = new HashWriter();
  writeValue(writer, value);
  return writer.digest();
}

/** Hash array elements as they arrive, without retaining the array or its elements. */
export function canonicalArrayHash(): { append(value: unknown): void; digest(): string } {
  const writer = new HashWriter();
  writer.write("[");
  let elementCount = 0;
  let finalized = false;

  return {
    append(value) {
      if (finalized) throw new Error("Canonical JSON array hash is finalized");
      if (elementCount > 0) writer.write(",");
      writeArrayItem(writer, value);
      elementCount++;
    },
    digest() {
      if (finalized) throw new Error("Canonical JSON array hash is finalized");
      finalized = true;
      writer.write("]");
      return writer.digest();
    },
  };
}
