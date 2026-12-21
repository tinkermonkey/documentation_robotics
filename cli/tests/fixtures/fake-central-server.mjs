/**
 * A fake `startCentralServer` for `serve-entry` (DR_SERVE_TEST_STARTER): listens on the port it is
 * given, answers /health as `CentralHealth` (pid and serverId only with the token) and reports no
 * activity, so the process's record, its /health and its idle exit can be tested without the real
 * server. It hands over like the real one (`POST /server/handover`, #2369); with
 * DR_FAKE_BUSY_REQUESTS=<n> it reports that many requests in flight, so a handover waits and is kept.
 */

import { createServer } from "node:http";

export async function startCentralServer(options) {
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let handoverState = "open";
  const busyRequests = Number(process.env.DR_FAKE_BUSY_REQUESTS ?? 0);
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/server/handover") {
      if (req.headers.authorization !== `Bearer ${options.token}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const { waitMs } = JSON.parse(raw || "{}");
        options.onHandover({ waitMs: waitMs ?? 0 }).then(
          (result) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(result));
          },
          (error) => {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: String(error?.message ?? error) }));
          }
        );
      });
      return;
    }
    if (req.url !== "/health") lastActivityAt = Date.now();
    if (req.url === "/health") {
      const authorized = req.headers.authorization === `Bearer ${options.token}`;
      const body = authorized
        ? {
            status: "ok",
            cliVersion: "fake",
            serverId: options.serverId,
            pid: process.pid,
            launcherPid: options.launcherPid,
            farmRoot: options.farm.root,
            clients: 0,
            loadedCheckouts: 0,
            ...(options.onHandover ? { handover: true } : {}),
          }
        : { status: "ok", cliVersion: "fake", ...(options.onHandover ? { handover: true } : {}) };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });
  return {
    port: options.port,
    activity: () => ({ clients: 0, mcpSessions: 0, drBotTurns: 0, lastActivityAt, requestsInFlight: busyRequests }),
    setHandoverState: (state) => {
      handoverState = state;
    },
    handoverState: () => handoverState,
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
