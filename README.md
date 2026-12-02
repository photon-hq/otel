# @photon-ai/otel

A DX-focused OpenTelemetry wrapper for **Bun** and **Node.js**.

Vanilla OTel works, but the setup is verbose, the logger plumbing is awkward, and PII scrubbing is on you. `@photon-ai/otel` wraps the OTLP/HTTP stack into a few well-named functions:

- **`setupOtel()`** — idempotent one-call bootstrap for traces + logs + metrics. Honors standard `OTEL_EXPORTER_OTLP_*` env vars.
- **`createIsolatedOtel()`** — creates an isolated trace + log runtime with its own Resource, configurable trace carrier, and optional private Baggage carrier, without replacing global providers or context.
- **`otel.getMeter(name)`** — creates standard OpenTelemetry instruments from this setup's meter provider, with identical behavior in global and scoped mode.
- **`createLogger(module)`** — structured logger that writes to both the OTel logger provider and `console`, with automatic trace correlation and exception capture. Every level (`debug`/`info`/`warn`/`error`) accepts `attrs` **and** an `error`, and shares one configurable level gate.
- **`withSpan(name, attrs?, fn)`** — wrap any sync or async function in a span; errors are recorded and PII in the error message is scrubbed before being attached to span status.
- **Automatic `fetch` tracing** — `setupOtel()` instruments outbound `fetch` so every request gets a CLIENT span and W3C trace-context headers. On **Node** it uses the official `@opentelemetry/instrumentation-undici`; on **Bun** — whose native fetch emits nothing for the standard `diagnostics_channel`-based instrumentations — it wraps `globalThis.fetch`. Pass `instrumentFetch: { mode: "global" }` to force the wrap on both for identical spans.
- **`sanitizeEmail` / `sanitizePhone` / `sanitizeErrorMessage`** — PII helpers you can reuse anywhere.

OTLP/HTTP only (no gRPC, no proto). Runs on Bun and Node ≥ 20.

## Install

```bash
bun add @photon-ai/otel
# or
npm install @photon-ai/otel
```

## Quick start

```ts
import { createLogger, setupOtel, withSpan } from "@photon-ai/otel";

const otel = setupOtel({
  serviceName: "my-service",
  serviceVersion: "1.0.0",
  endpoint: "https://otel.example.com", // optional; env var wins
});

const log = createLogger("server");
const requests = otel.getMeter("server").createCounter("server.requests");

await withSpan("handle-request", { route: "/users" }, async () => {
  log.info("processing request", { userId: 42 });
  requests.add(1, { route: "/users" });
  // Outbound fetch is traced automatically: a CLIENT span, parented to this
  // one, with a `traceparent` header injected for the downstream service.
  await fetch("https://api.example.com/users");
});

await otel.shutdown();
```

If `OTEL_EXPORTER_OTLP_ENDPOINT` (or the `endpoint` option) is unset,
`setupOtel()` still returns real providers and instruments; measurements simply
are not exported. This keeps local development zero-config.

## Creating metrics

For application code, create instruments from the handle returned by
`setupOtel()`:

```ts
const ordersProcessed = otel
  .getMeter("orders")
  .createCounter("orders.processed", {
    description: "Orders processed by the service",
  });

ordersProcessed.add(1, { result: "success" });
```

Create meters and instruments after `setupOtel()` runs. Do not use
`metrics.getMeter()` in a module-level initializer: if it runs before setup, it
can bind instruments to OpenTelemetry's no-op provider.

For a reusable module, accept an OpenTelemetry `Meter` and build instruments in
a factory:

```ts
import type { Meter } from "@opentelemetry/api";

export const createOrderMetrics = (meter: Meter) => ({
  processed: meter.createCounter("orders.processed", {
    description: "Orders processed by the service",
  }),
});

const orderMetrics = createOrderMetrics(otel.getMeter("orders"));
```

This is the recommended integration boundary: application startup owns OTel
setup, while reusable code only knows about the standard `Meter` interface.
See the [metrics guide](./docs/guides/metrics.mdx) for shared-publisher usage,
attribute guidance, and scoped mode.

## API

