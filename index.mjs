// AgentRouter (https://agentrouter.org) for OpenCode and magpie.
//
// Verified against the live gateway:
//   gpt-* completes on POST /v1/responses, not /v1/messages or /v1/chat/completions.
//   The gateway rejects curl's User-Agent. Two of its own clients are accepted:
//   codex_cli_rs/0.101.0 on /v1/responses, and claude-cli/2.1.0 on /v1/messages.
//   GET /v1/dashboard/billing/usage answers an API key with total_usage in cents.
//   hard_limit_usd of 100000000 is New API's unlimited sentinel, not a balance.
//   GET /api/user/checkin and /api/user/self reject an sk- key (access token required).
//
// Only AgentRouterPlugin is a plugin. Helpers live on _internal because
// magpie calls every function this module exports.

const PROVIDER = "agentrouter"
const BASE = "https://agentrouter.org/v1"
const ORIGIN = "https://agentrouter.org"

// New API writes this exact number when a token has no quota cap.
const UNLIMITED_USD = 100000000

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
        name: "Balance",
        used: Math.round(usedPct * 10) / 10,
        remaining: Math.round((100 - usedPct) * 10) / 10,
        amount: round4(spent),
        limit: round4(limit),
        unit: "usd",
        display: `剩余 $${left.toFixed(4)} / 总额 $${limit.toFixed(4)}`,
      },
    ],
  }
}

function checkinResult(status, body) {
  const data = body?.data
  if (body?.success === true && data && typeof data.checked_in === "boolean") {
    return data.checked_in
      ? { outcome: "claimed", message: "AgentRouter：签到成功，新增额度已到账" }
      : { outcome: "done", message: "AgentRouter：今日额度已经发过" }
  }
  const message = messageOf(body)
  if (/access token|无权进行此操作/.test(message) || status === 401 || status === 403) {
    return {
      outcome: "ineligible",
      message: "AgentRouter：模型 API Key 不能签到。每日额度记在站点登录上，/api/user/checkin 不接受 sk-。",
    }
  }
  return { outcome: "failed", message: `AgentRouter：签到失败（${message || status || "无响应"}）` }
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

async function usageOf(getAuth) {
  const auth = await getAuth()
  const key = auth?.type === "api" && typeof auth.key === "string" ? auth.key : ""
  if (!key) return { windows: [] }
  try {
    const [usage, subscription] = await Promise.all([
      signedGet(`${BASE}/dashboard/billing/usage`, key),
      signedGet(`${BASE}/dashboard/billing/subscription`, key),
    ])
    const failure = authFailure(usage.response.status, usage.body)
    if (failure) throw failure
    const report = billingReport(usage.body, subscription.response.ok ? subscription.body : null)
    if (!report) return { error: "AgentRouter：用量接口没有返回 total_usage", windows: [] }
    return report
  } catch (error) {
    if (error?.signIn) throw error
    return { error: `AgentRouter：无法读取用量（${error?.message || error}）`, windows: [] }
  }
}

async function checkinOf(getAuth) {
  const auth = await getAuth()
  const key = auth?.type === "api" && typeof auth.key === "string" ? auth.key : ""
  if (!key) return { outcome: "failed", message: "AgentRouter：尚未登录" }
  try {
    const { response, body } = await signedGet(`${ORIGIN}/api/user/checkin`, key)
    return checkinResult(response.status, body)
  } catch (error) {
    return { outcome: "failed", message: `AgentRouter：签到请求失败（${error?.message || error}）` }
  }
}

const _internal = {
  PROVIDER,
  BASE,
  ORIGIN,
  CLIENTS,
  API,
  chooseApi,
  clientFor,
  modelEntry,
  emptyModels,
  fellBack,
  applyHeaders,
  authFailure,
  parseCatalog,
  billingReport,
  checkinResult,
  explainResponse,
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
    methods: [{ type: "api", label: "API Key", placeholder: "sk-…" }],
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
