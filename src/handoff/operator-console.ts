import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ControlManager } from "./control-manager.js";
import { parseOperatorCommand } from "./operator-command.js";

function consolePage(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Automation Operator Handoff</title>
    <style>
      body { font-family: system-ui, sans-serif; max-width: 980px; margin: 32px auto; padding: 0 18px; color: #172033; }
      .panel { border: 1px solid #c7ced8; border-radius: 10px; padding: 18px; margin: 16px 0; }
      label { display: block; font-weight: 650; margin-top: 10px; }
      input, select, textarea { width: 100%; padding: 8px; box-sizing: border-box; }
      button { padding: 9px 14px; margin-top: 12px; cursor: pointer; }
      img { width: 100%; border: 1px solid #ccd2db; }
      pre { white-space: pre-wrap; background: #f5f7fa; padding: 12px; }
    </style>
  </head>
  <body>
    <h1>Live session handoff</h1>
    <p>This console operates the exact browser page paused by the automation.</p>
    <section class="panel"><h2>Intervention</h2><pre id="state">Loading...</pre><img id="screen" alt="Current paused browser screen"></section>
    <section class="panel">
      <h2>Manual action</h2>
      <label for="action">Action</label><select id="action"><option>click</option><option>fill</option><option>note</option></select>
      <label for="kind">Locator kind</label><select id="kind"><option>role</option><option>label</option><option>text</option><option>placeholder</option></select>
      <label for="role">Role (when kind is role)</label><input id="role" value="button">
      <label for="target">Accessible name or text</label><input id="target">
      <label for="value">Fill value or operator note</label><input id="value">
      <button id="send">Run manual action</button>
    </section>
    <section class="panel"><button id="resume">Return control to automation</button></section>
    <script>
      async function refresh() {
        const response = await fetch('/api/state');
        const state = await response.json();
        document.querySelector('#state').textContent = JSON.stringify(state, null, 2);
        document.querySelector('#screen').src = '/api/screenshot?' + Date.now();
      }
      document.querySelector('#send').addEventListener('click', async () => {
        const action = document.querySelector('#action').value;
        const kind = document.querySelector('#kind').value;
        const role = document.querySelector('#role').value;
        const targetValue = document.querySelector('#target').value;
        const value = document.querySelector('#value').value;
        const target = action === 'note' ? undefined : { kind, value: targetValue, role: kind === 'role' ? role : undefined, exact: true };
        const command = action === 'note'
          ? { action, note: value }
          : action === 'fill'
            ? { action, target, value }
            : { action, target };
        await fetch('/api/action', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(command) });
        await refresh();
      });
      document.querySelector('#resume').addEventListener('click', async () => {
        await fetch('/api/resume', { method: 'POST' });
        await refresh();
      });
      refresh();
    </script>
  </body>
</html>`;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }
  const source = Buffer.concat(chunks).toString("utf8") || "{}";
  return JSON.parse(source) as Record<string, unknown>;
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

export async function startOperatorConsole(
  controlManager: ControlManager,
  port = 4174
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(consolePage());
        return;
      }

      if (request.method === "GET" && request.url === "/api/state") {
        sendJson(response, 200, controlManager.getState());
        return;
      }

      if (request.method === "GET" && request.url?.startsWith("/api/screenshot")) {
        const screenshotPath = controlManager.getState().request?.screenshotPath;
        if (!screenshotPath) {
          sendJson(response, 404, { error: "No intervention screenshot is available." });
          return;
        }
        response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        createReadStream(screenshotPath).pipe(response);
        return;
      }

      if (request.method === "POST" && request.url === "/api/action") {
        const command = parseOperatorCommand(await readJson(request));
        await controlManager.performHumanAction(command);
        sendJson(response, 200, { ok: true });
        return;
      }

      if (request.method === "POST" && request.url === "/api/resume") {
        await controlManager.resume();
        sendJson(response, 200, { ok: true });
        return;
      }

      sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Operator console did not bind to a TCP port.");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    })
  };
}
