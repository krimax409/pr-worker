import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { chmod } from 'node:fs/promises';
import type { Config, selectModel } from './policy.ts';
type Choice = ReturnType<typeof selectModel>;
export const route = (p: Config['provider']['protocol']) =>
  p === 'anthropic' ? '/messages' : p === 'responses' ? '/responses' : '/chat/completions';
type Meter = {
  requests: number;
  rejected: number;
  reserved: number;
  status: number;
  reason?: string;
};
export async function broker(
  socket: string,
  cfg: Config,
  model: Choice,
  key: string,
  signal: AbortSignal,
  upstream?: string,
) {
  const routePath = route(cfg.provider.protocol);
  const meter: Meter = { requests: 0, rejected: 0, reserved: 0, status: 0 };
  const bound =
    model.inputPrice !== undefined && model.outputPrice !== undefined
      ? (model.context * model.inputPrice + model.output * model.outputPrice) / 1e6
      : null;
  if (cfg.limits.cost > 0 && bound === null && !cfg.limits.hardCap)
    throw Error('Budget needs price bounds or a provider-enforced key cap');
  const endpoint = upstream ?? cfg.provider.url;
  if (upstream && !/^http:\/\/127\.0\.0\.1:\d+(?:\/[-\w/]+)?$/.test(upstream))
    throw Error('Test transport is loopback-only');
  let busy = false;
  const server = createServer(async (req, res) => {
    const reject = (s: number, msg: string) => {
      meter.rejected++;
      meter.reason = msg;
      res.writeHead(s, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: msg, type: 'pr-worker_policy' } }));
    };
    if (signal.aborted || req.method !== 'POST' || req.url !== '/v1' + routePath || busy)
      return reject(403, 'Request not permitted');
    if (meter.requests >= cfg.limits.steps + cfg.limits.attempts - 1)
      return reject(403, 'Model request limit exceeded');
    if (cfg.limits.cost && bound !== null && meter.reserved + bound > cfg.limits.cost + 1e-10)
      return reject(403, 'Budget reservation exceeded');
    busy = true;
    const c = new AbortController();
    const abort = () => c.abort();
    signal.addEventListener('abort', abort, { once: true });
    res.on('close', () => {
      if (!res.writableEnded) c.abort();
    });
    try {
      const parts: Buffer[] = [];
      let n = 0;
      for await (const s of req) {
        n += s.length;
        if (n > 3e6) return reject(413, 'Request too large');
        parts.push(s);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(parts).toString());
      } catch {
        return reject(400, 'Malformed request');
      }
      // For priced text requests, refuse wire inputs whose deliberately conservative
      // full UTF-8 envelope + framing allowance exceeds the advertised context.
      // Media and proprietary metering need the distinct provider-enforced key cap.
      if (
        cfg.limits.cost &&
        !cfg.limits.hardCap &&
        ((Object.hasOwn(body, 'n') && body.n !== 1) ||
          (Object.hasOwn(body, 'best_of') && body.best_of !== 1) ||
          n + 1024 > model.context ||
          model.images ||
          /"(?:image_url|input_image|image|audio|file_data|file_id)"\s*:/.test(
            JSON.stringify(body),
          ))
      )
        return reject(403, 'Cannot reserve this input within the configured text budget');
      if (body.model !== model.id) return reject(403, 'Unexpected model');
      if (cfg.provider.protocol === 'responses') {
        body.max_output_tokens = Math.min(
          Number(body.max_output_tokens) || model.output,
          model.output,
        );
        body.store = false;
      } else if (cfg.provider.protocol === 'anthropic') {
        body.max_tokens = Math.min(Number(body.max_tokens) || model.output, model.output);
      } else {
        const k = Object.hasOwn(body, 'max_completion_tokens')
          ? 'max_completion_tokens'
          : 'max_tokens';
        body[k] = Math.min(Number(body[k]) || model.output, model.output);
      }
      meter.requests++;
      if (bound !== null) meter.reserved += bound;
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json',
        ...cfg.provider.headers,
      };
      if (cfg.provider.protocol === 'anthropic') headers['anthropic-version'] = '2023-06-01';
      if (key) headers[cfg.provider.authHeader] = cfg.provider.authPrefix + key;
      const response = await fetch(endpoint + routePath, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.any([c.signal, AbortSignal.timeout(cfg.provider.timeout * 1000)]),
      });
      meter.status = response.status;
      if (!response.ok) {
        await response.body?.cancel();
        const transient = [408, 429, 500, 502, 503, 504].includes(response.status);
        res.writeHead(response.status, {
          'content-type': 'application/json',
          ...(transient ? { 'retry-after': '1' } : {}),
        });
        res.end(
          JSON.stringify({
            error: { message: 'Provider HTTP ' + response.status, type: 'provider_error' },
          }),
        );
        return;
      }
      res.writeHead(200, {
        'content-type': response.headers.get('content-type') ?? 'text/event-stream',
        'cache-control': 'no-store',
      });
      if (response.body) await pipeline(Readable.fromWeb(response.body as never), res);
      else res.end();
    } catch {
      if (!res.headersSent) reject(502, 'Provider unavailable, timed out, or cancelled');
      else res.destroy();
    } finally {
      busy = false;
      signal.removeEventListener('abort', abort);
    }
  });
  server.requestTimeout = Math.min(300000, cfg.provider.timeout * 1000 + 10000);
  server.headersTimeout = 5000;
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(socket, ok);
  });
  await chmod(socket, 0o600);
  return {
    meter,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
