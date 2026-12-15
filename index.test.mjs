import assert from "node:assert/strict"
import http from "node:http"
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
  assert.equal(hooks.auth.methods.length, 2)
  assert.equal(hooks.auth.methods[0].type, "api")
  assert.equal(hooks.auth.methods[0].prompts, undefined)
  assert.equal(hooks.auth.methods[1].type, "api")
  // magpie asks no key of its own beside a method that asks for a password
  // and turns the answers into a key.
  assert.ok(hooks.auth.methods[1].prompts.some((prompt) => prompt.type === "password"))
  assert.equal(typeof hooks.auth.methods[1].authorize, "function")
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

// ---- site account -----------------------------------------------------------

const LOGIN = "/api/user/login"
const SELF = "/api/user/self"
const STATUS = "/api/status"
const TOKENS = "/api/token/"
const MODELS = "/v1/models"

const PASSWORD = "pw-7f3a-secret"
const ACCOUNT = {
  type: "api",
  key: "sk-test",
  metadata: { keyMode: "auto", username: "me@example.com", password: PASSWORD, userId: "42" },
}
const LOGIN_OK = { id: 42, username: "me", quota: 0, used_quota: 0, checked_in: true }
const SELF_OK = { id: 42, username: "me", quota: 12500000, used_quota: 6250000 }
const KEY = "k".repeat(48)
const MAGPIE_TOKEN = { id: 7, name: "magpie", status: 1, key: KEY, expired_time: -1 }

const say =
  (body, { status = 200, cookie } = {}) =>
  () =>
    new Response(JSON.stringify(typeof body === "function" ? body() : body), {
      status,
      headers: cookie ? new Headers({ "set-cookie": cookie }) : undefined,
    })
const loginSays = (data, options) =>
  say(
    () => ({ success: true, message: "", data: typeof data === "function" ? data() : data }),
    { cookie: "session=s3cr3t; Path=/; Max-Age=2592000; HttpOnly", ...options },
  )
const page = (text, status = 200) => () => new Response(text, { status, headers: { "content-type": "text/html" } })
// then answers with each in turn, the last one from then on.
const then =
  (...answers) =>
  (() => {
    let turn = 0
    return () => answers[Math.min(turn++, answers.length - 1)]()
  })()
const down = () => {
  throw new TypeError("fetch failed")
}

// site answers the plugin's fetch from replies, by path, or by "METHOD path"
// where one path answers more than one method. Nothing unanswered is asked.
function site(t, replies = {}) {
  if (!t.site) {
    const previous = globalThis.fetch
    t.site = { calls: [], replies: {} }
    t.after(() => {
      globalThis.fetch = previous
      _internal.reset()
    })
    globalThis.fetch = async (url, init = {}) => {
      const { pathname } = new URL(url)
      const call = { path: pathname, url: String(url), method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body, init }
      t.site.calls.push(call)
      const answer = t.site.replies[`${call.method} ${pathname}`] ?? t.site.replies[pathname]
      if (!answer) throw new Error(`unexpected request: ${call.method} ${url}`)
      return answer(call)
    }
  }
  Object.assign(t.site.replies, replies)
  return t.site
}

const plugin = async () => (await mod.AgentRouterPlugin({})).auth
const count = (calls, path) => calls.filter((call) => call.path === path).length

test("the account of a sign-in is read from metadata or the record, and an API key alone has none", () => {
  assert.deepEqual(_internal.accountOf(ACCOUNT), { username: "me@example.com", password: PASSWORD, userId: "42" })
  assert.deepEqual(_internal.accountOf({ ...ACCOUNT, metadata: undefined, username: "bob", password: "x" }), { username: "bob", password: "x", userId: "" })
  assert.equal(_internal.accountOf({ type: "api", key: "sk-test" }), null)
  assert.equal(_internal.accountOf({ type: "api", key: "sk-test", metadata: { username: "bob" } }), null)
  assert.equal(_internal.accountOf(undefined), null)
})

test("cookies are read from every Set-Cookie, with or without getSetCookie", () => {
  const split = new Headers([
    ["set-cookie", "session=abc; Path=/; HttpOnly"],
    ["set-cookie", "acw_tc=123; Path=/"],
  ])
  assert.equal(_internal.cookieOf(split), "session=abc; acw_tc=123")
  assert.equal(_internal.cookieOf(new Headers({ "set-cookie": "session=abc; Path=/, acw_tc=123; Path=/" })), "session=abc; acw_tc=123")
  assert.equal(_internal.cookieOf(new Headers()), "")
})

