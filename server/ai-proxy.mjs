/**
 * 零依赖轻量级 AI 判题转发网关（供 GitHub Pages 前端安全跨域调用）
 *
 * 原理：
 *   手机打开 GitHub Pages -> POST https://你的域名/api/grade
 *   -> 本服务校验自定义口令 -> 注入服务端环境变量中的真实 API Key -> 转发到 DeepSeek/OpenAI
 *   -> API Key 永远不暴露在前端代码中！
 *
 * 启动示例（Linux/Windows 通用，Node.js 18+）：
 *   UPSTREAM_URL=https://api.deepseek.com/v1/chat/completions \
 *   UPSTREAM_API_KEY=sk-你的真实key \
 *   UPSTREAM_MODEL=deepseek-chat \
 *   PROXY_TOKEN=你自己设的简易口令 \
 *   ALLOWED_ORIGIN=https://你的用户名.github.io \
 *   PORT=8787 \
 *   node ai-proxy.mjs
 */

import http from 'node:http';

const PORT = Number(process.env.PORT || 8787);
const UPSTREAM_URL = process.env.UPSTREAM_URL || 'https://api.deepseek.com/v1/chat/completions';
const UPSTREAM_API_KEY = process.env.UPSTREAM_API_KEY || '';
const UPSTREAM_MODEL = process.env.UPSTREAM_MODEL || 'deepseek-chat';
const PROXY_TOKEN = process.env.PROXY_TOKEN || ''; // 可选：防止接口被陌生人白嫖
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

function setCors(res, reqOrigin) {
  const origin = ALLOWED_ORIGIN === '*' ? (reqOrigin || '*') : ALLOWED_ORIGIN;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Vary', 'Origin');
}

const server = http.createServer(async (req, res) => {
  setCors(res, req.headers.origin);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'POST' || !req.url.startsWith('/api/grade')) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found. Use POST /api/grade' }));
    return;
  }

  if (PROXY_TOKEN) {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${PROXY_TOKEN}`) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid access token' }));
      return;
    }
  }

  if (!UPSTREAM_API_KEY) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Server missing UPSTREAM_API_KEY' }));
    return;
  }

  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    const upstreamResp = await fetch(UPSTREAM_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${UPSTREAM_API_KEY}`,
      },
      body: JSON.stringify({
        model: body.model || UPSTREAM_MODEL,
        temperature: body.temperature ?? 0.2,
        messages: body.messages || [],
      }),
    });

    const text = await upstreamResp.text();
    res.writeHead(upstreamResp.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(text);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `Proxy error: ${err.message}` }));
  }
});

server.listen(PORT, () => {
  console.log(`[ai-proxy] listening on http://0.0.0.0:${PORT}/api/grade -> ${UPSTREAM_URL}`);
});
