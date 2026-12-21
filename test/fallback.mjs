import assert from 'node:assert/strict'
import { apply } from '../index.js'

const request = { query: 'test query', maxResults: 10, llmProvider: 'qwen-token-plan-cn' }
const qwenAnswer = {
  output: [
    { type: 'web_search_call', action: { sources: [{ url: 'https://qwen.example/a', title: 'Qwen' }] } },
    { type: 'message', content: [{ type: 'output_text', text: 'QWEN_ANSWER', annotations: [] }] },
  ],
}
let fetchImpl
globalThis.fetch = (...args) => fetchImpl(...args)

function makeContext({ withFallback = true, config = {} } = {}) {
  const state = { provider: null, fallbackCalls: 0, fallbackRequest: null, warnings: [] }
  const fallback = {
    id: 'deepseek-search-api',
    async search(req) {
      state.fallbackCalls += 1
      state.fallbackRequest = req
      return {
        content: 'OFFICIAL',
        sources: [{ url: 'https://official.example/a', title: 'Official' }],
        truncated: false,
      }
    },
  }
  const providers = new Map()
  if (withFallback) providers.set(fallback.id, fallback)
  const ctx = {
    web: {
      searchProviders: providers,
      registerSearchProvider(provider) { state.provider = provider },
    },
    logger: { warn(...args) { state.warnings.push(args.join(' ')) } },
  }
  apply(ctx, { apiKey: 'test-key', baseURL: 'https://qwen.test/v1', ...config })
  return { provider: state.provider, state }
}

const reply = (status, body) => async () => new Response(
  typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { 'content-type': 'application/json' } },
)

// Normal path: Qwen answers and the official provider is not called.
fetchImpl = reply(200, qwenAnswer)
{
  const { provider, state } = makeContext()
  const result = await provider.search(request)
  assert.equal(result.content, 'QWEN_ANSWER')
  assert.equal(result.sources[0].url, 'https://qwen.example/a')
  assert.equal(state.fallbackCalls, 0)
}

// Quota-shaped failures fall back to the registered official provider.
for (const [status, body] of [
  [402, { error: { message: 'Payment Required' } }],
  [429, { error: { message: 'insufficient quota: credits exhausted' } }],
  [403, { error: { message: '当前账户额度不足，请充值' } }],
  [200, { error: { type: 'insufficient_quota', message: 'credits used up' } }],
  [400, { error: { message: '套餐余额不足' } }],
]) {
  fetchImpl = reply(status, body)
  const { provider, state } = makeContext()
  const result = await provider.search(request)
  assert.equal(result.content, 'OFFICIAL')
  assert.equal(state.fallbackCalls, 1)
  assert.equal(state.fallbackRequest, request)
  assert.ok(state.warnings.length > 0)
}

// Non-quota failures stay on Qwen and never call the official provider.
for (const [status, body] of [
  [401, { error: { message: 'Invalid API key' } }],
  [429, { error: { message: 'Too many requests, rate limit exceeded' } }],
  [500, { error: { message: 'internal server error' } }],
]) {
  fetchImpl = reply(status, body)
  const { provider, state } = makeContext()
  await assert.rejects(() => provider.search(request), (error) => error.code === 'WEB_SEARCH_FAILED')
  assert.equal(state.fallbackCalls, 0)
}

fetchImpl = async () => { throw new TypeError('fetch failed') }
{
  const { provider, state } = makeContext()
  await assert.rejects(() => provider.search(request), (error) => error.code === 'WEB_SEARCH_FAILED')
  assert.equal(state.fallbackCalls, 0)
}

// Missing fallback provider and explicitly disabled fallback are reported.
fetchImpl = reply(402, { error: { message: 'insufficient quota' } })
{
  const { provider } = makeContext({ withFallback: false })
  await assert.rejects(
    () => provider.search(request),
    (error) => error.code === 'WEB_FALLBACK_UNAVAILABLE',
  )
}
{
  const { provider, state } = makeContext({ config: { fallbackProvider: '' } })
  await assert.rejects(() => provider.search(request), (error) => error.code === 'WEB_SEARCH_FAILED')
  assert.equal(state.fallbackCalls, 0)
}

console.log('fallback: quota fallback ok')