test("check-in is the login, and its marker says whether this one granted", async (t) => {
  let marker
  const { calls } = site(t, {
    [LOGIN]: loginSays(() => ({ ...LOGIN_OK, checked_in: marker })),
    [SELF]: say({ success: true, data: SELF_OK }),
    [STATUS]: say({ success: true, data: { quota_per_unit: 500000 } }),
  })
  const { checkin } = await plugin()
  for (const [value, outcome] of [[true, "claimed"], [false, "done"], [undefined, "failed"], ["true", "failed"], [1, "failed"], [null, "failed"]]) {
    marker = value
    const before = calls.length
    const result = await checkin(async () => ACCOUNT)
    assert.equal(result.outcome, outcome, `checked_in: ${value}`)
    assert.doesNotMatch(JSON.stringify(result), /sk-test|s3cr3t|7f3a/)
    assert.equal(count(calls.slice(before), LOGIN), 1, "one fresh login per check-in")

    const login = calls[before]
    assert.equal(login.method, "POST")
    assert.equal(login.url, "https://agentrouter.org/api/user/login?turnstile=")
    assert.deepEqual(JSON.parse(login.body), { username: "me@example.com", password: PASSWORD })
    // The password goes to the login alone, as the body of a request that
    // follows no redirect.
    assert.equal(calls.slice(before).filter((call) => String(call.body).includes(PASSWORD)).length, 1)
    assert.equal(login.init.redirect, "error")
    for (const name of ["authorization", "cookie", "new-api-user"]) assert.equal(login.headers.get(name), null, name)

    const self = calls.slice(before).find((call) => call.path === SELF)
    assert.equal(self.headers.get("cookie"), "session=s3cr3t")
    assert.equal(self.headers.get("new-api-user"), "42")
    assert.equal(self.headers.get("authorization"), null)
  }
})

test("a refused password, or another account's, is the account's to fix", async (t) => {
  const { calls } = site(t, {
    [LOGIN]: say(() => ({ success: false, message: `用户名或密码错误，或用户已被封禁 ${PASSWORD}` })),
  })
  const { checkin } = await plugin()
  const refused = await checkin(async () => ACCOUNT)
  assert.equal(refused.outcome, "ineligible")
  assert.equal(refused.signIn, "expired")
  assert.match(refused.message, /密码/)
  assert.doesNotMatch(refused.message, /7f3a/)
  assert.equal(calls.length, 1, "nothing follows a refused login")

  site(t, { [LOGIN]: loginSays({ ...LOGIN_OK, id: 99 }) })
  const other = await checkin(async () => ACCOUNT)
  assert.equal(other.outcome, "ineligible")
  assert.equal(other.signIn, "expired")

  site(t, { [LOGIN]: loginSays({ require_2fa: true }) })
  const verification = await checkin(async () => ACCOUNT)
  assert.equal(verification.outcome, "ineligible")
  assert.equal(verification.signIn, undefined)

  // A login that sets no session can read nothing that follows it, and says
  // nothing of the sign-in, which it never got far enough to know.
  site(t, { [LOGIN]: say({ success: true, message: "", data: LOGIN_OK }) })
  const cookieless = await checkin(async () => ACCOUNT)
  assert.equal(cookieless.outcome, "failed")
  assert.equal(cookieless.signIn, undefined)
})

test("a challenge page is a captcha for the user; the rest is a failure magpie retries", async (t) => {
  const { calls } = site(t, {})
  const { checkin } = await plugin()
  const answers = [
    ["<html><script>var aliyun_waf_aa='…'</script></html>", 200, "captcha"],
    ["<!doctype html><html>Agent Router</html>", 200, "failed"],
    ['{"success":false,"message":"Turnstile token is empty"}', 200, "captcha"],
    ['{"success":false,"message":"too many requests"}', 429, "failed"],
    ['{"success":false,"message":"请求过于频繁，请稍后再试"}', 200, "failed"],
    ["", 502, "failed"],
    ["not json", 200, "failed"],
  ]
  for (const [text, status, outcome] of answers) {
    site(t, { [LOGIN]: () => new Response(text, { status }) })
    const before = calls.length
    const result = await checkin(async () => ACCOUNT)
    assert.equal(result.outcome, outcome, text)
    // Neither expired nor kept: this never reached the account.
    assert.equal(result.signIn, undefined, text)
    assert.equal(count(calls.slice(before), LOGIN), 1)
    if (outcome === "captcha") assert.match(result.message, /agentrouter\.org/)
  }
  for (const [answer, said] of [
    [down, /网络/],
    [() => {
      throw new DOMException("signal timed out", "TimeoutError")
    }, /超时/],
  ]) {
    site(t, { [LOGIN]: answer })
    const offline = await checkin(async () => ACCOUNT)
    assert.equal(offline.outcome, "failed")
    assert.equal(offline.signIn, undefined)
    assert.match(offline.message, said)
  }
})

