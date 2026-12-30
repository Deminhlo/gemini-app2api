# DML Fork Guide (`gemini-app2api`)

This fork tracks `ShawTim/gemini-app2api` and carries targeted fixes for **Omni 1.2 reference-video (V2V) tier routing** and **unburned quota failover**.

> **Fork note:** GitHub already contained an existing fork [`Deminhlo/gemini-app2api`](https://github.com/Deminhlo/gemini-app2api) of `ShawTim/gemini-app2api`. To avoid creating a duplicate fork, local folder `F:\Git project\dml-gemini-app2api` uses `origin=Deminhlo/gemini-app2api` and `upstream=ShawTim/gemini-app2api`.

- **Base upstream commit:** `7d6ea3e93f9a8d50be7ad2759d245bb863aa821b` (`v1.23.0`)
- **Production version (untouched):** `1.22.0`
- **Fix branch:** `dml/fix-reference-video-failover`

## What Changed

1. **Reference-video routing (`src/gateway/media-execution.mjs`)**
   - Requests with reference video (`videos.length > 0`) now route `preferTierOrder: "high_first"` (Pro/Ultra → Unknown → Plus, Free excluded).
   - Regular video requests without reference video keep `preferTierOrder: "lowest_first"`.
   - Toggleable via env `GEMINI_REFERENCE_VIDEO_HIGH_FIRST=0` (or `false`) or `settings.referenceVideoHighFirst = false`.

2. **Unburned quota failover (`src/gateway/quota-failover.mjs`, `src/gateway/native-video-start.mjs`, `src/gateway/native-video-generation.mjs`, `src/gateway/media-execution.mjs`, `src/gateway/pool.mjs`)**
   - Added `isQuotaError` / `isUnburnedQuotaError` covering `NATIVE_QUOTA_EXHAUSTED`, `NATIVE_QUOTA_INSUFFICIENT`, `NATIVE_RATE_LIMITED`, `UPSTREAM_QUOTA`, `QUOTA_EXHAUSTED`, HTTP `429`, and gRPC status `8`.
   - When no real video evidence or malformed frame arrived (`generationCommitted === false`), quota/429/gRPC 8 errors stay uncommitted so pool failover can traverse eligible accounts (bounded by `MAX_UNBURNED_QUOTA_FAILOVER_ATTEMPTS = 5`).
   - Absolute double-generation guard preserved: `generationCommitted === true` or `responseStarted === true` stops immediately.

3. **Redacted observability (`src/gateway/media-execution.mjs`)**
   - Logs structured JSON `media_attempt_error` with `requestId`, `mediaLabel`, `model`, `hasReferenceVideo`, `preferTierOrder`, `tier`, `attempt`, `errorCode`, `status`, `grpcStatus`, `downgradeReason`, and `generationCommitted`.
   - Never logs email addresses, access tokens, or cookies.

## Syncing Upstream

Never force-push `main`. Use controlled fetch + merge/rebase on a feature branch:

```powershell
Set-Location 'F:\Git project\dml-gemini-app2api'
git fetch upstream --tags
git checkout dml/fix-reference-video-failover
git rebase upstream/main
# Resolve conflicts if any, re-run unit tests, then push your branch:
# git push --force-with-lease origin dml/fix-reference-video-failover
```

## Staging Run (Isolated — Never Touches Production)

Use a dedicated port (e.g., `18999`) and a temporary `GATEWAY_DATA_DIR` so production ports (`9443`, `18989`), data directory, locks, and tokens are never touched:

```powershell
Set-Location 'F:\Git project\dml-gemini-app2api'
$env:GATEWAY_DATA_DIR = "$env:TEMP\dml-gemini-staging-18999"
$env:GATEWAY_HOST = '127.0.0.1'
$env:PORT = '18999'
$env:GEMINI_REFERENCE_VIDEO_HIGH_FIRST = '1'
node src/gateway-server.mjs
```

Read-only checks:
- `GET http://127.0.0.1:18999/health`
- `POST http://127.0.0.1:18999/mcp` (`tools/list`, `tools/call gemini_quota`) with staging Bearer key
- Optional 1-shot test on `POST http://127.0.0.1:18999/v1/videos/generations`

To disable reference-video `high_first` routing without code changes, set:
```powershell
$env:GEMINI_REFERENCE_VIDEO_HIGH_FIRST = '0'
```

## Production Cutover (Pending Approval — Do NOT Run Automatically)

Preserve the existing MCP endpoint `host:9443/mcp`, existing Bearer tokens, and existing `GATEWAY_DATA_DIR`.

1. **Backup production before switching:**
   - Record the current production commit/tag (`v1.22.0`) and running service command/env.
   - Back up the production `GATEWAY_DATA_DIR` to a timestamped folder (keep permissions restricted; do not commit or share).
2. **Switch binary/source to approved fork commit** (after merging `dml/fix-reference-video-failover` or checking out its exact commit SHA).
3. **Keep existing env/config unchanged:**
   - Same bind host/port/reverse-proxy mapping (`host:9443/mcp`), same API keys, same `GATEWAY_DATA_DIR`.
   - Optionally leave `GEMINI_REFERENCE_VIDEO_HIGH_FIRST=1` (default) or explicitly set `0` to revert only routing behavior.
4. **Restart the production gateway service** and verify:
   - `GET /health` returns `status: "ok"` and expected version (`1.23.0`).
   - `POST /mcp` `tools/list` and `gemini_quota` succeed with existing token.
   - Run 1 reference-video Omni 1.2 smoke test and inspect redacted `media_attempt_error` logs if any account hits quota.

## Rollback

If cutover fails or causes regressions:

1. Stop the updated gateway process.
2. Restore the previous production directory / checkout `v1.22.0` (and restore the timestamped `GATEWAY_DATA_DIR` backup only if schema/state changed).
3. Restart the production gateway with the original env/config (`host:9443/mcp` + original token).
4. Re-verify `GET /health` reports `1.22.0` and `POST /mcp` `tools/list` succeeds.

Quick routing-only rollback (no restart to `1.22.0` required):
- Set `GEMINI_REFERENCE_VIDEO_HIGH_FIRST=0` and restart only the fork gateway to revert reference videos to `lowest_first`.
