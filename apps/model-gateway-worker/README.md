# Model Gateway Worker

Cloudflare Worker proxy for managed Storyflow model connections and the read-only
multi-source short-drama catalog across OpenAI Responses, Chat Completions, Anthropic Messages, and Google GenAI routes.
The gateway enforces model-to-protocol ownership and merges approved dynamic
families with NewAPI's live model inventory before exposing `/v1/models`.
Catalog v3 includes GPT-6.3 Astra (Responses) and Gemini 4 Hydrogen with native
Gemini thinking levels. Before rollout, verify the gateway's NewAPI group can
serve `gpt-6.3-astra` via `/v1/responses` (currently `genai` or `vip`). Catalog
v4 declares `thinking_format: "deepseek"` for the relayed DeepSeek models, so Pi
sends `thinking: {type: "disabled"}` for `off` and `enabled` plus
`reasoning_effort` otherwise; v1–v3 clients keep the earlier non-thinking
DeepSeek record. The gateway also serves the published legacy, v2 and v3
catalogs to older clients. Deploy catalog changes to the production worker
before tagging a release that depends on them: a pre-v4 worker treats the v4
header as v1. The release canary reads the live catalog, and the Live model
canary checks each DeepSeek thinking level, including `off`.
Files: `wrangler.toml`, `package.json`, and `src/` for the Worker entrypoint plus tests.

`src/upstream-error.ts` adds bounded, safe retry metadata to failures while retaining
public error codes and response shapes. Logs mark `phase: headers`; HTTP 200 is
not stream completion. Model selection/retries live in Pi, never in this Worker.

For `wallet_usage_record_failed`, match `receipt_id` to NewAPI's
`x-oneapi-request-id` and `user` / `model_call_id` to the gateway request log.
Missing or invalid IDs are null. Free and canary requests have no paid `usage_id`.
`retry_exhausted` means the gateway retried the RPC and the second call failed.
`reason` describes the final failure using fixed categories or known error names.
For `wallet_usage_defer_failed`, the scheduled scan receives only `usage_id` and
`receipt_id`. Use `usage_id` to look up the billing row. The request context
(`user`, `model_call_id`, `billing_tier`) is null and the gateway does not retry deferral.

For successful SSE responses on Messages, Responses, Chat Completions and
Gemini `streamGenerateContent`, look for one `phase: stream_end` in the same
invocation. Gemini JSON streams are also supported. Match `model_call_id`
and the validated NewAPI `upstream_request_id` to the headers log when present.

- `end_reason` is `completed` on EOF after a protocol terminator (Anthropic
  `message_stop`, Responses completed or incomplete, Chat `[DONE]`, Gemini
  finish or block reason). Gemini JSON also requires a closed top-level array.
  A partial SSE event or truncated UTF-8 sequence at EOF, read errors, in-band
  failures and premature EOF yield `upstream_interrupted`, even if a stop reason
  was already reported. Stream cancellation or request abort yields
  `client_disconnected`. Keep `enable_request_signal` enabled for HTTP disconnects.
- Stream `duration_ms`, `first_content_ms` and `first_text_ms` run from upstream
  headers, including usage registration. First text means the first parsed nonempty
  visible text event, or null if absent. `text_length` counts UTF-16 units across text
  starts and deltas, excluding thinking, tool arguments and repeated final output.
- `first_content_ms` is the first nonempty text or reasoning, tool call start or
  refusal. The start of an Anthropic thinking block or a Responses reasoning item
  also counts, because hidden reasoning sends no text. Pi's `model_first_content`
  ignores those starts and runs from the request, so the two values differ.
  When `first_text_ms` is null, a set `first_content_ms` means the model was
  thinking, calling tools or refusing. If both are null, no content was parsed.
- `reasoning_length` counts streamed reasoning text or summaries in UTF-16 units.
  It stays 0 when the provider hides reasoning, so check `reasoning_tokens` too.
  `tool_call_count` counts calls the client must run, up to 100, and excludes
  tools the provider runs itself.