test("an API key alone cannot check in, and says how to", async (t) => {
  const { calls } = site(t, {})
  const { checkin } = await plugin()
  for (const auth of [{ type: "api", key: "sk-test" }, undefined]) {
    const result = await checkin(async () => auth)
    assert.equal(result.outcome, "ineligible")
    assert.match(result.message, /API Key 不能签到/)
    assert.match(result.message, /密码/)
  }
  assert.equal(calls.length, 0, "the sk- key is never tried on a /api/user route")
})

test("the balance is the account's, read with the session of one login", async (t) => {
  const { calls } = site(t, {
    [LOGIN]: loginSays({ ...LOGIN_OK, quota: 0, used_quota: 0 }),
    [SELF]: say({ success: true, data: SELF_OK }),
    [STATUS]: say({ success: true, data: { quota_per_unit: 500000 } }),
  })
  const { usage } = await plugin()
  const first = await usage(async () => ACCOUNT)
  // Not the zeros of the login reply: $25 of $37.50 ever granted, $12.50
  // spent. The host reads a window's amount as what is used of its limit,
  // so amount is the $12.50 spent, never the $25 left.
  assert.equal(first.balance, "$25.00")
  assert.equal(first.plan, "站点账号")
  assert.equal(first.user, "me")
  assert.equal(first.windows[0].name, "Usage")
  assert.equal(first.windows[0].amount, 12.5)
  assert.equal(first.windows[0].limit, 37.5)
  assert.equal(first.windows[0].used, 33.3)
  assert.match(first.windows[0].display, /已用 \$12\.5000 \/ 累计获得 \$37\.5000/)
  assert.equal(count(calls, LOGIN), 1)
  assert.equal(count(calls, SELF), 1)
  assert.equal(calls.find((call) => call.path === SELF).headers.get("new-api-user"), "42")

  // A later read signs in again for nothing: the site limits logins.
  assert.deepEqual(await usage(async () => ACCOUNT), first)
  assert.equal(count(calls, LOGIN), 1)
  assert.equal(count(calls, SELF), 2)
  assert.equal(calls.some((call) => call.path === "/v1/dashboard/billing/usage"), false)
})

// Two accounts, as one person has who signed in twice. With hold, their
// balance reads overlap: A's reply is held until B's login has finished,
// which is how two accounts read at once are interleaved.
function twoAccounts(t, hold = false) {
  const cai = { type: "api", key: "sk-a", metadata: { username: "cai", password: PASSWORD, userId: "844261" } }
  const Aaron = { type: "api", key: "sk-b", metadata: { username: "Aaron", password: PASSWORD, userId: "844227" } }
  let asked, release
  const aAsked = new Promise((resolve) => (asked = resolve))
  const released = new Promise((resolve) => (release = resolve))
  const { calls } = site(t, {
    [LOGIN]: (call) => {
      const { username } = JSON.parse(call.body)
      if (username === "cai") return loginSays({ id: 844261 }, { cookie: "s=cai" })()
      if (hold) aAsked.then(() => setTimeout(release, 5))
      return loginSays({ id: 844227 }, { cookie: "s=Aaron" })()
    },
    [SELF]: async (call) => {
      const mine = call.headers.get("cookie") === "s=cai"
      if (mine && hold) {
        asked()
        await released
      }
      return say({ success: true, data: mine ? { id: 844261, quota: 500000, used_quota: 0 } : { id: 844227, quota: 0, used_quota: 0 } })()
    },
    [STATUS]: say({ success: true, data: { quota_per_unit: 500000 } }),
  })
  return { calls, cai, Aaron }
}

