import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { metrics } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLogger,
  isOtelActive,
  photonInsightsOtlpConfig,
  setupOtel,
  withSpan,
} from "../src/index";

const PROJECT_ID = "pho_prj_00000000000000000000000001";
const API_KEY = "pho_sk_test_key";
const ENV_KEYS = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
  "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
  "OTEL_RESOURCE_ATTRIBUTES",
] as const;

interface CapturedRequest {
  authorization: string | undefined;
  body: Record<string, unknown>;
  method: string | undefined;
  url: string | undefined;
}

async function readJsonBody(
  request: IncomingMessage
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function startOtlpCaptureServer() {
  const received: CapturedRequest[] = [];
  const server = createServer(async (request, response) => {
    const body = await readJsonBody(request);
    received.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      body,
    });
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    received,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function collectAttributeKeys(payload: unknown): string[] {
  const keys: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (!node || typeof node !== "object") {
      return;
    }
    const record = node as Record<string, unknown>;
    if (Array.isArray(record.attributes)) {
      for (const attr of record.attributes) {
        if (
          attr &&
          typeof attr === "object" &&
          typeof (attr as { key?: unknown }).key === "string"
        ) {
          keys.push((attr as { key: string }).key);
        }
      }
    }
    for (const value of Object.values(record)) {
      visit(value);
    }
  };
  visit(payload);
  return keys;
}

function clearEnv(): void {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
}

describe("photonInsightsOtlpConfig", () => {
  it("builds traces and logs OTLP endpoints on https://api.photon.codes by default", () => {
    expect(
      photonInsightsOtlpConfig({
        projectId: PROJECT_ID,
        apiKey: API_KEY,
      })
    ).toEqual({
      tracesUrl: `https://api.photon.codes/v1/projects/${PROJECT_ID}/insights/otel/v1/traces`,
      logsUrl: `https://api.photon.codes/v1/projects/${PROJECT_ID}/insights/otel/v1/logs`,
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
  });

  it("normalizes trailing slashes on a custom gatewayUrl", () => {
    expect(
      photonInsightsOtlpConfig({
        projectId: PROJECT_ID,
        apiKey: `  ${API_KEY}  `,
        gatewayUrl: "https://api.staging.photon.codes///",
      })
    ).toEqual({
      tracesUrl: `https://api.staging.photon.codes/v1/projects/${PROJECT_ID}/insights/otel/v1/traces`,
      logsUrl: `https://api.staging.photon.codes/v1/projects/${PROJECT_ID}/insights/otel/v1/logs`,
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
  });

  it("rejects empty or unsafe projectId, apiKey, and gatewayUrl values", () => {
    expect(() =>
      photonInsightsOtlpConfig({ projectId: " ", apiKey: API_KEY })
    ).toThrow(TypeError);
    expect(() =>
      photonInsightsOtlpConfig({ projectId: "../other", apiKey: API_KEY })
    ).toThrow(TypeError);
    expect(() =>
      photonInsightsOtlpConfig({ projectId: PROJECT_ID, apiKey: "" })
    ).toThrow(TypeError);
    expect(() =>
      photonInsightsOtlpConfig({
        projectId: PROJECT_ID,
        apiKey: API_KEY,
        gatewayUrl: "ftp://api.photon.codes",
      })
    ).toThrow(TypeError);
    expect(() =>
      photonInsightsOtlpConfig({
        projectId: PROJECT_ID,
        apiKey: API_KEY,
        gatewayUrl: "https://api.photon.codes?token=secret",
      })
    ).toThrow(TypeError);
  });
});

describe("setupOtel with Photon Insights", () => {
  beforeEach(() => {
    clearEnv();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (isOtelActive()) {
      await setupOtel({ serviceName: "cleanup" }).shutdown();
    }
    metrics.disable();
    clearEnv();
  });

  it("exports traces and logs to Photon Insights with Bearer auth and zero photon.* attributes", async () => {
    const gateway = await startOtlpCaptureServer();
    try {
      const otel = setupOtel({
        serviceName: "agent-worker",
        insights: {
          projectId: PROJECT_ID,
          apiKey: API_KEY,
          gatewayUrl: `${gateway.origin}/`,
        },
      });

      const log = createLogger("agent");
      await withSpan(
        "agent.turn",
        {
          "gen_ai.conversation.id": "pho_spc_001",
          "messaging.message.id": "pho_msg_001",
        },
        async () => {
          log.info("turn complete", { step: 1 });
          await Promise.resolve();
        }
      );

      await otel.shutdown();

      const paths = gateway.received.map((req) => req.url).sort();
      expect(paths).toEqual([
        `/v1/projects/${PROJECT_ID}/insights/otel/v1/logs`,
        `/v1/projects/${PROJECT_ID}/insights/otel/v1/traces`,
      ]);
      expect(
        gateway.received.every(
          (req) => req.authorization === `Bearer ${API_KEY}`
        )
      ).toBe(true);

      const photonKeys = gateway.received
        .flatMap((req) => collectAttributeKeys(req.body))
        .filter((key) => key.startsWith("photon."));
      expect(photonKeys).toEqual([]);
    } finally {
      await gateway.close();
    }
  });

  it("fans out to both a third-party collector and Photon Insights without cross-pollinating headers or vendor attributes", async () => {
    const collector = await startOtlpCaptureServer();
    const gateway = await startOtlpCaptureServer();
    try {
      const otel = setupOtel({
        serviceName: "dual-export-agent",
        endpoint: collector.origin,
        headers: { Authorization: "Basic third-party" },
        insights: {
          projectId: PROJECT_ID,
          apiKey: API_KEY,
          gatewayUrl: gateway.origin,
        },
      });

      await withSpan(
        "ai.generateText",
        { "gen_ai.conversation.id": "pho_spc_002" },
        () => "ok"
      );
      await otel.shutdown();

      expect(
        collector.received.map((req) => [req.url, req.authorization])
      ).toEqual([["/v1/traces", "Basic third-party"]]);
      expect(
        gateway.received.map((req) => [req.url, req.authorization])
      ).toEqual([
        [
          `/v1/projects/${PROJECT_ID}/insights/otel/v1/traces`,
          `Bearer ${API_KEY}`,
        ],
      ]);
      const collectorPhotonKeys = collector.received
        .flatMap((req) => collectAttributeKeys(req.body))
        .filter((key) => key.startsWith("photon."));
      expect(collectorPhotonKeys).toEqual([]);
    } finally {
      await Promise.all([collector.close(), gateway.close()]);
    }
  });

  it("validates insights options before changing active state", () => {
    expect(() =>
      setupOtel({
        serviceName: "invalid-insights",
        insights: { projectId: "", apiKey: API_KEY },
      })
    ).toThrow(TypeError);
    expect(isOtelActive()).toBe(false);
  });
});
