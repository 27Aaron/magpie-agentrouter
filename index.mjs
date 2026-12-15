// AgentRouter (https://agentrouter.org) for OpenCode and magpie.
//
// Verified against the live gateway:
//   gpt-* completes on POST /v1/responses, not /v1/messages or /v1/chat/completions.
//   The gateway rejects curl's User-Agent. Two of its own clients are accepted:
//   codex_cli_rs/0.101.0 on /v1/responses, and claude-cli/2.1.0 on /v1/messages.
//   GET /v1/dashboard/billing/usage answers an API key with total_usage in cents.
//   hard_limit_usd of 100000000 is New API's unlimited sentinel, not a balance.
//   /api/user/* answers 401 to an sk- key: those routes take the site session.
//
// Verified against the site's own front end (its bundle) and its unauthenticated
// replies:
//   POST /api/user/login {username, password} sets the session cookie and
//   answers data.id and data.checked_in. That login is the daily check-in: the
//   site grants the day's credit at sign-in and has no check-in route, so
//   /api/user/checkin falls through to the admin route /api/user/:id.
//   GET /api/user/self takes Cookie + New-Api-User and answers the account's quota.
//   GET /api/token/?p=1&size=N lists the model keys; POST /api/token/ makes one.
//   GET /api/user/token resets the account's system access token: never called.
//   A request the WAF challenges gets an HTML page, as HTTP 200.
//
// Against magpie's host (yetone/magpie, internal/plugin/host.js):
//   A prompt's when asks for its value only with op "eq"; without one it
//   asks of every answer but that value.
//   usage says what a read means for the sign-in by answering signIn: the
//   host keeps only the message of a usage that throws.
//   checkin may throw or answer it, and captcha stands for the day.
//
// Only AgentRouterPlugin is a plugin. Helpers live on _internal because
// magpie calls every function this module exports.

const PROVIDER = "agentrouter"
const BASE = "https://agentrouter.org/v1"
const ORIGIN = "https://agentrouter.org"

// New API writes this exact number when a token has no quota cap.
const UNLIMITED_USD = 100000000

// Quota units per dollar, New API's default. /api/status says the site's own.
const QUOTA_PER_UNIT = 500000
const ACCOUNT_TIMEOUT_MS = 20_000

// The model key this plugin makes for an account is its own, named, so the
// user can tell it from the keys they made by hand and revoke it alone.
const TOKEN_NAME = "magpie"
// How much of the account's key list is read before one is made for it.
const TOKEN_PAGE_SIZE = 100
const TOKEN_PAGES = 10
const TOKEN_BODY = {
  name: TOKEN_NAME,
  expired_time: -1,
  unlimited_quota: true,
  remain_quota: 0,
  model_limits_enabled: false,
  model_limits: "",
  allow_ips: "",
}

// What the site's own pages are asked with: Chrome's, as Chrome sends it on
// a Mac. Chrome writes only the major version of itself, and freezes the
// rest (0.0.0) and the system (Intel Mac OS X 10_15_7, on Apple Silicon and
// every macOS too). 158 is the Chrome of December 2026; a WAF scores what
// does not look like a browser. This is the header alone: the connection is
// still the runtime's.
const SITE_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"

// What a challenged request gets back: an HTML page, often as HTTP 200.
const WAF_PAGE = /aliyun|acw_sc|awsc|nocaptcha|slide|captcha|滑动验证|人机验证/i
const TURNSTILE = /turnstile|captcha|验证码|人机验证/i
// The site answers a login it is throttling like one whose password is wrong:
// HTTP 200, success false. Only the words tell them apart.
const THROTTLING = /\brate\b|too many|频繁|次数过多|限流/i

// Why a request to the site's own API did not answer. Each is the account's
// to fix, the site's moment, or a challenge left to the user: the callers
// sort them, and never quote the site's own words, which may echo a secret.
const WHY = {
  refused: "站点拒绝了账号或密码：密码有误，或账号被封禁",
  identity: "这组账号密码登录的不是登录时保存的那个账号",
  verification: "站点要求二次验证，插件不会代为完成",
  captcha: "站点要求人机验证，插件不绕过",
  html: "站点返回了网页，而不是接口数据",
  invalid: "站点返回的内容无法确认",
  denied: "站点没有接受这次请求",
  rejected: "站点没有认可登录会话",
  rate: "站点限制了请求频率",
  upstream: "站点暂时不可用",
  network: "网络请求失败",
  timeout: "请求超时",
  cancelled: "操作已取消",
  missing: `账号下没有找到名为 ${TOKEN_NAME} 的可用令牌`,
}
const why = (code) => WHY[code] || "站点响应异常"