test("two accounts read at once each keep their own session, and neither is said expired", async (t) => {
  const { calls, cai, Aaron } = twoAccounts(t, true)
  const { usage } = await plugin()
  const round = async () => Promise.all([usage(async () => cai), usage(async () => Aaron)])
  const [first, second] = await round()
  // Both signed in with their own password, and both hold a working key: a
  // read that answers for the account it asked for is no sign-in to do again.
  assert.equal(first.signIn, undefined)
  assert.equal(second.signIn, undefined)
  assert.equal(first.balance, "$1.00")
  assert.equal(second.balance, "$0.00")
  assert.equal(count(calls, LOGIN), 2, "one login for each account")
  assert.equal(count(calls, SELF), 2)

  // The next reads are no logins at all: each account still holds its own.
  await round()
  assert.equal(count(calls, LOGIN), 2)
})

test("two accounts read one after the other each keep their own session", async (t) => {
  const { calls, cai, Aaron } = twoAccounts(t)
  const { usage } = await plugin()
  for (let turn = 0; turn < 3; turn++) {
    assert.equal((await usage(async () => cai)).balance, "$1.00")
    assert.equal((await usage(async () => Aaron)).balance, "$0.00")
  }
  assert.equal(count(calls, LOGIN), 2, "one login for each account, however often they are read")
})

test("the site's own quota unit is used, and New API's default when it can't be read", async (t) => {
  const { calls } = site(t, {
    [LOGIN]: loginSays(LOGIN_OK),
    [SELF]: say({ success: true, data: SELF_OK }),
    [`GET ${STATUS}`]: say({ success: true, data: { quota_per_unit: 250000 } }),
  })
  const { usage } = await plugin()
  assert.equal((await usage(async () => ACCOUNT)).balance, "$50.00")
  assert.equal(count(calls, STATUS), 1)

  // New API's default when /api/status can't be read.
  _internal.reset()
  site(t, { [`GET ${STATUS}`]: down })
  assert.equal((await usage(async () => ACCOUNT)).balance, "$25.00")
})

test("a session the site no longer answers is made again, once", async (t) => {
  const { calls } = site(t, {
    [LOGIN]: loginSays(LOGIN_OK),
    [SELF]: then(say({ success: false, message: "无权进行此操作，未登录" }, { status: 401 }), say({ success: true, data: SELF_OK })),
    [STATUS]: say({ success: true, data: { quota_per_unit: 500000 } }),
  })
  const { usage } = await plugin()
  assert.equal((await usage(async () => ACCOUNT)).balance, "$25.00")
  assert.equal(count(calls, LOGIN), 2)
  assert.equal(count(calls, SELF), 2)

  // A session that answers for another account is dropped the same way, and
  // said to magpie by the answer: it keeps only the message of a usage that
  // throws, and reads signIn off what usage answers.
  _internal.reset()
  site(t, { [SELF]: say({ success: true, data: { ...SELF_OK, id: 99 } }) })
  const other = await usage(async () => ACCOUNT)
  assert.equal(other.signIn, "expired")
  assert.match(other.error, /登录时保存/)
  assert.equal(other.windows.length, 0)

  // A reply without the account's id says nothing of the session: that one
  // is kept, and the next read need not sign in again.
  _internal.reset()
  const logins = count(calls, LOGIN)
  site(t, { [SELF]: then(say({ success: true, data: null }), say({ success: true, data: SELF_OK })) })
  const malformed = await usage(async () => ACCOUNT)
  assert.equal(malformed.signIn, undefined)
  assert.match(malformed.error, /无法确认/)
  assert.equal((await usage(async () => ACCOUNT)).balance, "$25.00")
  assert.equal(count(calls, LOGIN), logins + 1)
})

test("a balance that can't be read keeps the sign-in; a refused password ends it", async (t) => {
  const { calls } = site(t, { [LOGIN]: loginSays(LOGIN_OK) })
  const { usage } = await plugin()
  for (const [answer, said] of [
    [page("<html>aliyun_waf_aa</html>"), /人机验证/],
    [down, /网络/],
    [say({ success: false, message: "busy" }, { status: 503 }), /暂时不可用/],
    [say({ success: false, message: "busy" }), /没有接受/],
    [say({ success: true, data: { id: 42 } }), /余额字段/],
  ]) {
    site(t, { [SELF]: answer, [STATUS]: say({ success: true, data: { quota_per_unit: 500000 } }) })
    const result = await usage(async () => ACCOUNT)
    assert.equal(result.windows.length, 0)
    assert.match(result.error, said)
    // Neither expired nor kept: a failure that never reached the account
    // must not un-mark a sign-in the site has refused, nor mark a good one.
    assert.equal(result.signIn, undefined)
    assert.equal("signIn" in result, false)
    // The words of a momentary failure never read as a sign-in to do again.
    assert.doesNotMatch(result.error, /登录|sign in/i)
  }
  // One login to begin with, to hold the session; none of these failures is
  // the session's, so none of them signs in again.
  assert.equal(count(calls, LOGIN), 1)

  // The session goes stale, the site refuses the password on the way back.
  site(t, {
    [SELF]: say({ success: false, message: "无权进行此操作，未登录" }, { status: 401 }),
    [LOGIN]: say({ success: false, message: "用户名或密码错误" }),
  })
  const refused = await usage(async () => ACCOUNT)
  assert.equal(refused.signIn, "expired")
  assert.match(refused.error, /密码/)
  assert.equal(refused.windows.length, 0)
  assert.doesNotMatch(refused.error, /7f3a/)
})

