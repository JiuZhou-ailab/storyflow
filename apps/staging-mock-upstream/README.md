# Staging Mock Upstream Worker

Staging-only controllable mock upstream for Storyflow 10x load testing and conservation reconciliation (`#321`).
Never deployed to production; never shares secrets, D1 databases, or custom domains with production Workers.

## Responsibilities

- **Mock NewAPI**: serves `/v1/models`, `/v1/responses`, `/v1/chat/completions`, `/v1/messages`, `/v1beta/models/:model:generateContent`, and `/v1/chat/completions/usage/:requestId` with configurable latency distributions (including `#319` P50=80ms / P95=300ms / P99=1.5s) and delayed receipts.
- **Mock Jumeng Wallet**: serves `/user/internal/getUserBalanceByMobile`, `/storyboard/internal/pointBalance`, and `/storyboard/internal/pointDeduct` with strict non-idempotent `requestId` replay tracking and fault injection (latency spikes, 503 outages, post-commit dropped responses).
- **Control & Reconciliation API (`/__staging/*`)**: protected by `STAGING_ADMIN_TOKEN` for seeding 1,500 simulated users, toggling faults dynamically during Scenario C, and exporting the authoritative ledger for Scenario D conservation checks.