| Function                                      | Description                                                                                                |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `setupOtel(options): OtelHandle`              | Boots OTLP/HTTP traces + logs + metrics. Supports `insights: { projectId, apiKey, gatewayUrl? }` for Photon Insights. Pass `register: false` for scoped mode. |
| `photonInsightsOtlpConfig(options)`           | Resolves Photon Insights OTLP/HTTP `tracesUrl`, `logsUrl`, and `Authorization: Bearer` headers with zero vendor span attributes. |
| `createIsolatedOtel(options): IsolatedOtelHandle` | Creates an isolated, non-global trace + log runtime with its own endpoint, Resource, private trace carrier, and optional private Baggage carrier. Returns a new runtime on every call. |
| `isOtelActive(): boolean`                     | Returns `true` if `setupOtel` has already run in this process.                                             |
| `instrumentFetch(options?): FetchInstrumentation` | Low-level wrap of `globalThis.fetch` for CLIENT spans + W3C propagation. Returns `{ unpatch() }`. `setupOtel` calls this on Bun; on Node it prefers native undici. |
| `flushFetchRecords({ timeoutMs? }?)` | Drains pending request/response recording, finalizing partial captures at the deadline (5 seconds by default). Flush your own exporters afterward when not using `setupOtel().shutdown()`. |
| `createInstrumentedFetch(baseFetch?, options?): typeof fetch` | Returns a NEW instrumented fetch (CLIENT spans + W3C propagation) wrapping `baseFetch` (default `globalThis.fetch`) without touching the global. For SDKs that take a `fetch` option. |
| `createLogger(module): PhotonLogger`          | Returns `{ info, warn, error, debug }`. Each call emits to OTel + `console`, correlates to active span.    |
| `setLogLevel(level): void`                    | Set the minimum level emitted (`debug`/`info`/`warn`/`error`/`silent`). Programmatic configuration wins over `LOG_LEVEL`. |
| `getLogLevel(): LogLevel`                     | Current effective level after programmatic / env / default resolution.                                   |
| `withSpan(name, fn)`                          | Wraps `fn` (sync or async) in a span. Records exceptions and scrubs PII in error messages.                 |
| `withSpan(name, attrs, fn)`                   | Same as above but attaches `attrs` to the span.                                                            |
| `sanitizeEmail(input)`                        | Masks an email: `foo.bar@example.com` → `fo***@e***.com`.                                                  |
| `sanitizePhone(input)`                        | Masks a phone: `+13315553374` → `+133xxxxx3374`.                                                           |
| `sanitizeErrorMessage(input)`                 | Masks every email and phone embedded in a free-form string.                                                |
| `PHOTON_OTEL_VERSION`                         | Constant — current package version.                                                                        |

## Isolated runtime

Use `createIsolatedOtel()` when one process must send a small, explicitly
recorded trace/log stream to a different OTLP backend without taking over the
main OTel runtime:

```ts
import { propagation } from "@opentelemetry/api";
import { createIsolatedOtel } from "@photon-ai/otel";

const auditOtel = createIsolatedOtel({
  endpoint: "https://audit-collector.example.com",
  serviceName: "audit-service",
  serviceVersion: "1.2.3",
  baggageHeader: "x-audit-baggage",
  traceparentHeader: "x-audit-traceparent",
});
const auditLogger = auditOtel.createLogger("example.audit");

const baggage = propagation.createBaggage({
  "audit.tenant.id": { value: "tenant-123" },
});
const baggageContext = propagation.setBaggage(
  auditOtel.propagation.capture(),
  baggage
);

await auditOtel.propagation.run(baggageContext, () =>
  auditOtel.withSpan("audit.write", async () => {
    auditLogger.emit({ body: "writing audit entry" });
  })
);

await auditOtel.shutdown();
```

`serviceName` / `serviceVersion` / `resourceAttributes` work exactly as they do
in `setupOtel()`. Unlike `setupOtel()`, this is a plain factory rather than a
process-wide singleton: each call returns a new independent runtime that you own
and shut down yourself.