test("a refused password forgets the session, so no later read calls the sign-in good", async (t) => {
  const { calls } = site(t, {
    [LOGIN]: loginSays(LOGIN_OK),
    [SELF]: say({ success: true, data: SELF_OK }),
    [STATUS]: say({ success: true, data: { quota_per_unit: 500000 } }),
  })
  const { usage, checkin } = await plugin()
  assert.equal((await usage(async () => ACCOUNT)).balance, "$25.00")
  assert.equal(count(calls, LOGIN), 1)

  // The password changes on the site; the old session is still answered.
  site(t, { [LOGIN]: say({ success: false, message: "用户名或密码错误" }) })
  const refused = await checkin(async () => ACCOUNT)
  assert.equal(refused.signIn, "expired")

  // Were the session kept, this read would be clean, and a clean read
  // clears the mark the check-in just set.
  const after = await usage(async () => ACCOUNT)
  assert.equal(after.signIn, "expired")
  assert.equal(after.balance, undefined)
  assert.equal(count(calls, LOGIN), 3)
})

test("the site's words for a throttled login are not read as a wrong password", async (t) => {
  const { calls } = site(t, { [LOGIN]: say({ success: false, message: "登录失败次数过多，请稍后再试！" }) })
  const { checkin } = await plugin()
  const throttled = await checkin(async () => ACCOUNT)
  assert.equal(throttled.outcome, "failed")
  assert.equal(throttled.signIn, undefined)
  assert.match(throttled.message, /频率/)
  assert.equal(calls.length, 1)
})

test("an API key alone keeps reading its own spend", async (t) => {
  const { calls } = site(t, {
    ["/v1/dashboard/billing/usage"]: say({ total_usage: 250 }),
    ["/v1/dashboard/billing/subscription"]: say({ hard_limit_usd: 10 }),
  })
  const { usage } = await plugin()
  const report = await usage(async () => ({ type: "api", key: "sk-test" }))
  assert.equal(report.plan, "API key")
  assert.equal(report.balance, "$7.50")
  assert.deepEqual(await usage(async () => undefined), { windows: [] })
  assert.equal(calls.some((call) => call.path === LOGIN || call.path === SELF), false)

  // A key the gateway refuses is said by the answer, not thrown: the host
  // keeps only the message of a usage that throws. A client the gateway
  // won't answer is no verdict on the key.
  site(t, { ["/v1/dashboard/billing/usage"]: say({ error: { message: "无效的令牌" } }, { status: 401 }) })
  const refused = await usage(async () => ({ type: "api", key: "sk-test" }))
  assert.equal(refused.signIn, "expired")
  assert.equal(refused.windows.length, 0)

  site(t, { ["/v1/dashboard/billing/usage"]: say({ error: { message: "unauthorized client detected" }, type: "unauthorized_client_error" }, { status: 401 }) })
  const client = await usage(async () => ({ type: "api", key: "sk-test" }))
  assert.equal("signIn" in client, false)
  assert.match(client.error, /rejected the client/)
})

