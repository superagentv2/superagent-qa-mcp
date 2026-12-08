import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";

const moduleUrl = new URL("../dist/canonical-json.js", import.meta.url);
const { hashCanonicalJson, canonicalArrayHash } = await import(moduleUrl);

function oldCanonical(value) {
  if (Array.isArray(value)) return value.map(oldCanonical);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, oldCanonical(value[key])]));
  }
  return value;
}

function oldHash(value) {
  return createHash("sha256").update(JSON.stringify(oldCanonical(value))).digest("hex");
}

const numericProperties = Object.fromEntries([
  ["10", "ten"], ["2", "two"], ["1", "one"], ["4294967294", "last index"],
  ["4294967295", "ordinary key"], ["01", "ordinary key"], ["-0", "ordinary key"],
  ["1e0", "ordinary key"], ["a", "lower"], ["A", "upper"], ["é", "accented"],
  ["__proto__", "ordinary own property"],
]);
const omitted = { z: undefined, a: () => false, b: Symbol(), keep: null, [Symbol()]: "omitted" };
const arrayWithHoles = [undefined, , () => true, Symbol(), null, { b: 1, a: 2 }];
const tricky = 'A\u0000\b\f\n\r\t\u001f\\\"é漢😀\u2028\u2029\ud800\udfff\udfff';
const input = {
  zz: new Date("2026-12-08T05:11:12.345Z"),
  aa: new Date(Number.NaN),
  omitted,
  nested: [numericProperties, arrayWithHoles, { [tricky]: tricky }],
  numbers: [-0, -1.23, 1.2e30, 1.2e-30, Number.NaN, Infinity, -Infinity],
  bool: [false, true],
};

test("canonical hashing matches the previous digest and ordinary numeric property ordering", () => {
  assert.equal(typeof hashCanonicalJson, "function");
  const originalOrder = Object.keys(numericProperties);
  for (const value of [input, numericProperties, arrayWithHoles, omitted, tricky, null, false, 0, -0, ""]) {
    assert.equal(hashCanonicalJson(value), oldHash(value));
  }
  assert.equal(hashCanonicalJson({ b: { z: 10, a: 1 }, a: 0 }),
    hashCanonicalJson({ a: 0, b: { a: 1, z: 10 } }));
  assert.deepEqual(Object.keys(numericProperties), originalOrder);
  assert.throws(() => hashCanonicalJson(undefined), TypeError);
  assert.throws(() => hashCanonicalJson(123n), TypeError);
});

test("streamed array framing preserves order, missing entries and the empty digest", () => {
  assert.equal(typeof canonicalArrayHash, "function");
  const values = [input, null, undefined, Symbol(), () => true, numericProperties, arrayWithHoles];
  const stream = canonicalArrayHash();
  for (const item of values) stream.append(item);
  assert.equal(stream.digest(), oldHash(values));
  assert.equal(canonicalArrayHash().digest(), oldHash([]));
  assert.notEqual(hashCanonicalJson(values), hashCanonicalJson([...values].reverse()));
});

test("large ASCII, multilingual and escaped strings hash identically across chunk boundaries", () => {
  assert.equal(typeof hashCanonicalJson, "function");
  const fixtures = {
    basePdf: "data:application/pdf;base64," + "AbCd0123+/=".repeat(97_000),
    prompts: [tricky.repeat(48_000), "😀終".repeat(70_000)],
    boundaries: [4095, 8191, 16383, 32767, 65535].map(prefix =>
      "é".repeat(prefix) + "\ud800\udc01á\ud800é\udc01" + tricky),
  };
  assert.equal(hashCanonicalJson(fixtures), oldHash(fixtures));
  const stream = canonicalArrayHash();
  stream.append(fixtures);
  stream.append({ nested: [fixtures.basePdf] });
  assert.equal(stream.digest(), oldHash([fixtures, { nested: [fixtures.basePdf] }]));
});