const CLIENTS = {
  codex: { "user-agent": "codex_cli_rs/0.101.0" },
  claude: { "user-agent": "claude-cli/2.1.0 (external, cli)" },
}

const API = {
  responses: { npm: "@ai-sdk/openai", api: BASE },
  anthropic: { npm: "@ai-sdk/anthropic", api: BASE },
  gemini: { npm: "@ai-sdk/google", api: BASE },
  chat: { npm: "@ai-sdk/openai-compatible", api: BASE },
}

const CONTENT_BLOCKED = /"code"\s*:\s*"content-blocked"/i
const TOKEN_RATE_LIMIT = /exceeded\s+token\s+rate\s+limit/i
const QUOTA_EXHAUSTED = /insufficient_quota|exceeded your current quota|额度不足|余额不足/i

function chooseApi(id, types) {
  const list = Array.isArray(types) ? types : []
  const has = (type) => list.includes(type)
  if (typeof id !== "string" || id.length === 0) return "chat"
  if (id.startsWith("gpt-")) return "responses"
  if (id.startsWith("claude") && (list.length === 0 || has("anthropic"))) return "anthropic"
  if (has("anthropic") && !has("openai")) return "anthropic"
  if (has("gemini") && !has("openai") && !has("anthropic")) return "gemini"
  return "chat"
}

function modelEntry(id, types, previous) {
  const kind = chooseApi(id, types)
  const spec = API[kind]
  const prior = previous && typeof previous === "object" ? previous : {}
  return {
    ...prior,
    id,
    name: prior.name || id,
    tool_call: prior.tool_call ?? !/embed/i.test(id),
    reasoning: kind === "responses" ? true : prior.reasoning === true,
    provider: { npm: spec.npm, api: spec.api },
  }
}

// An empty list, not the models.dev catalog magpie passes in. Returning that
// catalog, or a copy of it, puts retired models back on the provider.
function emptyModels() {
  return {}
}

function fellBack(models = {}) {
  const list = { ...models }
  list[Symbol.for("magpie.fellBack")] = true
  return list
}

function requestURL(input) {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  if (input && typeof input.url === "string") return input.url
  return ""
}

// Responses and the OpenAI-compatible routes identify as Codex.
// Anthropic /v1/messages identifies as Claude Code. Anything else
// (model list, billing) stays on Codex, which the gateway also accepts there.
function clientFor(input) {
  return /\/messages(?:[/?#]|$)/.test(requestURL(input)) ? "claude" : "codex"
}

function applyHeaders(initHeaders, key, client = "codex") {
  const headers = new Headers(initHeaders || undefined)
  const ua = CLIENTS[client]?.["user-agent"] || CLIENTS.codex["user-agent"]
  headers.set("user-agent", ua)
  if (key) headers.set("authorization", `Bearer ${key}`)
  if (!headers.has("accept")) headers.set("accept", "application/json")
  return headers
}

function messageOf(body) {
  if (!body || typeof body !== "object") return ""
  if (typeof body.message === "string" && body.message && body.message !== "UNAUTHENTICATED") return body.message
  const error = body.error
  if (typeof error === "string") return error
  if (error && typeof error.message === "string") return error.message
  return ""
}

function isClientRejection(body) {
  if (!body || typeof body !== "object") return false
  const type = `${body.type || ""} ${body.error?.type || ""}`
  if (type.includes("unauthorized_client")) return true
  return /unauthorized client/i.test(messageOf(body))
}

function authFailure(status, body) {
  if (isClientRejection(body)) {
    const detail = messageOf(body)
    return new Error(detail ? `AgentRouter rejected the client: ${detail}` : "AgentRouter rejected the client")
  }
  if (status === 401 || status === 403) {
    const error = new Error(messageOf(body) || `AgentRouter rejected the API key (${status})`)
    error.signIn = "expired"
    return error
  }
  return null
}

function endpointTypes(model, pricingRow) {
  if (Array.isArray(model?.supported_endpoint_types) && model.supported_endpoint_types.length > 0) {
    return model.supported_endpoint_types
  }
  if (Array.isArray(pricingRow?.supported_endpoint_types)) return pricingRow.supported_endpoint_types
  return []
}

function parseCatalog(modelsBody, pricingBody, previous) {
  const rows = modelsBody?.data
  if (!Array.isArray(rows)) return null
  const pricing = new Map()
  if (Array.isArray(pricingBody?.data)) {
    for (const row of pricingBody.data) {
      if (row && typeof row.model_name === "string") pricing.set(row.model_name, row)
    }
  }
  const models = {}
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || row.id.length === 0) continue
    models[row.id] = modelEntry(row.id, endpointTypes(row, pricing.get(row.id)), previous?.[row.id])
  }
  return models
}

