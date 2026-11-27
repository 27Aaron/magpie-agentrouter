import assert from "node:assert/strict"
import { test } from "node:test"
import * as mod from "./index.mjs"

const { _internal } = mod

test("only the plugin function is exported", () => {
  const functions = Object.entries(mod)
    .filter(([, value]) => typeof value === "function")
    .map(([name]) => name)
  assert.deepEqual(functions, ["AgentRouterPlugin"])
})

test("gpt models on the openai endpoint type use Responses", () => {
  for (const id of ["gpt-6.2-astra", "gpt-6.2-sol"]) {
    const model = _internal.modelEntry(id, ["openai"])
    assert.equal(_internal.chooseApi(id, ["openai"]), "responses")
    assert.equal(model.provider.npm, "@ai-sdk/openai")
    assert.equal(model.provider.api, "https://agentrouter.org/v1")
    assert.equal(model.reasoning, true)
    assert.equal(model.tool_call, true)
  }
  const astra = _internal.modelEntry("gpt-6.2-astra", ["openai"])
  assert.equal(astra.name, "gpt-6.2-astra")
  assert.equal(astra.limit, undefined)
  assert.equal(astra.temperature, undefined)
})

test("claude prefers Anthropic messages; other openai-type models stay on chat completions", () => {
  assert.equal(_internal.chooseApi("claude-opus-5", ["anthropic", "openai"]), "anthropic")
  assert.equal(_internal.modelEntry("claude-opus-5", ["anthropic"]).provider.npm, "@ai-sdk/anthropic")
  assert.equal(_internal.chooseApi("glm-5.3", ["openai"]), "chat")
  assert.equal(_internal.modelEntry("glm-5.3", ["openai"]).provider.npm, "@ai-sdk/openai-compatible")
  assert.equal(_internal.chooseApi("deepseek-v4-flash", ["openai", "anthropic"]), "chat")
  assert.equal(_internal.chooseApi("gemini-2.5", ["gemini"]), "gemini")
})

test("catalog keeps endpoint types from the model, then pricing", () => {
  const listed = _internal.parseCatalog(
    {
      data: [
        { id: "gpt-6.2-astra", supported_endpoint_types: ["openai"] },
        { id: "glm-5.3" },
        { id: "" },
        { name: "missing" },
      ],
    },
    {
      data: [
        { model_name: "glm-5.3", supported_endpoint_types: ["openai"] },
        { model_name: "gpt-6.2-astra", supported_endpoint_types: ["anthropic"] },
      ],
    },
  )
  assert.equal(listed["gpt-6.2-astra"].provider.npm, "@ai-sdk/openai")
  assert.equal(listed["glm-5.3"].provider.npm, "@ai-sdk/openai-compatible")
  assert.equal(Object.keys(listed).length, 2)
  assert.equal(_internal.parseCatalog({}), null)

  const kept = _internal.parseCatalog(
    { data: [{ id: "glm-5.3", supported_endpoint_types: ["openai"] }] },
    null,
    { "glm-5.3": { name: "GLM-5.3", limit: { context: 1000000 }, provider: { npm: "@ai-sdk/anthropic" } } },
  )
  assert.equal(kept["glm-5.3"].name, "GLM-5.3")
  assert.equal(kept["glm-5.3"].limit.context, 1000000)
  assert.equal(kept["glm-5.3"].provider.npm, "@ai-sdk/openai-compatible")
})

test("client rejection is not an expired key", () => {
  const client = _internal.authFailure(401, {
    error: { message: "unauthorized client detected" },
    type: "unauthorized_client_error",
  })
  assert.equal(client.signIn, undefined)
  assert.match(client.message, /rejected the client/)

  const key = _internal.authFailure(401, { error: { message: "无效的令牌" } })
  assert.equal(key.signIn, "expired")
  assert.equal(_internal.authFailure(503, { error: { message: "no channel" } }), null)
})

test("Responses uses Codex and Anthropic messages uses Claude Code", () => {
  assert.equal(_internal.clientFor("https://agentrouter.org/v1/responses"), "codex")
  assert.equal(_internal.clientFor("https://agentrouter.org/v1/models"), "codex")
  assert.equal(_internal.clientFor("https://agentrouter.org/v1/messages"), "claude")
  assert.equal(_internal.clientFor("https://agentrouter.org/v1/messages?beta=true"), "claude")

  const responses = _internal.applyHeaders(
    { "content-type": "application/json", accept: "text/event-stream", "user-agent": "curl/8.7.1" },
    "sk-test",
    "codex",
  )
  assert.equal(responses.get("user-agent"), _internal.CLIENTS.codex["user-agent"])
  assert.equal(responses.get("authorization"), "Bearer sk-test")
  assert.equal(responses.get("accept"), "text/event-stream")

  const messages = _internal.applyHeaders(undefined, "sk-test", "claude")
  assert.equal(messages.get("user-agent"), "claude-cli/2.1.0 (external, cli)")
  assert.equal(messages.get("accept"), "application/json")
})

