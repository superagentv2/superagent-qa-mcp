import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("evidence tools register with explicit environment and report source availability", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: { ...process.env, MCP_TRANSPORT: "stdio",
      EVIDENCE_DEV_DATABASE_URL: "", EVIDENCE_STAGING_DATABASE_URL: "",
      EVIDENCE_DEV_BACKEND_URL: "", EVIDENCE_STAGING_BACKEND_URL: "" },
  });
  const client = new Client({ name: "evidence-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const list = tools.find((tool) => tool.name === "qa_rooms_list");
    assert.deepEqual(list?.inputSchema.required?.includes("environment"), true);
    for (const name of ["qa_room_get", "qa_room_debug_get", "qa_room_trace_get",
      "qa_room_events_list", "qa_room_logs_get", "qa_room_fields_get",
      "qa_text_users_list", "qa_text_user_links_list", "qa_text_link_get",
      "qa_text_interactions_list", "qa_text_interaction_get", "qa_text_debug_link_get",
      "qa_templates_list", "qa_template_version_get",
      "qa_template_promotion_preview", "qa_template_promotion_apply",
      "qa_template_promotion_cache_refresh"]) {
      assert.ok(tools.some((tool) => tool.name === name), name);
    }
    const result = await client.callTool({ name: "qa_data_capabilities_get", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.environments[1].environment, "STAGING");
    assert.equal(payload.environments[1].production_data, true);
    assert.equal(payload.environments[0].database, false);
    const unavailable = await client.callTool({ name: "qa_rooms_list",
      arguments: { environment: "STAGING" } });
    assert.equal(unavailable.isError, true);
    assert.match(unavailable.content[0].text, /STAGING evidence database is not configured/);
    const rejected = await client.callTool({ name: "qa_template_promotion_preview", arguments: {
      source_environment: "DEV", target_environment: "DEV", jurisdiction_code: "AZ",
      product_family: "LEASE", template_type: "CONTRACT", slug: "residential-lease",
    } });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /Source and target must differ/);
  } finally {
    await client.close();
  }
});

