import { createLocalBridgeServer } from "./bridge-server.js";
import { DEFAULT_BRIDGE_PORT, type BridgeLogEntry } from "./types.js";

const rawPort = process.env["ACADEMIC_OS_BRIDGE_PORT"];
const port =
  rawPort !== undefined && rawPort.trim().length > 0
    ? Number.parseInt(rawPort, 10)
    : DEFAULT_BRIDGE_PORT;

const sessionFilePath = process.env["ACADEMIC_OS_PRODUCER_SESSION_FILE"];

const server = createLocalBridgeServer({
  port,
  allowDynamicPortFallback: true,
  ...(sessionFilePath !== undefined && sessionFilePath.trim().length > 0
    ? { producerSessionFilePath: sessionFilePath.trim() }
    : {}),
  logSink: {
    write(entry: BridgeLogEntry): void {
      process.stdout.write(`${JSON.stringify(entry)}\n`);
    },
  },
});

const shutdown = async (signal: string): Promise<void> => {
  process.stdout.write(
    `${JSON.stringify({ event: "cli.shutdown_signal", signal, timestamp: new Date().toISOString() })}\n`,
  );
  await server.stop();
  process.exit(0);
};

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});

const address = await server.start();
process.stdout.write(
  `${JSON.stringify({
    event: "cli.ready",
    host: address.host,
    port: address.port,
    httpUrl: address.httpUrl,
    wsUrl: address.wsUrl,
    bridgeSessionId: server.getBridgeSessionId(),
    producerSessionFilePath: server.getProducerSessionFilePath() ?? null,
    timestamp: new Date().toISOString(),
  })}\n`,
);