test("sign-in in auto mode takes the account's magpie key, and makes one only when there is none", async (t) => {
  const inputs = { username: " me@example.com ", password: PASSWORD, keyMode: "auto" }
  const { calls } = site(t, {
    [LOGIN]: loginSays(LOGIN_OK),
    [`GET ${TOKENS}`]: say({
      success: true,
      data: {
        items: [
          { ...MAGPIE_TOKEN, id: 3, status: 2, key: "d".repeat(48) },
          { id: 9, name: "default", status: 1, key: "e".repeat(48), expired_time: -1 },
          MAGPIE_TOKEN,
        ],
        total: 3,
      },
    }),
    [MODELS]: say({ data: [] }),
  })
  const found = await _internal.authorizeAccount(inputs)
  assert.deepEqual(found, {
    type: "success",
    key: `sk-${KEY}`,
    metadata: { username: "me@example.com", password: PASSWORD, userId: "42" },
  })
  const list = calls.find((call) => call.path === TOKENS)
  assert.equal(list.url, "https://agentrouter.org/api/token/?p=1&size=100")
  assert.equal(list.headers.get("cookie"), "session=s3cr3t")
  assert.equal(list.headers.get("new-api-user"), "42")
  assert.equal(calls.filter((call) => call.path === TOKENS && call.method !== "GET").length, 0, "nothing is made")
  // The key is asked of the gateway as Codex, whom it answers.
  const asked = calls.find((call) => call.path === MODELS)
  assert.equal(asked.headers.get("authorization"), `Bearer sk-${KEY}`)
  assert.equal(asked.headers.get("user-agent"), _internal.CLIENTS.codex["user-agent"])
  assert.equal(calls.some((call) => call.path === "/api/user/token"), false, "the system access token is never reset")

  site(t, {
    [`GET ${TOKENS}`]: then(say({ success: true, data: { items: [] } }), say({ success: true, data: { items: [MAGPIE_TOKEN] } })),
    [`POST ${TOKENS}`]: say({ success: true, message: "", data: null }),
  })
  const made = await _internal.authorizeAccount(inputs)
  assert.equal(made.key, `sk-${KEY}`)
  const create = calls.find((call) => call.method === "POST" && call.path === TOKENS)
  assert.equal(create.url, "https://agentrouter.org/api/token/")
  assert.deepEqual(JSON.parse(create.body), {
    name: "magpie",
    expired_time: -1,
    unlimited_quota: true,
    remain_quota: 0,
    model_limits_enabled: false,
    model_limits: "",
    allow_ips: "",
  })
  assert.equal(create.headers.get("new-api-user"), "42")
})

