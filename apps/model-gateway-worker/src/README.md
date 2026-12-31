# Model Gateway Worker Source

Worker request handling and contract tests for broker JWT validation plus credential-isolated NewAPI model/pricing and typed Catalog forwarding.
Files: `index.ts`, `newapi-pricing.ts`, `model-json-scanner.ts`, `model-stream.ts`, `stream-events.ts`, `upstream-error.ts`, and `*.test.ts`.

## Gemini stream diagnostics

For `google-generative-ai` streams, each `stream_end` event includes bounded diagnostic fields. `gemini_thought_parts` counts thought-marked parts up to 100, `gemini_thought_chars` counts their text up to 1,000,000 characters, and `gemini_tool_call_count` counts function-call parts up to 100. `gemini_interception_reason` is one of `none`, `safety`, `recitation`, `malformed_function_call`, `unexpected_tool_call`, `other`, or `unknown`, derived from `finishReason` and `promptFeedback.blockReason`. These fields never include model text, arguments, or tool names. A single oversized event is skipped before accounting, so counters can be lower than the upstream response. `gemini_thought_chars` and `gemini_tool_call_count` repeat the shared `reasoning_length` and `tool_call_count` fields and remain for existing log queries.