test("text evidence follows thread UUIDs and round-trips bigint message IDs and anchors", async () => {
  const sessionId = "12345678-1234-4234-8234-123456789abc";
  const turnId = "23456789-2345-4234-8234-23456789abcd";
  const messageId = "9223372036854775807";
  const migratedId = "9007199254740993";
  const userId = "user_123";
  const activity = "2026-12-04T14:00:00Z";
  const base = `/api/v1/admin/text-sessions`;
  const sessionPath = `${base}/${sessionId}`;
  const link = `https://admin.example.test/admin/text-sessions/${userId}/${sessionId}`;
  const session = { id: sessionId, userClerkId: userId, messageCount: 2, lastActivityAt: activity };
  const binding = { channel: "whatsapp", connectionId: "34567890-3456-4234-8234-34567890abcd",
    senderId: "sender_1", senderDisplayName: null, senderPhoneNumber: null, connectedAt: activity };
  const message = { turnId, channel: "web", role: "assistant", kind: "text",
    cardClass: null, text: "hi", status: "delivered", turnState: "SENT", inputKind: "TEXT",
    attempts: 1, createdAt: activity, updatedAt: activity };
  const migrated = { turnId: null, channel: "whatsapp", role: "user", kind: "text",
    text: "hello", createdAt: activity, updatedAt: activity };
  const trace = { events: [{ kind: "tool_call" }] };
  const paged = { page: 0, size: 25, hasNext: false, anchorId: null };
  const detail = { ...message, payload: {}, metadata: {}, externalRef: null, provenance: { trace }, trace };
  // Send bare bigint JSON numbers, as Spring does.
  const springJson = value => JSON.stringify(value)
    .replaceAll(`"${messageId}"`, messageId)
    .replaceAll(`"${migratedId}"`, migratedId);
  const requests = [];
  const backend = createServer((request, response) => {
    requests.push({ path: request.url, method: request.method,
      token: request.headers["x-qa-evidence-token"] });
    const url = new URL(request.url, "http://localhost");
    const bodies = {
      [`${base}/users`]: JSON.stringify({ content: [{ userClerkId: userId, sessionCount: 1,
        messageCount: 2, lastActivityAt: activity }], ...paged }),
      [`${base}/users/${userId}/sessions`]: JSON.stringify({ content: [session], ...paged }),
      [sessionPath]: JSON.stringify(session),
      [`${sessionPath}/episodes`]: JSON.stringify([binding]),
      [`${sessionPath}/messages`]: url.searchParams.get("size") === "1"
        ? JSON.stringify({ content: [], ...paged, size: 1, anchorId: 0 })
        : springJson({ content: [{ id: messageId, ...message }, { id: migratedId, ...migrated }],
          ...paged, hasNext: true, anchorId: messageId }),
      [`${sessionPath}/messages/${messageId}`]: springJson({ id: messageId, ...detail }),
      [`${sessionPath}/messages/${migratedId}`]: springJson({
        id: migratedId, ...migrated, metadata: { migrated_from: migratedId },
      }),
      [`${sessionPath}/messages/99`]: JSON.stringify({ id: 99, ...detail }),
    };
    const body = bodies[url.pathname];
    response.setHeader("Content-Type", "application/json");
    response.statusCode = body ? 200 : 404;
    response.end(body ?? "{}");
  });
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const port = backend.address().port;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: { ...process.env, MCP_TRANSPORT: "stdio", EVIDENCE_DEV_DATABASE_URL: "",
      EVIDENCE_DEV_BACKEND_URL: `http://127.0.0.1:${port}/api`,
      EVIDENCE_DEV_BACKEND_TOKEN: "test-evidence-token" },
  });
  const client = new Client({ name: "text-evidence-test", version: "1.0.0" });
  const invoke = (name, args) => client.callTool({ name, arguments: { environment: "DEV", ...args } });
  const call = async (name, args) => {
    const result = await invoke(name, args);
    assert.equal(result.isError, undefined, `${name}: ${result.content[0]?.text}`);
    return JSON.parse(result.content[0].text);
  };
  try {
    await client.connect(transport);
    assert.equal((await call("qa_text_users_list", {})).content[0].userClerkId, userId);
    assert.deepEqual((await call("qa_text_user_links_list", { user_clerk_id: userId })).content, [session]);
    assert.deepEqual((await call("qa_text_link_get", { session_id: sessionId })).episodes, [binding]);
    const list = await call("qa_text_interactions_list", { session_id: sessionId });
    assert.equal(list.anchorId, messageId);
    assert.deepEqual(list.content, [{ id: messageId, ...message }, { id: migratedId, ...migrated }]);
    assert.equal(list.hasNext, true);
    await call("qa_text_interactions_list", { session_id: sessionId, page: 1, anchor_id: list.anchorId });
    assert.equal((await call("qa_text_interactions_list", { session_id: sessionId, size: 1 })).anchorId, 0);
    assert.deepEqual((await call("qa_text_interaction_get", { session_id: sessionId,
      message_id: messageId })).interaction, { id: messageId, ...detail });
    assert.equal((await call("qa_text_interaction_get", { session_id: sessionId,
      message_id: migratedId })).interaction.metadata.migrated_from, migratedId);
    assert.equal((await call("qa_text_interaction_get", { session_id: sessionId, message_id: 99 })).interaction.id, 99);
    assert.equal((await call("qa_text_interaction_get", { session_id: sessionId, message_id: 100 })).interaction, null);
    const resolved = await call("qa_text_debug_link_get", { debug_url: `${link}?message=${messageId}` });
    assert.equal(resolved.message_id, messageId);
    assert.deepEqual(resolved.interaction, { id: messageId, ...detail });
    assert.equal(resolved.session.userClerkId, userId);
    const threadOnly = await call("qa_text_debug_link_get", { debug_url: link });
    assert.equal(threadOnly.session.id, sessionId);
    assert.equal("interaction" in threadOnly, false);
    assert.ok(requests.some(({ path }) => path === `${sessionPath}/messages?page=1&size=25&anchorId=${messageId}`));
    assert.ok(requests.every(({ method, token }) => method === "GET" && token === "test-evidence-token"));

    const beforeInvalid = requests.length;
    const legacy = await invoke("qa_text_debug_link_get", {
      debug_url: "https://admin.example.test/admin/text-sessions/user_123/42?message=99",
    });
    assert.equal(legacy.isError, true);
    assert.match(legacy.content[0].text, /legacy numeric session ID.*thread UUID/i);
    for (const debug_url of [`${link}?message=99&message=100`, `${link}?message=0`,
      `${link}?message=9223372036854775808`]) {
      const invalid = await invoke("qa_text_debug_link_get", { debug_url });
      assert.equal(invalid.isError, true);
      assert.match(invalid.content[0].text, /Invalid text session debug link/);
    }
    for (const message_id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "01", "1e3", "9223372036854775808"]) {
      assert.equal((await invoke("qa_text_interaction_get", { session_id: sessionId, message_id })).isError, true);
    }
    assert.equal((await invoke("qa_text_link_get", { session_id: 42 })).isError, true);
    assert.equal((await invoke("qa_text_interactions_list", { session_id: sessionId, anchor_id: 0 })).isError, true);
    assert.equal(requests.length, beforeInvalid, "Invalid inputs must not reach Spring");

    const wrongOwner = await invoke("qa_text_debug_link_get", {
      debug_url: `${link.replace(userId, "user_wrong")}?message=${messageId}`,
    });
    assert.equal(wrongOwner.isError, true);
    assert.match(wrongOwner.content[0].text, /Invalid text session debug link/);
    assert.deepEqual(requests.slice(beforeInvalid).map(({ path }) => path), [sessionPath]);
  } finally {
    await client.close();
    await new Promise((resolve) => backend.close(resolve));
  }
});