test("preview of eleven templates per environment stays below 200 MiB RSS", () => {
  const promotionUrl = new URL("../dist/template-promotion.js", import.meta.url);
  const processScript = `
    const { default: pg } = await import("pg");
    const { registerTemplatePromotionTools } = await import(process.argv[1]);
    process.env.EVIDENCE_DEV_DATABASE_URL = "postgresql://127.0.0.1/dev";
    process.env.EVIDENCE_STAGING_DATABASE_URL = "postgresql://127.0.0.1/staging";
    delete process.env.QA_DATABASE_TLS_VERIFY_FULL;

    const templateCount = 11;
    const pdfBytes = 3 * 1024 * 1024 / 2 * 3 / 4;
    let connections = 0;
    pg.Pool.prototype.connect = async function () {
      const side = connections++ ? "target" : "source";
      return {
        release() {},
        async query(sql, params) {
          if (sql.includes("FROM contract_template WHERE")) {
            const [jurisdiction_code, product_family, template_type, slug] = params;
            return { rows: [{ id: slug ?? "root", title: slug ?? "Root",
              jurisdiction_code, product_family, template_type, slug }] };
          }
          if (sql.includes("FROM contract_template_version")) {
            const id = params[0];
            const referencesOnly = sql.includes("jsonb_build_object");
            const fields = id === "root"
              ? Array.from({ length: templateCount - 1 }, (_, index) =>
                  ({ name: "field-" + index, triggers_addendum: "addon-" + index }))
              : [{ name: "unicode", content: "🏠 café" }];
            return { rows: ["PUBLISHED", "DRAFT"].map((status, index) => {
              const pdfme_layout = { schemas: [fields] };
              if (!referencesOnly) {
                pdfme_layout.basePdf = "data:application/pdf;base64," +
                  Buffer.alloc(pdfBytes, (side === "source" ? 65 : 70) + index).toString("base64");
              }
              return { id: side + "-" + id + "-" + status, status, version_number: index + 1,
                pdfme_layout, template_prompt: "日本語", extraction_prompt: null, voice_agent_prompt: null };
            }) };
          }
          return { rows: [] };
        },
      };
    };
    pg.Pool.prototype.end = async function () {};
    const tools = new Map();
    registerTemplatePromotionTools({ tool(name, _description, _schema, handler) { tools.set(name, handler); } });
    const result = await tools.get("qa_template_promotion_preview")({
      source_environment: "DEV", target_environment: "STAGING", jurisdiction_code: "AZ",
      product_family: "PURCHASE", template_type: "CONTRACT", slug: null,
    });
    if (result.isError) throw new Error(result.content[0].text);
    const preview = JSON.parse(result.content[0].text);
    console.log(JSON.stringify({ sourceHash: preview.source_hash, targetHash: preview.target_hash,
      templates: preview.changes.length, currentRssKiB: process.memoryUsage().rss / 1024,
      maxRssKiB: process.resourceUsage().maxRSS }));
  `;
  const child = spawnSync(process.execPath,
    ["--max-old-space-size=200", "--input-type=module", "-e", processScript, promotionUrl.href],
    { encoding: "utf8", timeout: 60_000 });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const { sourceHash, targetHash, templates, currentRssKiB, maxRssKiB } = JSON.parse(child.stdout);
  assert.equal(templates, 11);
  assert.match(sourceHash, /^[0-9a-f]{64}$/);
  assert.match(targetHash, /^[0-9a-f]{64}$/);
  assert.notEqual(sourceHash, targetHash);
  assert.ok(maxRssKiB >= currentRssKiB - 2048, "maxRSS and current RSS should both be measured in KiB");
  assert.ok(maxRssKiB < 200 * 1024, `Expected peak below 200 MiB, observed ${maxRssKiB} KiB`);
  console.log(`promotion preview peak RSS: ${maxRssKiB} KiB (33 MiB of base64 PDFs per environment)`);
});