test("nothing is made on the account while its keys can't be read", async (t) => {
  const { calls } = site(t, { [LOGIN]: loginSays(LOGIN_OK), [TOKENS]: page("<html>aliyun_waf_aa</html>") })
  const result = await _internal.authorizeAccount({ username: "me@example.com", password: PASSWORD, keyMode: "auto" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /没有拿到 API Key/)
  assert.match(result.error, /人机验证/)
  assert.equal(calls.filter((call) => call.method === "POST").length, 1, "the login alone")

  // A key the list masks is no key to save.
  site(t, { [TOKENS]: say({ success: true, data: [{ ...MAGPIE_TOKEN, key: "abcd******" }] }) })
  const masked = await _internal.authorizeAccount({ username: "me@example.com", password: PASSWORD, keyMode: "auto" })
  assert.equal(masked.type, "failed")
})

test("manual mode saves the key as typed and lists nothing", async (t) => {
  const { calls } = site(t, { [LOGIN]: loginSays(LOGIN_OK), [MODELS]: say({ data: [] }) })
  const typed = await _internal.authorizeAccount({ username: "me@example.com", password: PASSWORD, keyMode: "manual", apiKey: " sk-typed " })
  assert.equal(typed.type, "success")
  assert.equal(typed.key, "sk-typed")
  assert.equal(calls.some((call) => call.path === TOKENS), false)

  // Only the gateway's own refusal of the key fails the sign-in.
  site(t, { [MODELS]: say({ error: { message: "无效的令牌" } }, { status: 401 }) })
  const refused = await _internal.authorizeAccount({ username: "me@example.com", password: PASSWORD, keyMode: "manual", apiKey: "sk-typed" })
  assert.equal(refused.type, "failed")
  assert.match(refused.error, /API Key/)
  site(t, { [MODELS]: down })
  assert.equal((await _internal.authorizeAccount({ username: "me@example.com", password: PASSWORD, keyMode: "manual", apiKey: "sk-typed" })).type, "success")
})

test("a sign-in that can't sign in says why, without the password", async (t) => {
  const { calls } = site(t, {
    [LOGIN]: say({ success: false, message: `用户名或密码错误 ${PASSWORD}` }),
    [MODELS]: say({ data: [] }),
  })
  const inputs = { username: "me@example.com", password: PASSWORD, keyMode: "manual", apiKey: "sk-typed" }
  const refused = await _internal.authorizeAccount(inputs)
  assert.equal(refused.type, "failed")
  assert.match(refused.error, /登录失败.*密码/)
  assert.doesNotMatch(refused.error, /7f3a|sk-typed/)

  const before = calls.length
  for (const bad of [{ ...inputs, username: " " }, { ...inputs, password: "" }, { ...inputs, apiKey: " " }]) {
    const invalid = await _internal.authorizeAccount(bad)
    assert.equal(invalid.type, "failed")
    assert.ok(invalid.error)
  }
  assert.equal(calls.length, before, "nothing is asked of the site for an empty answer")
})

test("a magpie key is the enabled, unexpired one named for the plugin", () => {
  const now = 1_000_000
  const items = [
    { id: 7, name: "magpie", status: 1, key: "a", expired_time: -1 },
    { id: 8, name: "magpie ", status: 1, key: "b", expired_time: 0 },
    { id: 9, name: "magpie", status: 2, key: "c", expired_time: -1 },
    { id: 10, name: "magpie", status: 1, key: "d", expired_time: now - 1 },
    { id: 11, name: "other", status: 1, key: "e", expired_time: -1 },
  ]
  assert.equal(_internal.magpieToken(items, now).id, 8)
  assert.equal(_internal.magpieToken([]), null)
  assert.equal(_internal.tokenKey(MAGPIE_TOKEN), `sk-${KEY}`)
  assert.equal(_internal.tokenKey({ ...MAGPIE_TOKEN, key: `sk-${KEY}` }), `sk-${KEY}`)
  for (const key of ["", "short", "abcd******", `${KEY.slice(0, 20)}…`]) assert.equal(_internal.tokenKey({ key }), "")
})

test("magpie asks the account's questions in order, and the API Key only of manual mode", async () => {
  // magpie's own reading of a prompt's when and of what it asks next, as its
  // host.js has them (applies, nextPrompt). A when without op "eq" asks of
  // every answer but the value.
  const applies = (prompt, inputs) => {
    if (prompt.when) {
      const v = inputs[prompt.when.key]
      if (v === undefined) return false
      const eq = v === prompt.when.value
      if (prompt.when.op === "eq" ? !eq : eq) return false
    }
    return true
  }
  const next = (inputs) => _internal.ACCOUNT_PROMPTS.find((p) => !(p.key in inputs) && applies(p, inputs))?.key ?? null

  const had = { username: "me", password: PASSWORD }
  assert.equal(next({}), "username")
  assert.equal(next({ username: "me" }), "password")
  assert.equal(next(had), "keyMode")
  // Auto: nothing more is asked, so no key is typed in that would go nowhere.
  assert.equal(next({ ...had, keyMode: "auto" }), null)
  assert.equal(next({ ...had, keyMode: "manual" }), "apiKey")
  assert.equal(next({ ...had, keyMode: "manual", apiKey: "sk-1" }), null)

  // The plugin reads that when the same way.
  const [username, password, keyMode, apiKey] = _internal.ACCOUNT_PROMPTS
  assert.equal(_internal.applies(apiKey, { keyMode: "manual" }), true)
  assert.equal(_internal.applies(apiKey, { keyMode: "auto" }), false)
  assert.equal(_internal.applies(apiKey, {}), false)
  assert.ok([username, password, keyMode, apiKey].every((p) => typeof p.key === "string" && typeof p.message === "string"))
  assert.ok(keyMode.options.some((o) => o.value === "auto") && keyMode.options.some((o) => o.value === "manual"))
})

test("two sign-ins of one site user are one account to magpie, whatever key each holds", async () => {
  const { same } = await plugin()
  const one = { type: "api", key: "sk-one", metadata: { userId: "42" } }
  const again = { type: "api", key: "sk-two", metadata: { username: "me", password: PASSWORD, userId: "42" } }
  const other = { type: "api", key: "sk-three", metadata: { userId: "43" } }
  const bare = { type: "api", key: "sk-four" }
  assert.equal(same(one, again), true)
  assert.equal(same(one, other), false)
  // No site user on both sides: magpie's own rules decide.
  assert.equal(same(one, bare), undefined)
  assert.equal(same(bare, bare), undefined)
  assert.equal(same(undefined, one), undefined)
})

test("sign-in keeps the session it made, so the balance read after it is no second login", async (t) => {
  const { calls } = site(t, {
    [LOGIN]: loginSays(LOGIN_OK),
    [MODELS]: say({ data: [] }),
    [SELF]: say({ success: true, data: SELF_OK }),
    [STATUS]: say({ success: true, data: { quota_per_unit: 500000 } }),
  })
  const signed = await _internal.authorizeAccount({ username: "me@example.com", password: PASSWORD, keyMode: "manual", apiKey: "sk-typed" })
  assert.equal(signed.type, "success")
  const { usage } = await plugin()
  assert.equal((await usage(async () => ({ type: "api", key: signed.key, metadata: signed.metadata }))).balance, "$25.00")
  assert.equal(count(calls, LOGIN), 1)
})

test("a key is made only for a said auto", async (t) => {
  const { calls } = site(t, {})
  for (const keyMode of [undefined, "", "AUTO", "yes"]) {
    const result = await _internal.authorizeAccount({ username: "me@example.com", password: PASSWORD, keyMode })
    assert.equal(result.type, "failed")
    assert.match(result.error, /自动获取，还是手动填写/)
  }
  assert.equal(calls.length, 0, "not even the login")
})

test("the whole key list is read before a key is made", async (t) => {
  const filler = (from) =>
    Array.from({ length: 100 }, (_, i) => ({ id: from + i, name: `t${i}`, status: 1, key: "f".repeat(48), expired_time: -1 }))
  const { calls } = site(t, {
    [LOGIN]: loginSays(LOGIN_OK),
    [`GET ${TOKENS}`]: then(
      say({ success: true, data: { items: filler(1), total: 150 } }),
      say({ success: true, data: { items: [...filler(101), MAGPIE_TOKEN], total: 150 } }),
    ),
    [MODELS]: say({ data: [] }),
  })
  const signed = await _internal.authorizeAccount({ username: "me@example.com", password: PASSWORD, keyMode: "auto" })
  assert.equal(signed.key, `sk-${KEY}`)
  assert.deepEqual(
    calls.filter((call) => call.path === TOKENS).map((call) => call.url.slice(call.url.indexOf("?"))),
    ["?p=1&size=100", "?p=2&size=100"],
  )
  assert.equal(calls.some((call) => call.method === "POST" && call.path === TOKENS), false, "the key was on the second page")
})

test("every request of the site account goes to the site's own address", async (t) => {
  const { calls } = site(t, {
    [LOGIN]: loginSays(LOGIN_OK),
    [`GET ${TOKENS}`]: say({ success: true, data: { items: [MAGPIE_TOKEN], total: 1 } }),
    [MODELS]: say({ data: [] }),
    [SELF]: say({ success: true, data: SELF_OK }),
    [STATUS]: say({ success: true, data: { quota_per_unit: 500000 } }),
  })
  assert.equal(
    (await _internal.authorizeAccount({ username: "me@example.com", password: PASSWORD, keyMode: "auto" })).type,
    "success",
  )
  assert.equal((await (await plugin()).checkin(async () => ACCOUNT)).outcome, "claimed")
  assert.ok(calls.length >= 6)
  for (const call of calls) {
    assert.ok(call.url === `${_internal.BASE}/models` || call.url.startsWith(`${_internal.ORIGIN}/api/`), call.url)
    assert.equal(call.init.redirect, "error", call.url)
  }
  assert.equal(calls.some((call) => call.path === "/api/user/checkin" || call.path === "/api/user/token"), false)
})

test("a redirect is not followed: the password is not carried on to it", async (t) => {
  let arrived = 0
  const elsewhere = http.createServer((_request, response) => {
    arrived++
    response.end("{}")
  })
  const redirecting = http.createServer((_request, response) => {
    response.writeHead(307, { location: `http://127.0.0.1:${elsewhere.address().port}/api/user/login` })
    response.end()
  })
  await new Promise((resolve) => elsewhere.listen(0, "127.0.0.1", resolve))
  await new Promise((resolve) => redirecting.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    redirecting.close()
    elsewhere.close()
  })

  // The site's own fetch, not the stub.
  const result = await _internal.siteRequest(`http://127.0.0.1:${redirecting.address().port}/api/user/login`, {
    method: "POST",
    body: JSON.stringify({ username: "me", password: PASSWORD }),
  })
  assert.equal(result.ok, false)
  assert.equal(arrived, 0, "a 307 would have sent the password on")
})

test("a request the caller gave up on is cancelled, not a failure of the site", async (t) => {
  site(t, { [LOGIN]: () => {
    throw new DOMException("aborted", "AbortError")
  } })
  const stopped = AbortSignal.abort()
  const result = await _internal.siteRequest(`${_internal.ORIGIN}/api/user/login`, { signal: stopped })
  assert.equal(result.why, "cancelled")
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