async function readJson(response) {
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}

// total_usage follows OpenAI's dashboard endpoint: cents, not dollars.
// A hard limit of 100000000 is the unlimited-token sentinel, not a balance.
function billingReport(usageBody, subscriptionBody) {
  const raw = usageBody?.total_usage
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null
  const spent = raw / 100
  const limit = subscriptionBody?.hard_limit_usd
  const unlimited = typeof limit !== "number" || !Number.isFinite(limit) || limit >= UNLIMITED_USD
  if (unlimited) {
    return {
      plan: "API key",
      balance: "不限额",
      windows: [
        {
          name: "Spend",
          amount: round4(spent),
          unit: "usd",
          display: `累计消耗 $${spent.toFixed(4)}；令牌未设上限，接口不返回剩余额度`,
        },
      ],
    }
  }
  const left = Math.max(0, limit - spent)
  const usedPct = limit > 0 ? Math.min(100, (spent / limit) * 100) : 0
  return {
    plan: "API key",
    balance: `$${left.toFixed(2)}`,
    windows: [
      {
        name: "Usage",
        used: Math.round(usedPct * 10) / 10,
        amount: round4(spent),
        limit: round4(limit),
        unit: "usd",
        display: `已用 $${spent.toFixed(4)} / 总额 $${limit.toFixed(4)}`,
      },
    ],
  }
}

function refusalNote() {
  return "AgentRouter 拒绝了这段请求内容：被拒的是文字本身，不是密钥或服务状态。等待或原样重发都不会通过，请改写被拒的部分。"
}

function rateLimitNote() {
  return "AgentRouter 的每分钟 token 上限被触发了。这是短时速率，不是密钥失效。等大约一分钟后再试；马上重发会继续顶在同一个计数上。"
}

