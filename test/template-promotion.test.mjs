import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { referencedTemplateKeys, registerTemplatePromotionTools, statusPair } from "../dist/template-promotion.js";

function versionRow(status, version_number, id = `${status}-${version_number}`) {
  return { id, status, version_number };
}

test("promotion selects the exact next draft while preserving historical draft rows", () => {
  const published = versionRow("PUBLISHED", 202);
  const current = versionRow("DRAFT", 203);
  const rows = [versionRow("DRAFT", 195), current, versionRow("DRAFT", 194),
    published, ...[193, 192, 191].map((number) => versionRow("DRAFT", number))];
  const before = structuredClone(rows);
  assert.deepEqual(statusPair(rows, "production"), { PUBLISHED: published, DRAFT: current });
  assert.deepEqual(rows, before);
});

test("promotion accepts the DEV current pair and a stale draft at the published number", () => {
  const published = versionRow("PUBLISHED", 274);
  const current = versionRow("DRAFT", 275);
  assert.deepEqual(statusPair([versionRow("DRAFT", 274), published, current], "DEV"),
    { PUBLISHED: published, DRAFT: current });
});

const invalidPairs = {
  "multiple published versions": [versionRow("PUBLISHED", 201), versionRow("PUBLISHED", 202), versionRow("DRAFT", 203)],
  "missing published version": [versionRow("DRAFT", 203)],
  "missing draft": [versionRow("PUBLISHED", 202)],
  "historical drafts only": [versionRow("PUBLISHED", 202), versionRow("DRAFT", 195)],
  "missing exact next draft": [versionRow("PUBLISHED", 202), versionRow("DRAFT", 204)],
  "a newer competing draft": [versionRow("PUBLISHED", 202), versionRow("DRAFT", 203), versionRow("DRAFT", 204)],
  "duplicate current drafts": [versionRow("PUBLISHED", 202), versionRow("DRAFT", 203, "first"), versionRow("DRAFT", 203, "second")],
  "string version number": [versionRow("PUBLISHED", "202"), versionRow("DRAFT", 203)],
  "fractional historical version": [versionRow("PUBLISHED", 202), versionRow("DRAFT", 203), versionRow("DRAFT", 191.5)],
  "unsafe next version": [versionRow("PUBLISHED", Number.MAX_SAFE_INTEGER), versionRow("DRAFT", Number.MAX_SAFE_INTEGER + 1)],
};
for (const [description, rows] of Object.entries(invalidPairs)) {
  test(`promotion rejects ${description}`, () => {
    assert.throws(() => statusPair(rows, "production"),
      { message: "production must have exactly one current PUBLISHED version and its next DRAFT" });
  });
}

function version(fields) {
  return { pdfme_layout: { schemas: [fields] } };
}

test("promotion discovers dependencies from published and draft without prompt-library scope", () => {
  const template = {
    key: { jurisdiction_code: "AZ", product_family: "LEASE",
      template_type: "CONTRACT", slug: "residential-lease" },
    versions: {
      PUBLISHED: version([{ name: "pet", triggers_addendum: "pet-addendum" }]),
      DRAFT: version([{ name: "utility", addendum_mapping: "utility-addendum.amount" }]),
    },
  };
  assert.deepEqual(referencedTemplateKeys(template).map((item) => item.slug),
    ["pet-addendum", "utility-addendum"]);
  assert.ok(referencedTemplateKeys(template).every((item) => item.template_type === "ADDENDA"));
});

test("listing child references resolve to listing attachments", () => {
  const template = {
    key: { jurisdiction_code: "AZ", product_family: "LISTING",
      template_type: "LISTING_CONTRACT", slug: "listing-contract" },
    versions: {
      PUBLISHED: version([{ triggers_listing_document: "disclosure" }]),
      DRAFT: version([{ reflects_listing_document: "disclosure" }]),
    },
  };
  assert.deepEqual(referencedTemplateKeys(template), [{
    jurisdiction_code: "AZ", product_family: "LISTING",
    template_type: "LISTING_ATTACHMENT", slug: "disclosure",
  }]);
});

const purchase = { jurisdiction_code: "AZ", product_family: "PURCHASE" };
const rootKey = { ...purchase, template_type: "CONTRACT", slug: null };
const petKey = { ...purchase, template_type: "ADDENDA", slug: "pet-addendum" };
const previewArgs = { ...rootKey, source_environment: "DEV", target_environment: "STAGING" };

function fakeTemplate(id, key, fields) {
  const makeVersion = (status, version_number) => ({
    id: `${id}-${status}`, status, version_number,
    pdfme_layout: { schemas: [fields], basePdf: "pdf" }, template_prompt: "Prompt",
    extraction_prompt: null, voice_agent_prompt: null, mappings: [],
  });
  return { id, title: id, key, versions: { PUBLISHED: makeVersion("PUBLISHED", 1), DRAFT: makeVersion("DRAFT", 2) } };
}

