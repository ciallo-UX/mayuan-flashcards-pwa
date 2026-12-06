/**
 * 哈工大 26秋马原闪卡 PWA - 生产级 AI 判题网关（零外部依赖，Node.js 18+）
 *
 * 特性：
 * 1. 支持 OpenAI Responses API（适配 cc2.caaa.tech /v1/responses + 数组 input + stream:true + Chrome UA）
 *    并自动把上游 SSE delta 流封装为前端期望的 { choices: [{ message: { content } }] } JSON；
 * 2. 主力模型 gpt-5.6-luna（~4.9s），异常自动降级到 gpt-6.1-terra；
 * 3. 四道公开防刷止损硬保护：
 *    - 强制锁定业务模型，忽略前端 model 篡改；
 *    - 单次输入字符上限（MAX_INPUT_CHARS）与最大输出 Token（MAX_OUTPUT_TOKENS）；
 *    - 单 IP 每分钟/每日限流（RATE_LIMIT_PER_MIN / RATE_LIMIT_PER_DAY）；
 *    - 全站每日硬熔断（DAILY_GLOBAL_MAX_REQUESTS）；
 * 4. 可选内置静态文件托管（SERVE_STATIC_DIR），一台 ECS 即可直接同源托管 PWA + /api/grade！
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const UPSTREAM_URL = process.env.UPSTREAM_URL || 'https://cc2.caaa.tech/v1/responses';
const UPSTREAM_API_FORMAT = process.env.UPSTREAM_API_FORMAT || 'openai_responses';
const UPSTREAM_API_KEY = process.env.UPSTREAM_API_KEY || '';
const UPSTREAM_USER_AGENT =
  process.env.UPSTREAM_USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const PRIMARY_MODEL = process.env.UPSTREAM_MODEL || 'gpt-5.6-luna';
const FALLBACK_MODEL = process.env.FALLBACK_MODEL || 'gpt-6.1-terra';
const PROXY_TOKEN = process.env.PROXY_TOKEN || '';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const SERVE_STATIC_DIR = process.env.SERVE_STATIC_DIR || '';

// 防刷止损阈值
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN || 6);
const RATE_LIMIT_PER_DAY = Number(process.env.RATE_LIMIT_PER_DAY || 80);
const DAILY_GLOBAL_MAX_REQUESTS = Number(process.env.DAILY_GLOBAL_MAX_REQUESTS || 2000);
const MAX_INPUT_CHARS = Number(process.env.MAX_INPUT_CHARS || 1800);
const MAX_OUTPUT_TOKENS = Number(process.env.MAX_OUTPUT_TOKENS || 350);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

// 内存限流与熔断计数器（按日期自动重置）
let currentDay = dayKey();
let globalDailyCount = 0;
const ipMinBucket = new Map(); // ip -> { tsMin, count }
const ipDayBucket = new Map(); // ip -> count

function dayKey() {
  const d = new Date(Date.now() + 8 * 3600_000);
  return d.toISOString().slice(0, 10);
}

function resetIfNewDay() {
  const dk = dayKey();
  if (dk !== currentDay) {
    currentDay = dk;
    globalDailyCount = 0;
    ipDayBucket.clear();
  }
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  resetIfNewDay();
  if (globalDailyCount >= DAILY_GLOBAL_MAX_REQUESTS) {
    return { ok: false, status: 429, msg: '今日全站 AI 判题额度已达上限，请明天再来或使用本地「采分点秒判」。' };
  }
  const nowMin = Math.floor(Date.now() / 60_000);
  const minRec = ipMinBucket.get(ip);
  if (minRec && minRec.tsMin === nowMin && minRec.count >= RATE_LIMIT_PER_MIN) {
    return { ok: false, status: 429, msg: `请求太频繁（每分钟最多 ${RATE_LIMIT_PER_MIN} 次），请稍候再试。` };
  }
  const dayCnt = ipDayBucket.get(ip) || 0;
  if (dayCnt >= RATE_LIMIT_PER_DAY) {
    return { ok: false, status: 429, msg: `今日单设备 AI 判题次数已达上限（${RATE_LIMIT_PER_DAY} 次），可继续使用本地「采分点秒判」。` };
  }
  ipMinBucket.set(ip, { tsMin: nowMin, count: minRec && minRec.tsMin === nowMin ? minRec.count + 1 : 1 });
  ipDayBucket.set(ip, dayCnt + 1);
  globalDailyCount++;
  return { ok: true };
}

function setCors(res, reqOrigin) {
  const origin = ALLOWED_ORIGIN === '*' ? (reqOrigin || '*') : ALLOWED_ORIGIN;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Vary', 'Origin');
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// 消费 OpenAI Responses API 的 SSE 流，提取完整输出文本
async function callResponsesApi(model, messages) {
  const input = messages.map((m) => ({
    role: m.role === 'system' ? 'developer' : m.role === 'assistant' ? 'assistant' : 'user',
    content: [{ type: 'input_text', text: String(m.content || '') }],
  }));

  const resp = await fetch(UPSTREAM_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${UPSTREAM_API_KEY}`,
      'User-Agent': UPSTREAM_USER_AGENT,
    },
    body: JSON.stringify({
      model,
      input,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      stream: true,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Upstream ${model} HTTP ${resp.status}: ${errText.slice(0, 180)}`);
  }

  const raw = await resp.text();
  let output = '';
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') continue;
    try {
      const evt = JSON.parse(dataStr);
      if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string') {
        output += evt.delta;
      } else if (!output && evt.type === 'response.completed') {
        const items = evt.response?.output || [];
        for (const it of items) {
          for (const c of it.content || []) {
            if (c.type === 'output_text' && c.text) output += c.text;
          }
        }
      }
    } catch {
      // 忽略非 JSON 心跳行
    }
  }

  if (!output.trim()) {
    throw new Error(`Upstream ${model} returned empty output`);
  }
  return output.trim();
}

async function callChatCompletions(model, messages) {
  const resp = await fetch(UPSTREAM_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${UPSTREAM_API_KEY}`,
      'User-Agent': UPSTREAM_USER_AGENT,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: MAX_OUTPUT_TOKENS,
      messages,
    }),
  });
  if (!resp.ok) throw new Error(`Upstream ${model} HTTP ${resp.status}`);
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('Empty completion');
  return content;
}

async function gradeWithFallback(messages) {
  const caller = UPSTREAM_API_FORMAT === 'openai_responses' ? callResponsesApi : callChatCompletions;
  try {
    const content = await caller(PRIMARY_MODEL, messages);
    return { model: PRIMARY_MODEL, content };
  } catch (err1) {
    if (FALLBACK_MODEL && FALLBACK_MODEL !== PRIMARY_MODEL) {
      console.warn(`[ai-proxy] primary ${PRIMARY_MODEL} failed (${err1.message}), falling back to ${FALLBACK_MODEL}`);
      const content = await caller(FALLBACK_MODEL, messages);
      return { model: FALLBACK_MODEL, content };
    }
    throw err1;
  }
}

function tryServeStatic(req, res) {
  if (!SERVE_STATIC_DIR) return false;
  const reqPath = (req.url || '/').split('?')[0];
  const safePath = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[/\\])+/, '');
  // 严禁对外暴露 server/ 目录和隐藏文件
  if (safePath.startsWith('server') || safePath.startsWith('/server') || safePath.includes('.env')) {
    res.writeHead(403);
    res.end('Forbidden');
    return true;
  }
  const fullPath = path.join(SERVE_STATIC_DIR, safePath);
  if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(fullPath).pipe(res);
    return true;
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  setCors(res, req.headers.origin);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url === '/healthz') {
    resetIfNewDay();
    sendJson(res, 200, {
      status: 'ok',
      model: PRIMARY_MODEL,
      fallback: FALLBACK_MODEL,
      dailyUsed: globalDailyCount,
      dailyLimit: DAILY_GLOBAL_MAX_REQUESTS,
    });
    return;
  }

  if (req.method === 'POST' && req.url.startsWith('/api/grade')) {
    if (PROXY_TOKEN) {
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${PROXY_TOKEN}`) {
        sendJson(res, 401, { error: 'Invalid access token' });
        return;
      }
    }

    if (!UPSTREAM_API_KEY) {
      sendJson(res, 500, { error: 'Server missing UPSTREAM_API_KEY' });
      return;
    }

    const ip = getClientIp(req);
    const lim = checkRateLimit(ip);
    if (!lim.ok) {
      sendJson(res, lim.status, { error: lim.msg });
      return;
    }

    try {
      const chunks = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > 32 * 1024) {
          sendJson(res, 413, { error: 'Payload too large' });
          return;
        }
        chunks.push(chunk);
      }

      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const messages = Array.isArray(body.messages) ? body.messages : [];
      if (!messages.length) {
        sendJson(res, 400, { error: 'Missing messages' });
        return;
      }

      // 长度校验防滥用
      const totalChars = messages.reduce((s, m) => s + String(m.content || '').length, 0);
      if (totalChars > MAX_INPUT_CHARS + 1200) {
        sendJson(res, 400, { error: `输入内容过长，请精简至 ${MAX_INPUT_CHARS} 字以内` });
        return;
      }

      const result = await gradeWithFallback(messages);
      sendJson(res, 200, {
        model: result.model,
        choices: [{ message: { role: 'assistant', content: result.content } }],
      });
    } catch (err) {
      console.error('[ai-proxy] error:', err.message);
      sendJson(res, 502, { error: `AI 判题暂不可用：${err.message}` });
    }
    return;
  }

  if (req.method === 'GET' && tryServeStatic(req, res)) {
    return;
  }

  sendJson(res, 404, { error: 'Not Found' });
});

server.listen(PORT, HOST, () => {
  console.log(`[ai-proxy] listening on http://${HOST}:${PORT} | primary=${PRIMARY_MODEL} | static=${SERVE_STATIC_DIR || 'off'}`);
});