The isolated runtime has its own providers, processors, exporters, Resource, and
`AsyncLocalStorage` context. It does not register globals, instrument fetch,
read the main `OTEL_EXPORTER_OTLP_*` variables, add `deployment.environment`, or
require `setupOtel()`.

Its propagation helper carries isolated trace context through the configured
`traceparentHeader`. When `baggageHeader` is present, `inject()` and `extract()`
also serialize standard OTel Baggage through that private carrier. They never
change the standard `traceparent`, `tracestate`, or `baggage` headers used by
main OTel.

The runtime does not add a second Baggage API. Use
`@opentelemetry/api`'s `createBaggage()` / `setBaggage()` on the Context returned
by `propagation.capture()`, then activate the returned immutable Context with
the isolated `propagation.run()` as shown above.

If an isolated Span callback throws, the runtime marks the Span `ERROR` and
rethrows the same value without automatically recording its type, message, or
stack. Call `auditOtel.recordError(error)` inside the active callback when those
exception details should be exported. Calling it outside a local recording Span
is a diagnostic no-op.

### Logger signatures

```ts
log.debug(message, attrs?, error?);
log.info(message, attrs?, error?);
log.warn(message, attrs?, error?); // attach the exception that caused a retry
log.error(message, attrs?, error?);
```

Every level takes the same `(message, attrs?, error?)` shape — attach an exception to a
`warn`/`info`/`debug`, not just `error`. `attrs` is
`Record<string, string | number | boolean | undefined>`; `undefined` values are dropped.

An `Error` is recorded as `exception.type` / `exception.message` / `exception.stacktrace`
on the OTLP record (per the OTel exception semantic convention); a non-`Error` throw is
coerced so at least `exception.message` is preserved.

Each call also prints a single human-readable console line — `[module] LEVEL message
{ ...attrs }` plus the raw error (so the runtime renders the full stack) — routed to
`console.debug` / `console.info` / `console.warn` / `console.error` by severity. Both
sinks share one level gate.

### Log level

Logs below the active level are dropped from **both** OTLP and the console. The level is
resolved fresh on every call, so changes take effect immediately:

1. `setLogLevel(level)` or `setupOtel({ logLevel })`.
2. `LOG_LEVEL` env var (`debug` | `info` | `warn` | `error` | `silent`).
3. Default: `info`.

Logger configuration is independent of `DEPLOYMENT_ENV`; that variable only supplies
OpenTelemetry resource metadata. Environment values are trimmed and case-insensitive. An
invalid `LOG_LEVEL` falls back to `info` and warns once per distinct value, while an invalid
programmatic value throws a `TypeError` immediately (useful for untyped JavaScript callers).

```ts
import { setLogLevel } from "@photon-ai/otel";

setLogLevel("warn"); // debug + info now suppressed everywhere
// LOG_LEVEL is used only when no programmatic level has been set
```

`"silent"` suppresses everything, including errors.

## Configuration

Standard OpenTelemetry exporter env vars take precedence over endpoint and
header options. Logger and deployment metadata variables follow the behavior
listed below:

| Variable                                  | Effect                                                  |
| ----------------------------------------- | ------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT`             | Base endpoint; `/v1/traces`, `/v1/logs`, and `/v1/metrics` auto-appended. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`      | Full traces URL (overrides the base for traces).        |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`        | Full logs URL (overrides the base for logs).            |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`     | Full metrics URL (overrides the base for metrics).      |
| `OTEL_EXPORTER_OTLP_HEADERS`              | `key=value,key=value` headers; merged with `options.headers` (env wins). |
| `OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS`     | Trace-, log-, or metric-specific headers; override generic and code headers. |
| `OTEL_METRIC_EXPORT_INTERVAL`             | Metric export interval in milliseconds. Defaults to `60000`. |
| `OTEL_METRIC_EXPORT_TIMEOUT`              | Metric export timeout in milliseconds. Defaults to `30000`. |
| `DEPLOYMENT_ENV`                          | Attached as `deployment.environment` resource attribute. Defaults to `development`; does not affect logging. |
| `LOG_LEVEL`                               | Minimum log level: `debug` \| `info` \| `warn` \| `error` \| `silent`. Used when no programmatic level is set; defaults to `info`. |

## Automatic fetch instrumentation

