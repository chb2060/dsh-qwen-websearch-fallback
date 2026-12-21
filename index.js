/**
 * `dsh-qwen-websearch`
 *
 * A DeepSeek Harness `WebSearchProvider` backed by Qwen Token Plan's native web
 * search (Responses API + built-in `web_search` tool). Retrieval and
 * summarization run on prepaid Token Plan credits, with no DeepSeek per-search
 * fee, and the search call's own sources become the tool's citations.
 *
 * Plain JavaScript, no runtime imports, so it loads in any DSH profile.
 * When Qwen reports quota exhaustion, this local build falls back to another
 * registered DSH search provider (by default the official DeepSeek Search API).
 * Provider structure derived from umicorn07/dsh-web-search-qwen (MIT); the free
 * DuckDuckGo scrape was replaced with Qwen's native search because DuckDuckGo
 * now answers server-side scrapes with a bot-challenge page.
 */

export const name = 'web-search-qwen'

/** Required service injected from the DSH runtime. */
export const inject = ['web']

/** Stable provider id registered in `ctx.web`. */
export const PROVIDER_ID = 'qwen-token-plan'

const DEFAULT_API_KEY_ENV = 'QWEN_TOKEN_PLAN_API_KEY'
const DEFAULT_BASE_URL = 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
const DEFAULT_MODEL = 'qwen3.8-flash'
const DEFAULT_SYSTEM_PROMPT = 'Search the live web to answer the query. Be concise and accurate.'
// Hard client-side ceiling below the tool's timeout budget, so a hung gateway
// fails with a clear error instead of stalling the tool call.
const REQUEST_TIMEOUT_MS = 110_000
const DEFAULT_FALLBACK_PROVIDER = 'deepseek-search-api'

// Only quota/balance wording triggers the paid fallback. Authentication,
// permission, ordinary rate-limit and transport errors are not quota errors.
const QUOTA_PATTERN = new RegExp([
  'insufficient[\\s_-]*(?:quota|credits?|balance)',
  '(?:quota|credits?|balance)[^\\n]{0,80}(?:exceeded|exhausted|used up|depleted|insufficient|not enough|run out)',
  '(?:exceeded|exhausted|reached|out of|not enough)[^\\n]{0,40}(?:quota|credits?)',
  '余额不足',
  '额度不足',
  '额度(?:已)?(?:用完|用尽|耗尽)',
  '配额(?:已)?(?:用完|用尽|耗尽)',
  '超出(?:套餐|账户|可用)?额度',
  '额度超限',
  'credits?\\s*(?:已)?\\s*(?:不足|用完|用尽|耗尽)',
].join('|'), 'i')

function optionsOf(config) {
  return {
    apiKey: config?.apiKey,
    apiKeyEnv: config?.apiKeyEnv ?? DEFAULT_API_KEY_ENV,
    baseURL: config?.baseURL ?? DEFAULT_BASE_URL,
    model: config?.model ?? DEFAULT_MODEL,
    systemPrompt: config?.systemPrompt,
    // Thinking at low effort keeps searches fast; disabling thinking entirely
    // makes the gateway hang on search queries, so `off` is not offered.
    effort: config?.effort ?? 'low',
    maxToolCalls: config?.maxToolCalls ?? 2,
    fallbackProvider: config?.fallbackProvider === false || config?.fallbackProvider === null
      ? ''
      : config?.fallbackProvider === undefined
        ? DEFAULT_FALLBACK_PROVIDER
        : String(config.fallbackProvider).trim(),
  }
}

export function isQuotaExhausted(error) {
  if (!error) return false
  if (error.status === 402) return true
  return QUOTA_PATTERN.test(`${String(error.detail ?? '')} ${String(error.message ?? '')}`)
}

