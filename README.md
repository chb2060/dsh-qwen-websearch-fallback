# dsh-qwen-websearch-fallback

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Community fork of [Archerkattri/dsh-qwen-websearch](https://github.com/Archerkattri/dsh-qwen-websearch)
with automatic quota fallback. Published on npm as `dsh-qwen-websearch-fallback`.

Web search for **DeepSeek Harness (dsh)** backed by **Qwen Token Plan**.

It registers a DSH `WebSearchProvider` that runs Qwen's native web search
(Responses API + built-in `web_search` tool) on your Token Plan credits and
summarizes results with **Qwen3.8 Flash**, returning the search call's own
source URLs as citations. Normally no DeepSeek per-search endpoint is used;
only quota-exhaustion errors hand the search to DSH's official DeepSeek Search API.

## Why this provider

- **Native search, real sources.** Retrieval and summarization happen in one
  Qwen request; the web search call reports the URLs it used, so `web_search`
  lists sources the way the tool expects.
- **No DeepSeek per-search fee while Token Plan has quota.** Searches are billed
  as Token Plan tokens; the official provider is used only as a quota fallback.
- **No scraping.** The original community plugin scraped DuckDuckGo, which now
  responds to server-side fetches with a bot-challenge page. This provider uses
  Qwen's server-side search instead.

## Install

From npm:

```bash
dsh plugin --profile <your-profile> add dsh-qwen-websearch-fallback
```

Or open **Plugins → Add plugin**, enter `dsh-qwen-websearch-fallback`, and use
the npm registry (the mainland-China mirror works after it syncs).

This package is a standalone replacement for upstream `dsh-qwen-websearch`.
Uninstall upstream first if it is installed, because both register the provider
id `qwen-token-plan`.

### DSH Go (Android)

The package is a normal DSH Host plugin and can be loaded by DSH Go's on-device
engine (DSH 0.3.0-rc.2, Node 24) or used through a remote session connected to
a desktop DSH host. It has no native mobile controls or custom `toolCard`
views; `web_search` is shown as a normal tool result. The `engines.dsh` range
is `>=0.3.0-rc.2 <0.4.0-0`.

For local mode, install it into the phone engine's `web` profile and restart
the engine if it does not hot-reload:

```bash
dsh plugin --profile web add dsh-qwen-websearch-fallback
```

For remote mode, installing on the phone is unnecessary: the plugin runs on
the connected desktop host. In either mode, save the Token Plan key under
`QWEN_TOKEN_PLAN_CN_API_KEY` in that engine's credential store. The official
DeepSeek fallback requires DSH's official search provider to be configured and
funded on the same engine.

## Configure

1. Store a Qwen Token Plan API key (`sk-sp-...`).
   - Easiest: **Settings → Models → Qwen4 (Token Plan)** (or any Qwen Token Plan
     provider) and save the key. It lands in the DSH credential store.
   - The published bundle defaults to `QWEN_TOKEN_PLAN_CN_API_KEY` for the
     mainland-China Token Plan gateway. Override `apiKeyEnv` if your key uses
     another credential reference.
   - Or export your chosen reference. The plugin tries `apiKeyEnv` first, then
     `QWEN_TOKEN_PLAN_API_KEY`, then
     `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY`, then `DASHSCOPE_API_KEY`.
2. Nothing else is required: the bundle pins `web.searchProvider` to
   `qwen-token-plan`, so the existing `web_search` tool uses it immediately.
3. Optionally set the summarizer model in the provider row (`model:`, default
   `qwen3.8-flash`).

Check **Settings → Web search**: the provider appears as **Qwen Token Plan**.

## Configuration reference

Bundle patch:

```yaml
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: qwen-token-plan
    fetchProvider: http
- insert:
    - id: web-search-qwen
      name: 'dsh-qwen-websearch-fallback'
      config:
        apiKeyEnv: QWEN_TOKEN_PLAN_CN_API_KEY
        baseURL: https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1
        model: qwen3.8-flash
        effort: low
        maxToolCalls: 2
        fallbackProvider: deepseek-search-api
```

Provider options (row `config`):

| Field | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | `QWEN_TOKEN_PLAN_CN_API_KEY` | First credential reference to try; override for other accounts/regions |
| `apiKey` | — | Literal key (prefer `apiKeyEnv`) |
| `baseURL` | `https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1` | Mainland-China Qwen Token Plan endpoint; use the Singapore endpoint for Singapore Token Plan accounts |
| `model` | `qwen3.8-flash` | Summarizer model |
| `effort` | `low` | Thinking effort for the search request (`low`/`medium`/`xhigh`) |
| `maxToolCalls` | `2` | Cap on server-side search calls per query |
| `systemPrompt` | built in | Search-answer instructions |
| `fallbackProvider` | `deepseek-search-api` | Registered DSH search provider to run when Qwen reports quota exhaustion; empty string disables the fallback |

Calling Qwen: `POST {baseURL}/responses` with `tools: [{ "type": "web_search" }]`,
`reasoning_effort`, and `max_tool_calls`.

### Speed and timeouts

Measured against the Singapore Token Plan endpoint: a forced web search takes
~35 s at the model's default thinking level, ~22 s at `low`, and ~11 s with
`max_tool_calls: 2` — the shipped defaults. Disabling thinking entirely
(`enable_thinking: false`) makes search queries hang, so the provider keeps
thinking on at `low`. Each request also has a hard 110 s client-side ceiling
that fails with `WEB_SEARCH_TIMEOUT` instead of stalling.

DSH's `web_search` tool has its own timeout budget (`tool-web`
`searchTimeoutMs`, default 30 s). If searches time out, raise it, e.g. in your
profile patch:

```yaml
- id: tool-web
  config:
    searchTimeoutMs: 120000
```

### Quota fallback

This fork keeps Qwen Token Plan as the primary search provider and adds an
automatic fallback. When Qwen returns an HTTP 402, or a quota/credit/balance
exhaustion message (including the response's `error` object), the same
`web_search` call is forwarded to the DSH search provider named by
`fallbackProvider` — by default the built-in official
`deepseek-search-api` provider. That provider keeps its own credential and
billing configuration; this plugin does not read or duplicate its API key.

Only quota-exhaustion errors trigger the paid fallback. Authentication errors,
ordinary 429 rate limits, HTTP 5xx responses, timeouts and transport errors are
still returned as Qwen errors. Set `fallbackProvider: ''` to disable the
fallback. The fallback is invoked only when the configured provider is already
registered in the running DSH `web` service.

## Notes and limitations

- The bundle overrides the `web` row to pin the search provider and keep
  `fetchProvider: http`. If you use a different fetch provider, delete that
  override or change the value; otherwise `web_fetch` becomes ambiguous.
- If another search provider is also usable and you remove the pin, DSH reports
  `WEB_PROVIDER_AMBIGUOUS` until you pin one in **Settings → Web search**.
- Each search is a full Qwen request (search results included in the prompt), so
  it consumes Token Plan tokens; there is no separate per-search fee.
- Requires a Token Plan key; pay-as-you-go keys are not interchangeable.

## Credits

Provider structure based on
[umicorn07/dsh-web-search-qwen](https://github.com/umicorn07/dsh-web-search-qwen)
(MIT), with DuckDuckGo retrieval replaced by Qwen's native Responses `web_search`
tool and Qwen3.8 Flash summarization.

## Related

- [dsh-qwen4-effort](https://github.com/Archerkattri/dsh-qwen4-effort) — official Qwen4 effort levels for Qwen4 models on an existing Qwen Token Plan route.

## License

MIT