function originalHash(value) {
  const canonical = (x) => Array.isArray(x) ? x.map(canonical)
    : x && typeof x === "object" && !(x instanceof Date)
      ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, canonical(x[key])])) : x;
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function mockPreview(t, source, target, targetError) {
  const originalEnv = process.env;
  process.env = { EVIDENCE_DEV_DATABASE_URL: "postgresql://127.0.0.1/dev",
    EVIDENCE_STAGING_DATABASE_URL: "postgresql://127.0.0.1/staging" };
  t.after(() => { process.env = originalEnv; });
  const reads = [];
  let calls = 0;
  t.mock.method(pg.Pool.prototype, "connect", async () => {
    const environment = calls++ ? "STAGING" : "DEV";
    if (environment === "STAGING" && targetError) throw targetError;
    const templates = environment === "DEV" ? source : target;
    return {
      release() {},
      async query(sql, params) {
        if (sql.includes("FROM contract_template WHERE")) {
          const template = templates.find((item) => item.key.template_type === params[2] && item.key.slug === params[3]);
          return { rows: template ? [{ id: template.id, title: template.title, ...template.key }] : [] };
        }
        if (sql.includes("FROM contract_template_version")) {
          const template = templates.find((item) => item.id === params[0]);
          const referencesOnly = sql.includes("jsonb_build_object");
          reads.push([environment, template.id, referencesOnly ? "references" : "full"]);
          return { rows: Object.values(template.versions).map(({ mappings, ...row }) =>
            referencesOnly ? { ...row, pdfme_layout: { schemas: row.pdfme_layout.schemas } } : row) };
        }
        if (sql.includes("FROM jurisdiction")) return { rows: [{ id: "az" }] };
        return { rows: [] };
      },
    };
  });
  t.mock.method(pg.Pool.prototype, "end", async () => {});
  const tools = new Map();
  registerTemplatePromotionTools({ tool(name, _desc, _schema, handler) { tools.set(name, handler); } });
  return { preview: () => tools.get("qa_template_promotion_preview")(previewArgs), reads };
}

test("preview projects references before reading PDFs and keeps the original hashes and postorder", async (t) => {
  const root = fakeTemplate("source-root", rootKey, [{ name: "pet", triggers_addendum: "pet-addendum" }]);
  const child = fakeTemplate("source-pet", petKey, [{ name: "pet_name" }]);
  const targetRoot = fakeTemplate("target-root", rootKey, [{ name: "obsolete" }]);
  const { preview, reads } = mockPreview(t, [root, child], [targetRoot]);
  const response = await preview();
  assert.equal(response.isError, undefined);
  const body = JSON.parse(response.content[0].text);
  assert.equal(body.source_hash, originalHash([child, root]));
  assert.equal(body.target_hash, originalHash([null, targetRoot]));
  assert.equal(body.already_equal, false);
  assert.deepEqual(body.changes.map((change) => change.action), ["create", "replace_current"]);
  assert.deepEqual(body.changes[1].published_fields.added, ["pet"]);
  assert.deepEqual(reads, [
    ["DEV", "source-root", "references"],
    ["DEV", "source-pet", "references"],
    ["DEV", "source-pet", "full"],
    ["DEV", "source-root", "full"],
    ["STAGING", "target-root", "full"],
  ]);
});

test("preview logs a redacted underlying failure and preserves the generic error response", async (t) => {
  const root = fakeTemplate("source-root", rootKey, []);
  const error = Object.assign(new Error(
    "self signed certificate in certificate chain (postgresql://qa-user:hidden-pw@db.example/db) bearer hidden-token",
  ), { code: "SELF_SIGNED_CERT_IN_CHAIN" });
  const logged = t.mock.method(console, "error", () => {});
  const { preview } = mockPreview(t, [root], [], error);
  const response = await preview();
  assert.equal(response.isError, true);
  assert.equal(response.content[0].text, "Template promotion failed; inspect server logs");
  const entry = logged.mock.calls.map((call) => JSON.parse(call.arguments[0]))
    .find((record) => record.event === "template_promotion_error");
  assert.equal(entry.error_class, "Error");
  assert.equal(entry.code, "SELF_SIGNED_CERT_IN_CHAIN");
  assert.equal(entry.tool, "qa_template_promotion_preview");
  assert.equal(entry.stage, "target_read");
  assert.match(entry.message, /self signed certificate/);
  assert.doesNotMatch(JSON.stringify(entry), /qa-user|hidden-pw|db\.example|hidden-token/);
});