async function resolveKey(ctx, options) {
  if (typeof options.apiKey === 'string' && options.apiKey.length > 0) {
    return { value: options.apiKey, ref: 'apiKey' }
  }

  const refs = [...new Set([
    options.apiKeyEnv,
    'QWEN_TOKEN_PLAN_API_KEY',
    'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  ])]

  const credentials = (() => {
    try {
      return ctx.get?.('credentials')
    } catch {
      return undefined
    }
  })()

  for (const ref of refs) {
    if (credentials?.resolve) {
      try {
        const resolved = await credentials.resolve(ref)
        if (resolved?.value) return { value: resolved.value, ref }
      } catch {
        // Credential store unavailable for this reference; try the environment.
      }
    }
    if (process.env[ref]) return { value: process.env[ref], ref }
  }

  if (process.env.DASHSCOPE_API_KEY) {
    return { value: process.env.DASHSCOPE_API_KEY, ref: 'DASHSCOPE_API_KEY' }
  }
  return undefined
}

/**
 * Pull the answer text and citations out of a Responses API payload.
 * Web search results arrive as `web_search_call` items whose `action.sources`
 * list the URLs the search used; inline URL citations also count.
 */
export function extractSources(data) {
  const found = []
  const push = (url, title) => {
    if (typeof url !== 'string' || !url.startsWith('http')) return
    found.push({ url, title: title || url })
  }

  for (const item of data?.output ?? []) {
    if (item?.type === 'web_search_call') {
      for (const source of item.action?.sources ?? []) push(source?.url, source?.title)
    }
    if (item?.type === 'message') {
      for (const part of item.content ?? []) {
        for (const annotation of part?.annotations ?? []) {
          const citation = annotation?.url_citation ?? annotation
          push(citation?.url, citation?.title)
        }
      }
    }
  }

  const seen = new Set()
  return found.filter((source) => (seen.has(source.url) ? false : (seen.add(source.url), true)))
}

/** Concatenate the assistant message text from a Responses API payload. */
export function extractContent(data) {
  const parts = []
  for (const item of data?.output ?? []) {
    if (item?.type !== 'message') continue
    for (const part of item.content ?? []) {
      if (part?.type === 'output_text' && typeof part.text === 'string' && part.text.length > 0) {
        parts.push(part.text)
      }
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

async function queryQwen(ctx, options, request, signal) {
  const key = await resolveKey(ctx, options)
  if (!key) {
    const error = new Error(
      `Qwen web search needs a Token Plan API key. Store one under "${options.apiKeyEnv}" in Settings → Models, or export it.`,
    )
    error.code = 'WEB_PROVIDER_CREDENTIAL_MISSING'
    throw error
  }

  const endpoint = `${options.baseURL.replace(/\/+$/, '')}/responses`
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const requestSignal = signal !== undefined ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${key.value}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model: options.model,
        instructions: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        input: request.query,
        tools: [{ type: 'web_search' }],
        reasoning_effort: options.effort,
        max_tool_calls: options.maxToolCalls,
      }),
      signal: requestSignal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    const timedOut = timeoutSignal.aborted
    const wrapped = new Error(
      timedOut
        ? `Qwen web search timed out after ${REQUEST_TIMEOUT_MS / 1000}s; retry or simplify the query.`
        : `Qwen web search request failed: ${String(error?.message ?? error)}`,
    )
    wrapped.code = timedOut ? 'WEB_SEARCH_TIMEOUT' : 'WEB_SEARCH_FAILED'
    throw wrapped
  }

  const text = await response.text()
  if (!response.ok) {
    const error = new Error(`Qwen web search failed (HTTP ${response.status}): ${text.slice(0, 300)}`)
    error.code = 'WEB_SEARCH_FAILED'
    error.status = response.status
    error.detail = text
    throw error
  }

  let data
  try {
    data = JSON.parse(text)
  } catch {
    const error = new Error('Qwen web search returned a non-JSON body.')
    error.code = 'WEB_SEARCH_FAILED'
    throw error
  }
  if (data?.error) {
    const error = new Error(`Qwen web search failed: ${data.error.message ?? JSON.stringify(data.error).slice(0, 300)}`)
    error.code = 'WEB_SEARCH_FAILED'
    error.status = response.status
    error.detail = JSON.stringify(data.error)
    throw error
  }

  return {
    content: extractContent(data),
    sources: extractSources(data),
    truncated: false,
  }
}

async function searchFallback(ctx, fallbackId, request, signal, primaryError) {
  if (fallbackId === PROVIDER_ID) {
    const error = new Error('Qwen web search fallback must be a different search provider.')
    error.code = 'WEB_FALLBACK_UNAVAILABLE'
    throw error
  }

  let fallback
  try {
    // DSH's WebRuntime keeps its registered providers in this map. Calling
    // the official provider directly reuses its credential, billing and
    // routing rules instead of duplicating them here.
    fallback = ctx?.web?.searchProviders?.get?.(fallbackId)
  } catch {
    fallback = undefined
  }
  if (!fallback || typeof fallback.search !== 'function') {
    const error = new Error(`Qwen web search quota exhausted, but fallback search provider "${fallbackId}" is not registered.`)
    error.code = 'WEB_FALLBACK_UNAVAILABLE'
    error.cause = primaryError
    throw error
  }

  try {
    ctx.logger?.warn?.(
      `[dsh-qwen-websearch] Qwen quota exhausted; falling back to "${fallbackId}": ${String(primaryError?.message ?? primaryError).slice(0, 300)}`,
    )
  } catch {
    // Logging must never prevent the fallback itself.
  }
  return await fallback.search(request, signal)
}

function providerFor(ctx, config) {
  const options = optionsOf(config)

  return {
    id: PROVIDER_ID,
    title: 'Qwen Token Plan',
    description: 'Native Qwen web search on Token Plan credits, with automatic fallback to DeepSeek official search when quota is exhausted.',
    available() {
      return URL.canParse(options.baseURL) && options.model.length > 0
    },
    async search(request, signal) {
      try {
        return await queryQwen(ctx, options, request, signal)
      } catch (error) {
        if (signal?.aborted || !options.fallbackProvider || !isQuotaExhausted(error)) throw error
        return await searchFallback(ctx, options.fallbackProvider, request, signal, error)
      }
    },
  }
}

export function apply(ctx, config = {}) {
  ctx.web.registerSearchProvider(providerFor(ctx, config))
}
