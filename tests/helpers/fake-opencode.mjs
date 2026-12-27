// Speaks the part of the OpenCode 2 server API that the service uses. The API key selects the behaviour:
// ok | limit-after-<n> prompts | hang | silent (never answers nor stops) | crash
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import path from 'node:path';

const mode = process.env.OPENCODE_API_KEY;
if (mode === 'crash') process.exit(3);
appendFileSync(path.join(process.env.HOME, 'starts'), `${process.pid}\n`);
const expected = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString('base64')}`;
const sessions = new Map();
let prompts = 0;
let ids = 0;
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    const json = (body, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== expected) return json({}, 401);
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/session') {
      const id = `ses_${++ids}`;
      sessions.set(id, []);
      return json({ data: { id } });
    }
    const [, id, action] = /^\/api\/session\/(ses_\d+)\/(\w+)$/.exec(url.pathname) ?? [];
    const log = sessions.get(id);
    if (!log) return json({}, 404);
    const add = (message) => log.unshift({ id: `msg_${++ids}`, time: { created: 1 }, ...message });
    const idle = (outcome) => add({ type: 'idle', outcome });
    if (action === 'model') { log.variant = body.model.variant; return json({}); }
    if (mode === 'silent' && action !== 'message') return json({ data: {} });
    if (action === 'interrupt') { if (log[0]?.type !== 'idle') idle('interrupted'); return json({ interrupted: true }); }
    if (action === 'prompt') {
      add({ type: 'user', text: body.text });
      const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } };
      const limit = /^limit-after-(\d+)$/.exec(mode);
      if (limit && ++prompts > Number(limit[1])) {
        add({ type: 'assistant', content: [], retry: { attempt: 1, at: 1, error: { type: 'provider.go-active', message: 'OpenCode Go is active.', status: 429, response: { body: '{"error":{"type":"FreeLimitGoActiveError","message":"Free usage limit reached."}}' }, retryAfterMs: 3_600_000 } } });
      } else if (mode === 'hang' && !body.text.includes('Time is up')) {
        add({ type: 'assistant', content: [{ type: 'reasoning', text: 'half a thought' }], tokens });
      } else {
        const text = body.text.includes('### Finding') ? '{"verdict":"keep","why":"src/main.ts:9"}'
          : body.text.includes('half a thought') ? `{"findings":[{"path":"src/main.ts","line":9,"severity":"low","title":"from notes","body":"${log.variant}"}]}`
          : '{"findings":[]}';
        add({ type: 'assistant', content: [{ type: 'text', text }], finish: 'stop', tokens });
        idle('succeeded');
      }
      return json({ data: {} });
    }
    if (action === 'message') return json({ data: log.slice(0, Number(url.searchParams.get('limit'))), cursor: { next: null } });
    return json({}, 404);
  });
});
server.listen(0, '127.0.0.1', () => console.log(`server listening on http://127.0.0.1:${server.address().port}`));
