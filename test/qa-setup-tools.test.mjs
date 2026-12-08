import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { registerQaSetupTools } from "../dist/qa-run/qa-setup-tools.js";

const config = { backendUrl: "https://spring.invalid/api/", backendToken: "qa-evidence-token" };
const contactId = "11111111-1111-4111-8111-111111111111";
const threadId = "22222222-2222-4222-8222-222222222222";

function setup(respond, timing = { pollIntervalMs: 1 }) {
  const requests = [];
  const registered = new Map();
  registerQaSetupTools({
    tool(name, description, schema, callback) {
      const input = z.object(schema);
      registered.set(name, { description, input, callback });
    },
  }, config, async (url, options) => {
    requests.push({ url, ...options });
    return respond(url, options);
  }, timing);
  return {
    registered,
    requests,
    async call(name, input = {}, signal) {
      const tool = registered.get(name);
      return tool.callback(tool.input.parse(input), { signal });
    },
  };
}

test("profile PATCH forwards only a typed, explicit QA patch on the existing token", async () => {
  const profile = { firstName: "QA", licenseNumber: null, defaultBbaDurationDays: 30, defaultRetainerApplies: false };
  const fixture = setup(async () => Response.json({ profile }));
  const result = await fixture.call("qa_profile_update", { profile });
  assert.deepEqual(JSON.parse(result.content[0].text), { profile });
  const [sent] = fixture.requests;
  assert.equal(sent.method, "PATCH");
  assert.equal(sent.url.pathname, "/api/v1/qa/account/profile");
  assert.equal(sent.headers["X-QA-Evidence-Token"], config.backendToken);
  assert.deepEqual(JSON.parse(sent.body), profile);
  const schema = fixture.registered.get("qa_profile_update").input;
  assert.equal(schema.safeParse({ profile: { email: "other.invalid" } }).success, false);
  assert.equal(schema.safeParse({ profile: { clerkId: "another-account" } }).success, false);
  assert.equal(schema.safeParse({ profile: { defaultBbaDurationDays: "30" } }).success, false);
});

test("paginated contacts read and single-contact mutations use dedicated account routes", async () => {
  const fixture = setup(async () => Response.json({ ok: true }));
  const contact = { id: "device-31", name: { givenName: "Case" }, emails: [{ address: "case@example.invalid" }] };
  await fixture.call("qa_contacts_list", { cursor: "abc+/=" });
  await fixture.call("qa_contact_create", { contact });
  await fixture.call("qa_contact_update", { contactId, contact: { name: "Changed" } });
  await fixture.call("qa_contact_delete", { contactId });
  assert.deepEqual(fixture.requests.map(r => [r.method, r.url.pathname]), [
    ["GET", "/api/v1/qa/account/contacts"],
    ["POST", "/api/v1/qa/account/contacts"],
    ["PUT", "/api/v1/qa/account/contacts/" + contactId],
    ["DELETE", "/api/v1/qa/account/contacts/" + contactId],
  ]);
  assert.equal(fixture.requests[0].url.searchParams.get("size"), "25");
  assert.equal(fixture.requests[0].url.searchParams.get("cursor"), "abc+/=");
  assert.deepEqual(JSON.parse(fixture.requests[1].body), contact);
  assert.deepEqual(JSON.parse(fixture.requests[2].body), { name: "Changed" });
  assert.equal(fixture.requests[3].body, undefined);
});

test("reset polls decimal sequence without repeating POST and returns completed snapshot", async () => {
  const seq = "9007199254740993";
  const fixture = setup(async (_url, { method }) => Response.json(method === "POST"
    ? { threadId, reset_seq: seq, status: "PENDING" }
    : { threadId, reset_seq: seq, status: "COMPLETED", state: { activeDocument: null } }));
  const result = await fixture.call("qa_text_conversation_reset");
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text), {
    threadId, reset_seq: seq, status: "COMPLETED", state: { activeDocument: null },
  });
  assert.deepEqual(fixture.requests.map(r => [r.method, r.url.pathname, r.url.searchParams.get("resetSeq")]), [
    ["POST", "/api/v1/qa/text/reset", null], ["GET", "/api/v1/qa/text/reset", seq],
  ]);
  assert.equal(fixture.requests[0].body, undefined);
});

test("contact payloads preserve explicit null and reject account selectors", async () => {
  const fixture = setup(async () => Response.json({ id: contactId }));
  const input = fixture.registered.get("qa_contact_update").input;
  assert.equal(input.safeParse({ contactId, contact: { ownerId: "other-account" } }).success, false);
  assert.equal(input.safeParse({ contactId: "../unscoped", contact: {} }).success, false);
  await fixture.call("qa_contact_update", { contactId, contact: { emails: null } });
  assert.deepEqual(JSON.parse(fixture.requests[0].body), { emails: null });
});

test("contact deletion failure never retries and hides the upstream response body", async () => {
  const fixture = setup(async () => Response.json(
    { message: "Sensitive provider details" }, { status: 503 },
  ));
  const failed = await fixture.call("qa_contact_delete", { contactId });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /HTTP 503/);
  assert.doesNotMatch(failed.content[0].text, /Sensitive/);
  assert.equal(fixture.requests.length, 1);
});

test("a conflicting reset fails clearly without polling or exposing response details", async () => {
  const fixture = setup(async () => Response.json({ error: "private information" }, { status: 409 }));
  const failed = await fixture.call("qa_text_conversation_reset");
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /in progress/);
  assert.doesNotMatch(failed.content[0].text, /private/);
  assert.deepEqual(fixture.requests.map(r => r.method), ["POST"]);
});

test("reset timeout preserves the accepted sequence and never resubmits", async () => {
  const fixture = setup(async () => Response.json({ threadId, reset_seq: "41", status: "PENDING" }),
    { resetTimeoutMs: 30, pollIntervalMs: 100 });
  const failed = await fixture.call("qa_text_conversation_reset");
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /timed out.*41/);
  assert.deepEqual(fixture.requests.map(r => r.method), ["POST"]);
});

test("reset cancellation during a GET preserves its accepted sequence", async () => {
  const controller = new AbortController();
  const fixture = setup(async (_url, { method }) => {
    if (method === "GET") controller.abort();
    return Response.json({ threadId, reset_seq: "41", status: "PENDING" });
  });
  const failed = await fixture.call("qa_text_conversation_reset", {}, controller.signal);
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /cancelled.*41/);
  assert.deepEqual(fixture.requests.map(r => r.method), ["POST", "GET"]);
});

test("a failed reset is surfaced and never consumes another generation's snapshot", async () => {
  for (const [snapshot, message] of [
    [{ threadId, reset_seq: "41", status: "FAILED" }, /failed.*41/],
    [{ threadId, reset_seq: "42", status: "COMPLETED" }, /different.*41/],
    [{ threadId, reset_seq: "41", status: "COMPLETED" }, /without returning.*41/],
  ]) {
    const fixture = setup(async (_url, { method }) => Response.json(method === "POST"
      ? { threadId, reset_seq: "41", status: "PENDING" } : snapshot));
    const failed = await fixture.call("qa_text_conversation_reset");
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, message);
    assert.deepEqual(fixture.requests.map(r => r.method), ["POST", "GET"]);
  }
});

test("QA setup reads retain the shared response cap", async () => {
  const fixture = setup(async () => Response.json({ contacts: ["é".repeat(32769)] }));
  const failed = await fixture.call("qa_contacts_list");
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /exceeded 64 KiB/);
});
