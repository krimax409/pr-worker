import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
export async function mockProvider(
  reply: (
    body: Record<string, any>,
    n: number,
  ) => { message?: string; tool?: { name: string; args: object }; status?: number } = () => ({
    message: 'Reviewed the fixture.',
  }),
) {
  const seen: {
    path: string;
    model: string;
    tools: string[];
    key: boolean;
    effort?: string;
    images?: boolean;
  }[] = [];
  const s = createServer(async (q, r) => {
    if (q.method !== 'POST') {
      r.writeHead(405).end();
      return;
    }
    let text = '';
    for await (const c of q) {
      text += c;
      if (text.length > 3e6) {
        r.writeHead(413).end();
        return;
      }
    }
    const b = JSON.parse(text);
    const path = q.url ?? '';
    seen.push({
      path,
      model: b.model,
      effort: b.reasoning_effort ?? b.reasoning?.effort ?? b.output_config?.effort,
      images: /data:image\/png|image\/png/.test(text),
      tools: (b.tools ?? []).map((t: any) => t.function?.name ?? t.name),
      key:
        q.headers.authorization === 'Bearer fixture-key' ||
        q.headers['x-api-key'] === 'fixture-key',
    });
    const y = reply(b, seen.length);
    if (y.status) {
      r.writeHead(y.status, { 'content-type': 'application/json' }).end(
        JSON.stringify({ error: { message: 'fixture error' } }),
      );
      return;
    }
    if (b.stream !== true && path.endsWith('/chat/completions')) {
      r.writeHead(200, { 'content-type': 'application/json' });
      r.end(
        JSON.stringify({
          id: 'chatcmpl-demo',
          object: 'chat.completion',
          created: 123,
          model: b.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: y.message ?? '' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 110, completion_tokens: 12, total_tokens: 122 },
        }),
      );
      return;
    }
    r.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const msg = y.message ?? '',
      tool = y.tool;
    const data = (v: unknown, e?: string) =>
      r.write((e ? 'event: ' + e + '\n' : '') + 'data: ' + JSON.stringify(v) + '\n\n');
    if (path.endsWith('/chat/completions')) {
      const chunk = (delta: object, finish_reason: string | null = null) => ({
        id: 'chatcmpl-demo',
        object: 'chat.completion.chunk',
        created: 123,
        model: b.model,
        choices: [{ index: 0, delta, finish_reason }],
      });
      data(chunk({ role: 'assistant' }));
      if (tool)
        data(
          chunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_demo_' + seen.length,
                type: 'function',
                function: { name: tool.name, arguments: JSON.stringify(tool.args) },
              },
            ],
          }),
        );
      else data(chunk({ content: msg }));
      data({
        ...chunk({}, tool ? 'tool_calls' : 'stop'),
        usage: { prompt_tokens: 110, completion_tokens: 12, total_tokens: 122 },
      });
      r.end('data: [DONE]\n\n');
    } else if (path.endsWith('/messages')) {
      const send = (type: string, other: object) => data({ type, ...other }, type);
      send('message_start', {
        message: {
          id: 'msg_fx',
          type: 'message',
          role: 'assistant',
          content: [],
          model: b.model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 110, output_tokens: 1 },
        },
      });
      if (tool) {
        send('content_block_start', {
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'toolu_' + seen.length,
            name: tool.name,
            input: {},
          },
        });
        send('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.args) },
        });
      } else {
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: msg } });
      }
      send('content_block_stop', { index: 0 });
      send('message_delta', {
        delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 12 },
      });
      send('message_stop', {});
      r.end();
    } else if (path.endsWith('/responses')) {
      const base = {
        id: 'resp_fx',
        object: 'response',
        created_at: 123,
        model: b.model,
        output: [],
        status: 'in_progress',
      };
      let i = 0;
      const ev = (type: string, more: object) =>
        data({ type, sequence_number: i++, ...more }, type);
      const item = {
        id: 'msg_fx',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: msg, annotations: [] }],
      };
      ev('response.created', { response: base });
      let completed: unknown = item;
      if (tool) {
        const id = 'fc_demo_' + seen.length,
          call = 'call_demo_' + seen.length;
        const fc = {
          type: 'function_call',
          name: tool.name,
          call_id: call,
          id,
          arguments: JSON.stringify(tool.args),
          status: 'completed',
        };
        ev('response.output_item.added', {
          output_index: 0,
          item: { ...fc, status: 'in_progress', arguments: '' },
        });
        ev('response.function_call_arguments.delta', {
          output_index: 0,
          item_id: id,
          delta: fc.arguments,
        });
        ev('response.function_call_arguments.done', {
          output_index: 0,
          item_id: id,
          name: tool.name,
          arguments: fc.arguments,
        });
        ev('response.output_item.done', { output_index: 0, item: fc });
        completed = fc;
      } else {
        ev('response.output_item.added', {
          output_index: 0,
          item: { ...item, status: 'in_progress', content: [] },
        });
        ev('response.content_part.added', {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        });
        ev('response.output_text.delta', {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: msg,
          logprobs: [],
        });
        ev('response.output_text.done', {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          text: msg,
          logprobs: [],
        });
        ev('response.content_part.done', {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          part: item.content[0],
        });
        ev('response.output_item.done', { output_index: 0, item });
      }
      ev('response.completed', {
        response: {
          ...base,
          status: 'completed',
          output: [completed],
          usage: {
            input_tokens: 110,
            output_tokens: 12,
            total_tokens: 122,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        },
      });
      r.end();
    } else {
      r.end();
    }
  });
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  return {
    url: 'http://127.0.0.1:' + (s.address() as AddressInfo).port + '/custom/v1',
    seen,
    close: async () => {
      s.closeAllConnections();
      await new Promise<void>((ok) => s.close(() => ok()));
    },
  };
}
