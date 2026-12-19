const http = require('node:http');
const { randomBytes, timingSafeEqual } = require('node:crypto');

function same(a, b) { return typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b)); }
async function startGateway({ nextPort, bridge }) {
  const secret = randomBytes(32).toString('hex');
  let origin;
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, origin || 'http://127.0.0.1');
    if (parsed.pathname === '/__hrms_start/' + secret && req.method === 'GET') {
      res.writeHead(302, { 'Set-Cookie': `hrms_desktop_gate=${secret}; HttpOnly; SameSite=Strict; Path=/`, Location: '/login', 'Cache-Control': 'no-store' }); res.end(); return;
    }
    const cookie = (req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('hrms_desktop_gate='))?.slice(18);
    if (!same(cookie, secret) || req.headers.host !== new URL(origin).host || req.headers.origin && req.headers.origin !== origin || ['cross-site','same-site'].includes(req.headers['sec-fetch-site'])) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('Open HRMS from the desktop application.'); return;
    }
    let decodedPath;
    try { decodedPath = decodeURIComponent(parsed.pathname); } catch { res.writeHead(400); res.end(); return; }
    if (decodedPath.startsWith('/uploads/')) {
      res.writeHead(302, { Location: new URL(parsed.pathname + parsed.search, bridge.service.server).href, 'Cache-Control':'no-store' });
      res.end(); return;
    }
    if (/^\/api(?:\/|$)/.test(decodedPath)) {
      let size = 0; const chunks = [];
      try {
        for await (const chunk of req) { size += chunk.length; if (size > 50 * 1024 * 1024) throw new Error('Upload exceeds 50 MB'); chunks.push(chunk); }
        const result = await bridge.handle({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(result.status, { ...result.headers, 'Cache-Control': 'no-store' }); res.end(result.body);
      } catch (e) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: e.message })); }
      return;
    }
    // Only UI assets/routes go to Next. Its API handlers never execute locally.
    const headers = { ...req.headers, host: `127.0.0.1:${nextPort}`, 'accept-encoding': 'identity' };
    delete headers.cookie;
    const upstream = http.request({ hostname: '127.0.0.1', port: nextPort, path: req.url, method: req.method, headers }, reply => {
      const output = { ...reply.headers }; delete output['set-cookie'];
      res.writeHead(reply.statusCode, output); reply.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end('The local HRMS interface is starting. Please retry.'); });
    req.pipe(upstream);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, startUrl: `${origin}/__hrms_start/${secret}` };
}
module.exports = { startGateway };