test("plugin declares the provider and signs requests", async () => {
  const hooks = await mod.AgentRouterPlugin({})
  assert.equal(hooks.auth.provider, "agentrouter")
  assert.equal(hooks.auth.methods.length, 1)
  assert.equal(hooks.auth.methods[0].type, "api")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(typeof hooks.auth.checkin, "function")
  assert.equal(hooks.provider.id, "agentrouter")

  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider.agentrouter.npm, "@ai-sdk/openai")
  assert.equal(cfg.provider.agentrouter.api, "https://agentrouter.org/v1")
  assert.deepEqual(cfg.provider.agentrouter.models, {})

  const seeded = { provider: { agentrouter: { models: { "claude-opus-5": { name: "old" }, "glm-5.3": { name: "old" } } } } }
  await hooks.config(seeded)
  assert.deepEqual(seeded.provider.agentrouter.models, {})

  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk-test" }))
  assert.equal(loaded.baseURL, "https://agentrouter.org/v1")
  const previous = globalThis.fetch
  let seen
  globalThis.fetch = async (input, init) => {
    seen = init
    return new Response("ok", { status: 200 })
  }
  try {
    const response = await loaded.fetch("https://agentrouter.org/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "bun/1.0" },
      body: "{}",
    })
    assert.equal(response.status, 200)
    const sent = new Headers(seen.headers)
    assert.equal(sent.get("user-agent"), _internal.CLIENTS.codex["user-agent"])
    assert.equal(sent.get("authorization"), "Bearer sk-test")
    assert.equal(seen.body, "{}")

    await loaded.fetch("https://agentrouter.org/v1/messages", {
      method: "POST",
      headers: { "user-agent": "bun/1.0" },
      body: "{}",
    })
    assert.equal(new Headers(seen.headers).get("user-agent"), _internal.CLIENTS.claude["user-agent"])
  } finally {
    globalThis.fetch = previous
  }
})

test("model list is empty until a fetch, and a fetch drops the old catalog", async () => {
  const hooks = await mod.AgentRouterPlugin({})
  const stale = {
    "claude-opus-5": { id: "claude-opus-5", name: "old" },
    "glm-5.3": { id: "glm-5.3", name: "old" },
  }
  assert.deepEqual(await hooks.provider.models({ models: stale }, {}), {})
  assert.deepEqual(await hooks.provider.models({ models: stale }, { auth: { type: "api", key: "" } }), {})

  const previous = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.endsWith("/models")) {
      return Response.json({
        data: [
          { id: "gpt-6.2-astra", supported_endpoint_types: ["openai"] },
          { id: "gpt-6.2-sol", supported_endpoint_types: ["openai"] },
        ],
      })
    }
    return Response.json({ data: [] })
  }
  try {
    const listed = await hooks.provider.models({ models: stale }, { auth: { type: "api", key: "sk-test" } })
    assert.deepEqual(Object.keys(listed).sort(), ["gpt-6.2-astra", "gpt-6.2-sol"])
    assert.equal(listed["gpt-6.2-astra"].provider.npm, "@ai-sdk/openai")
    assert.equal(listed[Symbol.for("magpie.fellBack")], undefined)
  } finally {
    globalThis.fetch = previous
  }
})

test("billing turns cents into dollars and ignores the unlimited sentinel", () => {
  const open = _internal.billingReport(
    { total_usage: 3.341 },
    { hard_limit_usd: 100000000 },
  )
  assert.equal(open.balance, "不限额")
  assert.equal(open.windows[0].amount, 0.0334)
  assert.match(open.windows[0].display, /累计消耗 \$0\.0334/)

  const capped = _internal.billingReport({ total_usage: 250 }, { hard_limit_usd: 10 })
  assert.equal(capped.windows[0].amount, 2.5)
  assert.equal(capped.windows[0].limit, 10)
  assert.equal(capped.balance, "$7.50")
  assert.equal(_internal.billingReport({}), null)
})

test("check-in needs a site session, not the model key", () => {
  const blocked = _internal.checkinResult(200, {
    message: "无权进行此操作，access token 无效",
    success: false,
  })
  assert.equal(blocked.outcome, "ineligible")

  const claimed = _internal.checkinResult(200, { success: true, data: { checked_in: true } })
  assert.equal(claimed.outcome, "claimed")
  const done = _internal.checkinResult(200, { success: true, data: { checked_in: false } })
  assert.equal(done.outcome, "done")
})

test("token-rate 429 waits, content filter stays a 400, quota 429 is unchanged", async () => {
  const limited = await _internal.explainResponse(
    new Response(JSON.stringify({ message: "requests have exceeded token rate limit" }), {
      status: 429,
      headers: { "content-type": "application/json" },
    }),
  )
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get("retry-after"), "60")
  const limitedBody = await limited.json()
  assert.equal(limitedBody.error.code, "token_rate_limit")
  assert.match(limitedBody.error.message, /一分钟/)

  const blocked = await _internal.explainResponse(
    new Response(JSON.stringify({ error: { code: "content-blocked", message: "no" } }), { status: 400 }),
  )
  assert.equal(blocked.status, 400)
  assert.equal(blocked.headers.get("retry-after"), null)
  const blockedBody = await blocked.json()
  assert.equal(blockedBody.error.code, "content-blocked")
  assert.doesNotMatch(blockedBody.error.message, /额度|限流|quota|limit/i)

  const empty = await _internal.explainResponse(
    new Response(JSON.stringify({ error: { message: "insufficient_quota" } }), {
      status: 429,
      headers: { "content-type": "application/json", "x-keep": "1" },
    }),
  )
  assert.equal(empty.status, 429)
  assert.equal(empty.headers.get("retry-after"), null)
  assert.equal(empty.headers.get("x-keep"), "1")

  const ok = await _internal.explainResponse(new Response("pong", { status: 200 }))
  assert.equal(await ok.text(), "pong")
})
