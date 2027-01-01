# Upstream failure classes

Pi reports a failed turn with an error message. It can be a local diagnostic URL rather than a class name. `src/acp/failure-classes.ts` defines the classifier and retry hints.

## Sub-features

- `ccpa-read-timeout`: the generate stream stays silent; one silent agy request takes about 305 s, one provider attempt about 615 s.
- `ccpa-connection-reset`: the generate connection is reset; one provider attempt takes about 13 s.
- `ccpa-remote-closed`: the server closes the stream without a response.
- `login-required`: agy opens a Google sign-in page during `session/new`; Pi does not retry.

## How to get to it (user POV)

- Use an `antigravity-acp/*` model while the backend is slow, the network drops, or the stored Google login has expired.

## Driving it with bin/verify.sh

Preconditions: `verify.sh doctor` passes; `HTTPS_PROXY` points at the local upstream proxy when one is in use (`fault-run.sh` chains to it).

- Inject a fault on the real runtime:
  - From the skill directory run `bin/fault-run.sh close '^(daily-)?cloudcode-pa\.googleapis\.com$' 18742` on a free loopback port. Use an isolated, authenticated test profile. Keep its working directory until the command returns. The driver defaults to Gemini 4 Hydrogen. Use Node 22.19+ and a local proxy without credentials.
  - Require a nonzero fault count and an expected network error in `classification.json`. The driver reads the diagnostic under the profile's errors directory before teardown. A zero Pi exit alone is insufficient. For a timeout use `TURN_TIMEOUT=750` and mode `stall`.
- Classify the session corpus:
  - `node scripts/error-corpus.mjs --out ~/.cache/pi-agy-error-corpus --holdout-since <ISO> ~/.pi/agent/sessions && node scripts/classify-corpus.mts ~/.cache/pi-agy-error-corpus/records.jsonl`
  - Check train and holdout counts separately. The exit code gates holdout only.
- Cover classes at protocol level:
  - `npx vitest run test/failure-classes.test.ts`
  - Observable result: all pass, including the sign-in case through a real connection to the fake agent.

## Gotchas

- `stall` keeps the client tunnel open after the server closes; `swallow` forwards the close and produces `ccpa-remote-closed` instead of a read timeout.
- Each run consumes quota. Count injections in `proxy.jsonl`, not by assuming a fixed retry count.
- HTTP 503 and HTTP 429 cannot be injected through a CONNECT proxy; they need TLS interception and are covered only by recorded stderr.
- Session `errorMessage` keeps only a stderr tail, which can cut the `proxy_server.py` line the parser reads. Use raw stderr for parser fixtures.