function jsonError(res, code, message, type) {
  const headers = new Headers(res.headers)
  headers.set("content-type", "application/json")
  if (res.status === 429 && !headers.has("retry-after")) headers.set("retry-after", "60")
  return new Response(JSON.stringify({ error: { code, message, type } }), {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

// A 400 from the content filter must not look like a rate limit: magpie
// retries and fails over when the body mentions one. A token-rate 429 keeps
// its status and gains Retry-After, because the gateway sends none.
// Quota-exhausted 429s are left alone so magpie can fail over.
async function explainResponse(res) {
  if (!res || (res.status !== 400 && res.status !== 429)) return res
  let text = ""
  try {
    text = await res.clone().text()
  } catch {
    return res
  }
  if (res.status === 400 && CONTENT_BLOCKED.test(text)) {
    return jsonError(res, "content-blocked", refusalNote(), "agent_router_content_blocked")
  }
  if (res.status !== 429 || QUOTA_EXHAUSTED.test(text)) return res
  if (TOKEN_RATE_LIMIT.test(text)) {
    return jsonError(res, "token_rate_limit", rateLimitNote(), "agent_router_token_rate_limit")
  }
  if (res.headers.get("retry-after")) return res
  const headers = new Headers(res.headers)
  headers.set("retry-after", "60")
  return new Response(await res.clone().arrayBuffer(), {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

async function signedGet(url, key) {
  const response = await fetch(url, { headers: applyHeaders(undefined, key, "codex") })
  const body = await readJson(response)
  return { response, body }
}

// ---- site account ----------------------------------------------------------

// A sign-in's answers sit under metadata (magpie) or on the record itself
// (OpenCode).
function field(auth, name) {
  const flat = auth?.[name]
  if (typeof flat === "string" && flat.trim()) return flat
  const nested = auth?.metadata?.[name]
  return typeof nested === "string" ? nested : ""
}

// The account behind a sign-in, when it has one: null for an API key alone.
function accountOf(auth) {
  const username = field(auth, "username").trim()
  const password = field(auth, "password")
  if (!username || !password) return null
  return { username, password, userId: field(auth, "userId").trim() }
}

function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  if (!signal || typeof AbortSignal.any !== "function") return timeout
  return AbortSignal.any([signal, timeout])
}

function cookieOf(headers) {
  const raw = typeof headers?.getSetCookie === "function" ? headers.getSetCookie() : headers?.get("set-cookie")
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  const pairs = []
  for (const line of list) {
    for (const part of String(line).split(/,(?=\s*[^;,\s]+=)/)) {
      const pair = part.split(";", 1)[0].trim()
      if (pair && !pairs.includes(pair)) pairs.push(pair)
    }
  }
  return pairs.join("; ")
}

// One request to the site's own API. Answers { ok, data, cookie } or
// { ok: false, why }.
// A redirect is an error, not followed: a 307 would carry the password on to
// wherever it points.
async function siteRequest(url, { method = "GET", body, cookie, userId, signal } = {}) {
  const headers = { "user-agent": SITE_AGENT, accept: "application/json" }
  if (body !== undefined) headers["content-type"] = "application/json"
  if (cookie) headers.cookie = cookie
  if (userId) headers["new-api-user"] = userId
  let response
  let text
  try {
    response = await fetch(url, { method, headers, body, redirect: "error", signal: withTimeout(signal, ACCOUNT_TIMEOUT_MS) })
    text = await response.text()
  } catch (error) {
    // AbortSignal.timeout refuses fetch with a TimeoutError, a caller's own
    // signal with whatever it was aborted with.
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError"
    return { ok: false, why: signal?.aborted ? "cancelled" : timedOut ? "timeout" : "network" }
  }
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  if (!json || typeof json !== "object") {
    if (/^\s*</.test(text)) return { ok: false, why: WAF_PAGE.test(text) ? "captcha" : "html", status: response.status }
    return { ok: false, why: "invalid", status: response.status }
  }
  if (response.status === 429) return { ok: false, why: "rate", status: 429 }
  if (response.status >= 500) return { ok: false, why: "upstream", status: response.status }
  if (json.success !== true) {
    const said = messageOf(json)
    if (TURNSTILE.test(said)) return { ok: false, why: "captcha", status: response.status }
    const reason = response.status === 401 || response.status === 403 ? "rejected" : "denied"
    // said is for the callers to sort by, and never leaves this module: the
    // site's words may hold what was sent to it.
    return { ok: false, why: reason, status: response.status, said }
  }
  if (!response.ok) return { ok: false, why: "upstream", status: response.status }
  return { ok: true, data: json.data ?? null, cookie: cookieOf(response.headers) }
}

function siteId(data) {
  return /^[1-9][0-9]*$/.test(String(data?.id ?? "")) ? String(data.id) : ""
}

// Each account's last login's session, in memory only, by the account's
// username. It is what reads the balance, so a usage read is no login (and
// so no check-in) of its own: the site limits logins, upstream to 20 in 20
// minutes.
// One slot for every account would not do: each read of a second account
// signed in again and put the first's session out.
const sessions = new Map()
const SESSIONS_MOST = 32
let quotaPerUnit = 0

function remember(made) {
  // An account is one entry; the bound is for a username that kept changing.
  if (sessions.size >= SESSIONS_MOST && !sessions.has(made.username)) sessions.delete(sessions.keys().next().value)
  sessions.set(made.username, made)
}

// Drops a session only where it is the one still held: a read that began
// with an older one must not drop one made meanwhile.
function forget(made) {
  if (sessions.get(made.username) === made) sessions.delete(made.username)
}

// The login is the check-in, so it is a fresh one every time it is made: a
// session kept from an earlier login reads the balance but grants nothing.
async function siteLogin(account, signal) {
  const result = await siteRequest(`${ORIGIN}/api/user/login?turnstile=`, {
    method: "POST",
    body: JSON.stringify({ username: account.username, password: account.password }),
    signal,
  })
  if (!result.ok) {
    // A request the login route won't take is the credentials': the password
    // was sent, and the site answered with something else than the account.
    const failed = result.why === "denied" ? { ok: false, why: THROTTLING.test(result.said) ? "rate" : "refused" } : result
    // A session still held for an account whose password was just refused
    // would read a clean balance next, and that read un-marks the sign-in.
    if (failed.why === "refused" || failed.why === "identity") sessions.delete(account.username)
    return failed
  }
  const data = result.data
  const id = siteId(data)
  if (!id) return { ok: false, why: data?.require_2fa === true ? "verification" : "invalid" }
  if (account.userId && account.userId !== id) {
    sessions.delete(account.username)
    return { ok: false, why: "identity" }
  }
  if (!result.cookie) return { ok: false, why: "invalid" }
  return {
    ok: true,
    session: { username: account.username, userId: id, cookie: result.cookie },
    checkedIn: typeof data.checked_in === "boolean" ? data.checked_in : null,
  }
}

async function readQuotaPerUnit(signal) {
  const status = await siteRequest(`${ORIGIN}/api/status`, { signal })
  const rate = Number(status.data?.quota_per_unit)
  return status.ok && Number.isFinite(rate) && rate > 0 ? rate : 0
}

// The account's own record, from /api/user/self.
async function readAccount(account, signal, again = true) {
  let held = sessions.get(account.username)
  if (!held) {
    const login = await siteLogin(account, signal)
    if (!login.ok) return login
    held = login.session
    remember(held)
  }
  // Asked with the session this read made or found, and the answer is held
  // against that same one: never against what the module holds, which a
  // read of another account may have replaced while this one waited. Read
  // that way, two accounts read at once each took the other's answer for
  // another account's, and said their sign-in expired.
  const self = await siteRequest(`${ORIGIN}/api/user/self`, { cookie: held.cookie, userId: held.userId, signal })
  if (self.ok) {
    // A reply without the account's id says nothing about the session.
    const id = siteId(self.data)
    if (!id) return { ok: false, why: "invalid" }
    if (id === held.userId) {
      if (!quotaPerUnit) quotaPerUnit = await readQuotaPerUnit(signal)
      return self
    }
    // Another account answered: this is not the session that was made.
    forget(held)
    return { ok: false, why: "identity" }
  }
  // Only a session the site disowned is dropped and made again, once: one it
  // could not answer for (the site's moment) may still be good, and a login
  // is not free.
  if (self.why !== "rejected" || !again) return self
  forget(held)
  return readAccount(account, signal, false)
}

// quota is what is left and used_quota what was spent, both in quota units.
// Only /api/user/self is read for them: the login reply carries the same
// fields as zeros.
function accountReport(data, rate) {
  const number = (value) => (typeof value === "number" || (typeof value === "string" && value.trim() !== "") ? Number(value) : NaN)
  const quota = number(data?.quota)
  const used = number(data?.used_quota)
  if (!Number.isFinite(quota) || !Number.isFinite(used) || quota < 0 || used < 0) return null
  const unit = rate > 0 ? rate : QUOTA_PER_UNIT
  const left = quota / unit
  const spent = used / unit
  const total = left + spent
  const usedPct = total > 0 ? (spent / total) * 100 : 0
  const name = typeof data?.username === "string" && data.username ? data.username : String(data?.display_name ?? "")
  return {
    plan: "站点账号",
    ...(name ? { user: name } : {}),
    balance: `$${left.toFixed(2)}`,
    windows: [
      {
        // The host's window counts amount as what was used of limit, and
        // adds accounts up from it: the left balance belongs to balance,
        // not here, or a full account's total reads as 99.9% used.
        name: "Usage",
        used: Math.round(usedPct * 10) / 10,
        amount: round4(spent),
        limit: round4(total),
        unit: "usd",
        display: `已用 $${spent.toFixed(4)} / 累计获得 $${total.toFixed(4)}`,
      },
    ],
  }
}

// The list carries each key whole, and without the sk- the site shows it with.
// A key with a mask in it is not one to use.
function tokenKey(token) {
  const raw = typeof token?.key === "string" ? token.key.trim() : ""
  if (raw.length < 16 || /[*…]/.test(raw)) return ""
  return raw.startsWith("sk-") ? raw : `sk-${raw}`
}

function magpieToken(items, now = Math.floor(Date.now() / 1000)) {
  const mine = items.filter((item) => {
    if (!item || typeof item !== "object" || Number(item.status) !== 1) return false
    if (String(item.name ?? "").trim() !== TOKEN_NAME) return false
    const expires = Number(item.expired_time)
    return expires === -1 || expires === 0 || expires > now
  })
  mine.sort((a, b) => Number(b.id) - Number(a.id))
  return mine[0] ?? null
}

// The account's model key: the one named for this plugin, made if the account
// has none. The list is read whole first, and nothing is made unless it was:
// a key on a later page would leave the account two, and a list that failed
// says nothing about what the account has.
async function modelKey(cookie, userId, signal) {
  const items = []
  for (let page = 1; page <= TOKEN_PAGES; page++) {
    const result = await siteRequest(`${ORIGIN}/api/token/?p=${page}&size=${TOKEN_PAGE_SIZE}`, { cookie, userId, signal })
    if (!result.ok) return result
    const rows = Array.isArray(result.data) ? result.data : result.data?.items
    if (!Array.isArray(rows)) return { ok: false, why: "invalid" }
    items.push(...rows)
    const total = Array.isArray(result.data) ? items.length : Number(result.data?.total)
    if (rows.length === 0 || !Number.isFinite(total) || items.length >= total) break
  }
  let token = magpieToken(items)
  if (!token) {
    const made = await siteRequest(`${ORIGIN}/api/token/`, {
      method: "POST",
      body: JSON.stringify(TOKEN_BODY),
      cookie,
      userId,
      signal,
    })
    if (!made.ok) return made
    const after = await siteRequest(`${ORIGIN}/api/token/?p=1&size=${TOKEN_PAGE_SIZE}`, { cookie, userId, signal })
    if (!after.ok) return after
    const rows = Array.isArray(after.data) ? after.data : after.data?.items
    token = Array.isArray(rows) ? magpieToken(rows) : null
  }
  const key = tokenKey(token)
  return key ? { ok: true, key } : { ok: false, why: "missing" }
}

// Only the gateway's own refusal of the key counts here. A list it cannot
// fetch says nothing about the key, and the API Key method verifies nothing.
async function keyRefused(key, signal) {
  try {
    const response = await fetch(`${BASE}/models`, {
      headers: applyHeaders(undefined, key, "codex"),
      redirect: "error",
      signal: withTimeout(signal, ACCOUNT_TIMEOUT_MS),
    })
    return authFailure(response.status, await readJson(response))?.signIn === "expired"
  } catch {
    return false
  }
}

const ACCOUNT_PROMPTS = [
  {
    type: "text",
    key: "username",
    message: "AgentRouter 账号（邮箱或用户名）",
    placeholder: "name@example.com",
    validate: (value) => (typeof value === "string" && value.trim() && value.length <= 255 ? undefined : "请输入 AgentRouter 账号"),
  },
  {
    type: "password",
    key: "password",
    message: "AgentRouter 密码（用于登录签到）",
    validate: (value) => (typeof value === "string" && value ? undefined : "请输入 AgentRouter 密码"),
  },
  {
    type: "select",
    key: "keyMode",
    message: "模型 API Key 从哪里来",
    options: [
      { value: "auto", label: `自动获取：用账号下名为 ${TOKEN_NAME} 的令牌，没有就创建一个` },
      { value: "manual", label: "手动填写：粘贴站点「令牌」页的 API Key" },
    ],
  },
  {
    type: "password",
    key: "apiKey",
    // op "eq", or magpie reads a when as "when it is anything else".
    when: { key: "keyMode", value: "manual", op: "eq" },
    message: "API Key",
    placeholder: "sk-…",
    validate: (value) => (typeof value === "string" && value.trim() ? undefined : "请输入 API Key，或改选自动获取"),
  },
]

// Whether magpie asks a prompt for the answers so far, as its own applies
// reads a when: with op "eq" when the answer is the value, else when it is not.
function applies(prompt, inputs) {
  if (!prompt.when) return true
  const value = inputs?.[prompt.when.key]
  if (value === undefined) return false
  const eq = value === prompt.when.value
  return prompt.when.op === "eq" ? eq : !eq
}

// magpie keeps what this returns and nothing else that was typed, so the
// account goes in metadata: check-in and balance sign in with it again.
// A failure says why under both names: magpie reads error.
const signInFailed = (error) => ({ type: "failed", error, message: error })

async function authorizeAccount(inputs, { signal } = {}) {
  for (const prompt of ACCOUNT_PROMPTS) {
    const error = applies(prompt, inputs) ? prompt.validate?.(inputs?.[prompt.key]) : undefined
    if (error) return signInFailed(`AgentRouter：${error}`)
  }
  // Only a said "auto" makes a key on the account: an answer that isn't one
  // of the two is no choice, whatever asked it.
  const mode = inputs.keyMode
  if (mode !== "auto" && mode !== "manual") return signInFailed("AgentRouter：请选择 API Key 是自动获取，还是手动填写")
  const account = { username: inputs.username.trim(), password: inputs.password }
  const login = await siteLogin(account, signal)
  if (!login.ok) return signInFailed(`AgentRouter：登录失败（${why(login.why)}）`)
  // The session this made is kept: a balance read follows a sign-in, and
  // that read need not be a second login.
  remember(login.session)
  let key = mode === "manual" ? inputs.apiKey.trim() : ""
  if (!key) {
    const found = await modelKey(login.session.cookie, login.session.userId, signal)
    if (!found.ok) {
      return signInFailed(`AgentRouter：没有拿到 API Key（${why(found.why)}）。可重新登录并改选手动填写`)
    }
    key = found.key
  }
  if (await keyRefused(key, signal)) return signInFailed("AgentRouter：站点拒绝了这把 API Key，请核对后重试")
  return {
    type: "success",
    key,
    metadata: { username: account.username, password: account.password, userId: login.session.userId },
  }
}

function checkinResult(login) {
  if (login.ok) {
    if (login.checkedIn === true) return { outcome: "claimed", message: "AgentRouter：签到成功，新增额度已到账" }
    if (login.checkedIn === false) return { outcome: "done", message: "AgentRouter：今天已经签到过了" }
    return { outcome: "failed", message: "AgentRouter：已登录，但站点没有返回签到标记，无法确认额度发放" }
  }
  if (login.why === "captcha") {
    return {
      outcome: "captcha",
      message: "AgentRouter：站点要求人机验证，插件不绕过。先在浏览器打开 agentrouter.org 通过验证，再点「立即签到」",
    }
  }
  if (login.why === "verification") return { outcome: "ineligible", message: `AgentRouter：无法签到（${why(login.why)}）` }
  if (login.why === "refused" || login.why === "identity") {
    return { outcome: "ineligible", message: `AgentRouter：无法签到（${why(login.why)}）。请核对后重新登录`, signIn: "expired" }
  }
  // The site's or the network's moment: magpie asks again later that day.
  // Nothing is said of the sign-in, which this did not get far enough to know.
  return { outcome: "failed", message: `AgentRouter：签到没有完成（${why(login.why)}），稍后会再试` }
}

// A usage read says what it means for the sign-in by answering it: the host
// reads signIn off what usage answers, and keeps only the message of a usage
// that throws. A failure that never reached the account says nothing: a said
// "kept" there would un-mark a sign-in the site has refused.
function usageFailure(error, signIn) {
  return { error, windows: [], ...(signIn ? { signIn } : {}) }
}

async function usageOf(getAuth, _provider, options = {}) {
  const auth = await getAuth()
  const key = auth?.type === "api" && typeof auth.key === "string" ? auth.key : ""
  const account = accountOf(auth)
  if (account) return accountUsage(account, options?.signal)
  if (!key) return { windows: [] }
  try {
    const [usage, subscription] = await Promise.all([
      signedGet(`${BASE}/dashboard/billing/usage`, key),
      signedGet(`${BASE}/dashboard/billing/subscription`, key),
    ])
    const failure = authFailure(usage.response.status, usage.body)
    if (failure) return usageFailure(failure.message, failure.signIn)
    const report = billingReport(usage.body, subscription.response.ok ? subscription.body : null)
    if (!report) return usageFailure("AgentRouter：用量接口没有返回 total_usage")
    return report
  } catch (error) {
    return usageFailure(`AgentRouter：无法读取用量（${error?.message || error}）`)
  }
}

// An account reads its own balance, which a key's spend cannot say: an
// uncapped key answers that it has no limit.
async function accountUsage(account, signal) {
  const read = await readAccount(account, signal)
  if (!read.ok) {
    const expired = read.why === "refused" || read.why === "identity"
    return usageFailure(
      expired ? `AgentRouter：${why(read.why)}，请重新登录` : `AgentRouter：余额暂时读不到（${why(read.why)}），稍后会再读`,
      expired ? "expired" : "",
    )
  }
  return accountReport(read.data, quotaPerUnit) ?? usageFailure("AgentRouter：站点没有返回可用的余额字段")
}

async function checkinOf(getAuth) {
  const account = accountOf(await getAuth())
  if (!account) {
    return {
      outcome: "ineligible",
      message: "AgentRouter：API Key 不能签到。每日额度在站点账号登录时发放：请重新登录，并选择「邮箱 / 用户名 + 密码」",
    }
  }
  const login = await siteLogin(account)
  const result = checkinResult(login)
  // The balance is told beside the outcome: reports disagree on whether
  // checked_in says the credit was just granted, and this is what is held.
  if (!login.ok) return result
  remember(login.session)
  const read = await readAccount(account)
  const balance = read.ok ? accountReport(read.data, quotaPerUnit)?.balance : ""
  return balance ? { ...result, message: `${result.message}，余额 ${balance}` } : result
}

const _internal = {
  PROVIDER,
  BASE,
  ORIGIN,
  CLIENTS,
  API,
  ACCOUNT_PROMPTS,
  applies,
  chooseApi,
  clientFor,
  modelEntry,
  emptyModels,
  fellBack,
  applyHeaders,
  authFailure,
  parseCatalog,
  billingReport,
  explainResponse,
  accountOf,
  cookieOf,
  siteRequest,
  siteLogin,
  accountReport,
  tokenKey,
  magpieToken,
  authorizeAccount,
  checkinResult,
  // Drops what the module keeps between calls, for the tests.
  reset() {
    sessions.clear()
    quotaPerUnit = 0
  },
}

export { _internal }

export const AgentRouterPlugin = async () => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    const current = cfg.provider[PROVIDER] ?? {}
    // Replace whatever models.dev already put here. Those ids are not offered
    // until the account's model list is fetched.
    cfg.provider[PROVIDER] = {
      ...current,
      name: current.name || "AgentRouter",
      npm: API.responses.npm,
      api: BASE,
      models: {},
    }
  },

  auth: {
    provider: PROVIDER,
    // An API key alone calls models and reads its own spend. The site
    // account is what checks in and knows the balance, so it is its own way
    // in: magpie then asks these questions instead of a key.
    methods: [
      { type: "api", label: "API Key", placeholder: "sk-…" },
      {
        type: "api",
        label: "邮箱 / 用户名 + 密码（可签到）",
        prompts: ACCOUNT_PROMPTS,
        authorize: authorizeAccount,
      },
    ],
    // magpie's own hook, which OpenCode ignores: two sign-ins are one
    // account when the site gives them the same user, whatever key each
    // holds. Signed in to again with another key, the row is replaced, not
    // doubled.
    same(a, b) {
      const mine = field(a, "userId").trim()
      const theirs = field(b, "userId").trim()
      return mine && theirs ? mine === theirs : undefined
    },
    async loader(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== "api" || typeof auth.key !== "string" || auth.key.length === 0) return {}
      const key = auth.key
      return {
        baseURL: BASE,
        apiKey: key,
        headers: { "user-agent": CLIENTS.codex["user-agent"] },
        async fetch(input, init) {
          const response = await fetch(input, {
            ...init,
            headers: applyHeaders(init?.headers, key, clientFor(input)),
          })
          return explainResponse(response)
        },
      }
    },
    usage: usageOf,
    checkin: checkinOf,
  },

  provider: {
    id: PROVIDER,
    async models(_provider, { auth } = {}) {
      const key = auth?.type === "api" && typeof auth.key === "string" ? auth.key : ""
      if (!key) return emptyModels()
      let response
      try {
        response = await fetch(`${BASE}/models`, { headers: applyHeaders(undefined, key, "codex") })
      } catch {
        return fellBack()
      }
      const body = await readJson(response)
      const failure = authFailure(response.status, body)
      if (failure) throw failure
      if (!response.ok) return fellBack()
      let pricing = null
      try {
        const pricingResponse = await fetch(`${ORIGIN}/api/pricing`, {
          headers: { accept: "application/json", "user-agent": CLIENTS.codex["user-agent"] },
        })
        if (pricingResponse.ok) pricing = await readJson(pricingResponse)
      } catch {
        pricing = null
      }
      // No previous catalog: a models.dev model that the account cannot see
      // must not survive the refresh.
      const listed = parseCatalog(body, pricing, {})
      if (!listed || Object.keys(listed).length === 0) return fellBack()
      return listed
    },
  },
})