- `stop_reason` is allowlisted, `unknown` for unrecognized values, or null
  if absent. `input_tokens`, `output_tokens`, `reasoning_tokens`,
  `cache_read_tokens` and `cache_write_tokens` use the last reported valid
  counts per field. Missing counts are omitted, so 0 means the upstream reported 0.
- Token counts keep each provider's own meaning. `input_tokens` includes cached
  tokens except on Messages, where cache reads and writes are separate.
  `output_tokens` includes reasoning except on Gemini, where it is separate.
  Gemini does not report cache writes.
- Messages also retains the first 64 events' types, block types, indices and
  text lengths plus the number `omitted`. Counts include later events and
  unmatched block indices. Invalid, incomplete or oversized events can leave
  gaps in any summary. The limit is 64 Ki UTF-16 units per event, or 1 Mi for
  Responses because terminal events repeat the output. A zero length
  only describes parsed text. The observer forwards bytes on demand and logs
  no payload strings.

Upstream 401/403, request/policy errors, quota exhaustion and unknown-scope 429
are terminal (`retryable: false`); upstream access denial is separate from a
Storyflow identity failure and must not renew/replay a user turn. Explicit
transient throttling and service/transport failures use Pi's native retry budget;
only eligible failures may feed the existing compatible-model selection policy.
An upstream HTTP 524 before streaming becomes HTTP 504 with
`code: upstream_response_timeout`, `upstream_status: 524` and `retryable: false`
at both JSON levels plus `x-should-retry: false`, regardless of the body format.
This leaves retry up to the user and does not count toward model cooldown.
Plain-text/empty Cloudflare 520/525 responses become HTTP 502 with
`code: upstream_origin_error`, a safe message and the real `upstream_status`
in both the top-level and nested error metadata. Other structured upstream JSON errors
retain their codes and retry classification. Logs record status/code, never the
origin body. Other HTML errors retain their published `upstream_html_response` code.

Execution is pinned with `[placement] region` rather than Smart Placement, which
re-picks the location on every deploy and has landed on a colo whose path to the
upstream origin stalls. After a deploy, the colo suffix of the logged
`upstream_ray` (or the `cf-placement` response header) shows where the Worker ran;
check it against `upstream_status` before calling the deploy healthy.

With `STORYFLOW_ACCESS_ENFORCEMENT = "required"`, verified JWTs also require a current account/session decision through the Broker's private `ACCESS_AUTHORITY` Service Binding. No allow cache is used; dependency failures return 503 before upstream work. `legacy` exists only for the coordinated [managed access cutover](../../docs/managed-access-qa.md).

`src/model-json-scanner.ts` extracts and validates the top-level `"model"` field via a constant-memory streaming JSON scanner (rejecting duplicate top-level `"model"` keys to prevent routing smuggling) instead of buffering `request.clone().json()`. `/v1/models` caches upstream NewAPI model inventory and per-model JM_POINT pricing (from public `/api/status` + `/api/pricing`, scaled by the hosted 0.5x billing discount) for 45 seconds (Isolate + Cloudflare Cache API with stale-while-revalidate) while still applying per-user `ACCESS_AUTHORITY` model filtering on every request. `MODEL_RATE_LIMITER` (namespace `19004`) currently runs in observe-only logging mode and never blocks requests.

The authenticated model catalog includes approved fallback capabilities and may be
empty after account filtering. Consumers must persist an empty success rather than
restore bundled models. New Pi clients request `x-storyflow-error-format: sdk-v1`:
access failures then include a standard nested `error` object plus the existing
top-level diagnostic fields, so OpenAI SDK normalization retains them. Callers
without this opt-in retain the published string `error` shape. Remove that legacy
branch only when the minimum supported desktop and direct HTTP consumers accept
the SDK envelope; identity/tool HTTP APIs are unchanged.