`setupOtel()` instruments outbound `fetch` to emit a CLIENT span per request, carrying W3C
`traceparent` (and baggage) headers so traces continue across services. Spans are named by HTTP
method (`GET`, `POST`, …) and carry `http.request.method`, `url.full`, `server.address`,
`server.port`, and `http.response.status_code`. This covers **outbound** requests only — inbound
`Bun.serve`/Elysia server spans are separate (see [Framework integration](#framework-integration)).

The strategy depends on the runtime (`mode: "auto"`, the default):

- **Node** uses the official `@opentelemetry/instrumentation-undici` (Node's `fetch` is undici-backed).
  It captures all undici traffic — not just `globalThis.fetch` — emits the full HTTP-client semantic
  conventions (`url.scheme`, `url.path`, `network.peer.*`, `user_agent.original`, …), and never
  monkey-patches the global. It ships as an optional dependency; if it isn't installed, the library
  falls back to the global wrap.
- **Bun** wraps `globalThis.fetch` directly. Bun's native `fetch` emits no `diagnostics_channel`
  events, so `@opentelemetry/instrumentation-undici` / `-http` produce no spans there — wrapping the
  global is the only mechanism that works.

Options (`instrumentFetch`):

- **`true` / `false`:** force on (even without an endpoint) / off. Defaults to on when a traces
  endpoint is configured.
- **`mode`:** `"auto"` (default — native on Node, wrap on Bun) or `"global"` (wrap on both runtimes).
  Choose `"global"` when you want identical spans everywhere and the built-in PII scrubbing of error
  messages kept on Node (see caveats).
- **`ignore`:** `instrumentFetch: { ignore: (url) => url.includes("/healthz") }`. Your own OTLP
  endpoint is always excluded automatically, so the exporter never traces itself.
- **`redactUrl`:** `instrumentFetch: { redactUrl: (url) => sanitizeUrl(url, { params: ["token"] }) }`
  rewrites the URL stored as `url.full`, so you keep the span but drop secrets from the query string or
  path. On Node it forces the `globalThis.fetch` wrap (undici can't rewrite `url.full`).
- **`record`:** opt-in structured request/response logs linked to the fetch span. Select
  `{ preset: "bounded" }`, `{ preset: "full" }`, or `{ preset: "custom" }` explicitly.
  Recording forces the wrapper on Node and requires a logs exporter.

### Request and response recording

Recording is disabled by default. Select a preset; `record: true` is invalid:

```ts
setupOtel({
  serviceName: "orders-api",
  endpoint: "http://localhost:4318",
  instrumentFetch: {
    record: { preset: "bounded" },
  },
});
```

| Setting | `bounded` | `full` | `custom` |
| --- | --- | --- | --- |
| Body bytes per direction | 1 MiB | Unlimited | Unlimited |
| Body capture time per direction | 30 seconds | Unlimited | Unlimited |
| Concurrent recorded fetches per wrapper | 32 | Unlimited | Unlimited |
| Headers | Allowlist | All | All |
| Custom parsers | Not supported | Not supported | Optional |

All presets support `maxBodyBytes`, `bodyTimeoutMs`, `maxConcurrentCaptures`, and
`headers` overrides. `Infinity` removes a numerical limit. The bounded header
allowlist is `accept`, `content-type`, `content-length`, `x-request-id`, `traceparent`,
and `retry-after`; override it with header names or `"all"`.

Only `custom` accepts parsers, which receive the entire request/response snapshot:

```ts
const debugFetch = createInstrumentedFetch(undefined, {
  record: {
    preset: "custom", // Full defaults; add limits if desired.
    parseRequest: (request) => ({ ...request, source: "orders-client" }),
    parseResponse: (response) => {
      const isJson = response.headers["content-type"]?.some(
        (value) => value.includes("application/json")
      );
      if (!isJson || !response.capture.complete || response.body?.encoding !== "utf8") {
        return response;
      }
      return { ...response, parsedBody: JSON.parse(response.body.data) };
    },
  },
});
```

Use `setupOtel({ ..., instrumentFetch: false })` when instrumenting clients separately.
Calling a wrapper again does not replace its existing configuration.

Without a parser, bodies stay raw: lossless UTF-8 or base64, never automatic JSON,
form, or SSE parsing. Custom parsers may be async and must return JSON-compatible
values. `parserTimeoutMs` defaults to 5 seconds. Parser failures default to raw
fallback plus error details; use `onParserError: "omit"` when parsers remove
sensitive content. Only `custom` accepts these parser settings.

Records are DEBUG OTLP logs named `photon.fetch.request`, `photon.fetch.response`,
and `photon.fetch.error`, with the fetch span's trace/span IDs. They do not print
to the console and are independent of `createLogger()`'s log level. Bodies are
read from clones in the background; the application receives the original response
without waiting for recording. `shutdown()` drains pending records before exporter
shutdown. Standalone instrumentation can call `await flushFetchRecords()` before
shutting down its own providers; this drains capture, not the exporters themselves.

`full` and `custom` collect all Fetch-visible headers, including credentials and
cookies, and may buffer large or never-ending bodies. They are explicit debugging
choices. Records identify incomplete captures and their reasons; full capture is
limited to Fetch-visible data and cannot guarantee delivery past process crashes or
backend limits. See the [fetch instrumentation guide](docs/guides/fetch-instrumentation.mdx)
for the record format, limits, parser failure behavior, and shutdown details.

Caveats:

- **Telemetry differs by runtime under `"auto"`.** undici (Node) emits richer attributes and follows
  HTTP semconv for span status — a 2xx client span is left `UNSET`, and only `5xx`/network failures are
  marked `ERROR`; the Bun wrap marks all `4xx`/`5xx` as `ERROR`. The Bun wrap also scrubs PII from the
  error message attached to span status — **undici does not**. Use `mode: "global"` for parity.
- **`url.full` includes the query string** on both. If your URLs carry secrets there, strip them with
  `redactUrl` (keeps the span) or drop the request with `ignore`.
- **Native fetch tracing needs Node ≥ 20.6** (the undici instrumentation's floor); older 20.x falls
  back to the global wrap.

`setupOtel()` also installs a global W3C trace-context + baggage propagator (previously none was
registered) — that is what makes the outbound `traceparent` injection, and any manual propagation,
actually take effect.

## Instrumenting a specific fetch (SDKs)

Sometimes you don't want to touch `globalThis.fetch` — you just want one SDK's outbound calls traced.
`createInstrumentedFetch(baseFetch?, options?)` returns a **new** fetch (CLIENT spans + W3C
`traceparent` injection) wrapping `baseFetch` (default `globalThis.fetch`, read at call time) **without
mutating the global**. Pass it wherever an SDK accepts a `fetch`:

```ts
import { createInstrumentedFetch } from "@photon-ai/otel";
import OpenAI from "openai";

const client = new OpenAI({
  // tag every span from this SDK so it's distinguishable from other traffic
  fetch: createInstrumentedFetch(undefined, {
    attributes: { "peer.service": "openai" },
  }),
});
```

- Returns a fetch function directly — there's no global lifecycle, so no `unpatch()` handle.
- Idempotent: passing an already-instrumented fetch returns it unchanged.
- `options`: `ignore: (url) => boolean` skips spans for some URLs; `attributes` merges static attributes
  into every span (the practical way to tell different SDKs' spans apart); `redactUrl: (url) => string`
  rewrites `url.full` to strip secrets (pair with `sanitizeUrl`).
- Always uses the wrapper technique, so it behaves identically on Bun and Node (the native undici
  instrumentation can't target a single instance).

**Avoid double-counting on Node.** If `setupOtel()`'s global fetch instrumentation is active (the
default on Node uses undici, which captures *all* undici traffic), an SDK request made through a
per-instance wrapper is recorded **twice** — once by the wrapper, once by undici. When instrumenting
SDKs per-instance, disable the global path with `setupOtel({ instrumentFetch: false })` (or reserve
per-instance wrapping for SDKs you accept doubling on). **Bun has no such issue** — its global wrap only
affects `globalThis.fetch`, so a separately-passed instrumented fetch is counted once.

## Scoped mode (embedding in a library)

By default `setupOtel()` registers the process-global OpenTelemetry tracer/logger/meter providers — the
convenient app-level setup. If you're building a **library** that ships its own telemetry, that would
take over the host application's OpenTelemetry. Pass `register: false` to run **scoped**:

```ts
const otel = setupOtel({ serviceName: "my-lib", register: false });

// withSpan / createLogger emit into the library's own providers...
await withSpan("work", async () => {
  /* ... */
});
// ...and the host app's global tracer/logger/meter providers are left untouched.
```

In scoped mode:

- **No global takeover.** `setupOtel()` does not register its tracer, logger, or meter provider globally;
  the library's spans, logs, and metrics flow to its own providers while the host keeps its global OTel.
- **The top-level helpers still work** — `withSpan`, `createLogger`, and `createInstrumentedFetch` resolve
  through the library's providers automatically.
- **Shared context is preserved.** A W3C propagator and an `AsyncLocalStorageContextManager` are installed
  only if absent, so span nesting and `traceparent` propagation work — and if the host already set them, the
  library shares the host's (spans nest across the boundary).
- **Auto fetch instrumentation defaults off** (wrapping `globalThis.fetch` is process-wide, and native undici
  can only read the global provider). Trace a specific client with `createInstrumentedFetch()` instead.
- **The handle owns metric lookup.** Use `otel.getMeter(name)` for the common path; it always resolves through
  this setup's provider, including in scoped mode.
- **The handle exposes the providers** — `otel.tracerProvider`, `otel.loggerProvider`, and `otel.meterProvider`
  — as advanced integration escape hatches.

## Running on Node vs Bun

The same code runs unmodified on both. Pick whichever you prefer:

```bash
bun run src/server.ts
# or
node --experimental-strip-types src/server.ts
```

The package uses `process.env` (not `Bun.env`) and `AsyncLocalStorageContextManager` (backed by `async_hooks`), both of which are supported natively by Bun and Node ≥ 20.

The one runtime-specific behavior is fetch instrumentation — native undici on Node, a `globalThis.fetch` wrap on Bun (see [Automatic fetch instrumentation](#automatic-fetch-instrumentation)). Set `instrumentFetch: { mode: "global" }` for identical behavior on both.

For Bun consumers, the `exports` map points at the TypeScript source via the `bun` condition for faster cold starts during dev. Node consumers get the pre-built ESM bundle.

## Why HTTP exporters only?

- Bun's gRPC support is incomplete in some paths — HTTP is reliable everywhere.
- JSON-over-HTTP is trivial to debug with `curl` and a packet sniffer.
- One fewer transport keeps the dependency surface small.

If you need gRPC, instantiate your own exporter and processor with `@opentelemetry/api` directly — `setupOtel()` is opinionated, not a wall.

## Framework integration

This package is framework-agnostic. For Elysia.js (Bun-native), see the [`elysiajs-otel` skill](https://github.com/anthropics/claude-code) for a recipe combining `@photon-ai/otel` with `@elysiajs/opentelemetry` auto-instrumentation. A dedicated `@photon-ai/otel-elysia` package may follow.

## Releasing

Every push to `main` publishes a staging build, `X.Y.Z-staging.<run>.<attempt>`,
to npm under the `staging` dist-tag, and stores its `X.Y.Z` production candidate
on an `otel-staging-*` prerelease. `X.Y.Z` is computed from the pull requests
merged since the latest `vX.Y.Z` tag, by their Conventional Commits titles: a
`feat` raises the minor version, a breaking change (`type!:` or a
`BREAKING CHANGE` footer) the major version, and anything else the patch
version. `Release-As: X.Y.Z` in a pull request description asks for at least
that version. The `package.json` version stays `0.0.0`; do not bump it.

To release, run **Promote to production** with the staging version (blank
promotes the current `staging` tag) and approve the `production` deployment. It
publishes the stored candidate under `latest` without rebuilding and tags
`vX.Y.Z`. Both workflows publish through npm trusted publishing; see buildspace's
[package stage and promote](https://github.com/photon-hq/buildspace#package-stage-and-promote)
workflows.

## License

Apache-2.0
