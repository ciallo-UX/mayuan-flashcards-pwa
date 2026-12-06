#!/usr/bin/env python3
"""
哈工大 26秋马原闪卡 PWA - 零依赖 Python 3.10+ 多线程 AI 判题网关
适配 cc2.caaa.tech /v1/responses (SSE 流 + 数组 input + Chrome UA)
内置：主力/降级模型切换、单 IP 限流、全站每日硬熔断、输入长度限制、CORS
"""

import json
import os
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8787"))
UPSTREAM_URL = os.environ.get("UPSTREAM_URL", "https://cc2.caaa.tech/v1/responses")
UPSTREAM_API_KEY = os.environ.get("UPSTREAM_API_KEY", "")
UPSTREAM_UA = os.environ.get(
    "UPSTREAM_USER_AGENT",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
)
PRIMARY_MODEL = os.environ.get("UPSTREAM_MODEL", "gpt-5.6-luna")
FALLBACK_MODEL = os.environ.get("FALLBACK_MODEL", "gpt-6.1-terra")
PROXY_TOKEN = os.environ.get("PROXY_TOKEN", "")
ALLOWED_ORIGIN = os.environ.get("ALLOWED_ORIGIN", "*")

RATE_LIMIT_PER_MIN = int(os.environ.get("RATE_LIMIT_PER_MIN", "6"))
RATE_LIMIT_PER_DAY = int(os.environ.get("RATE_LIMIT_PER_DAY", "80"))
DAILY_GLOBAL_MAX = int(os.environ.get("DAILY_GLOBAL_MAX_REQUESTS", "2000"))
MAX_INPUT_CHARS = int(os.environ.get("MAX_INPUT_CHARS", "1500"))
MAX_OUTPUT_TOKENS = int(os.environ.get("MAX_OUTPUT_TOKENS", "350"))

TZ_CN = timezone(timedelta(hours=8))
_lock = threading.Lock()
_current_day = datetime.now(TZ_CN).strftime("%Y-%m-%d")
_global_daily = 0
_ip_min = {}  # ip -> (minute_bucket, count)
_ip_day = {}  # ip -> count


def _reset_if_new_day():
    global _current_day, _global_daily
    dk = datetime.now(TZ_CN).strftime("%Y-%m-%d")
    if dk != _current_day:
        _current_day = dk
        _global_daily = 0
        _ip_day.clear()


def check_rate_limit(ip: str):
    global _global_daily
    with _lock:
        _reset_if_new_day()
        if _global_daily >= DAILY_GLOBAL_MAX:
            return False, "今日全站 AI 判题额度已达上限，请明天再来或使用本地「采分点秒判」。"
        now_min = int(time.time() // 60)
        rec = _ip_min.get(ip)
        if rec and rec[0] == now_min and rec[1] >= RATE_LIMIT_PER_MIN:
            return False, f"请求过于频繁（每分钟最多 {RATE_LIMIT_PER_MIN} 次），请稍候再试。"
        day_cnt = _ip_day.get(ip, 0)
        if day_cnt >= RATE_LIMIT_PER_DAY:
            return False, f"今日单设备 AI 判题已达上限（{RATE_LIMIT_PER_DAY} 次），可继续使用本地「采分点秒判」。"
        _ip_min[ip] = (now_min, (rec[1] + 1) if (rec and rec[0] == now_min) else 1)
        _ip_day[ip] = day_cnt + 1
        _global_daily += 1
        return True, ""


def call_responses_api(model: str, messages: list) -> str:
    items = []
    for m in messages:
        role = m.get("role", "user")
        mapped_role = "developer" if role == "system" else ("assistant" if role == "assistant" else "user")
        items.append({
            "role": mapped_role,
            "content": [{"type": "input_text", "text": str(m.get("content", ""))}],
        })

    payload = json.dumps({
        "model": model,
        "input": items,
        "max_output_tokens": MAX_OUTPUT_TOKENS,
        "stream": True,
    }).encode("utf-8")

    req = urllib.request.Request(
        UPSTREAM_URL,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {UPSTREAM_API_KEY}",
            "User-Agent": UPSTREAM_UA,
        },
    )

    output_parts = []
    fallback_text = []
    with urllib.request.urlopen(req, timeout=45) as resp:
        for raw_line in resp:
            line = raw_line.decode("utf-8", errors="ignore").strip()
            if not line.startswith("data:"):
                continue
            data_str = line[5:].strip()
            if not data_str or data_str == "[DONE]":
                continue
            try:
                evt = json.loads(data_str)
            except Exception:
                continue
            etype = evt.get("type")
            if etype == "response.output_text.delta" and isinstance(evt.get("delta"), str):
                output_parts.append(evt["delta"])
            elif etype == "response.completed":
                for out_item in (evt.get("response") or {}).get("output") or []:
                    for c in out_item.get("content") or []:
                        if c.get("type") == "output_text" and c.get("text"):
                            fallback_text.append(c["text"])

    result = "".join(output_parts).strip() or "".join(fallback_text).strip()
    if not result:
        raise RuntimeError(f"Upstream {model} returned empty output")
    return result


def grade_with_fallback(messages: list):
    try:
        return PRIMARY_MODEL, call_responses_api(PRIMARY_MODEL, messages)
    except Exception as e1:
        if FALLBACK_MODEL and FALLBACK_MODEL != PRIMARY_MODEL:
            print(f"[ai-proxy] primary {PRIMARY_MODEL} failed: {e1}; trying {FALLBACK_MODEL}", flush=True)
            return FALLBACK_MODEL, call_responses_api(FALLBACK_MODEL, messages)
        raise


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[ai-proxy] {self.address_string()} - {fmt % args}", flush=True)

    def _cors_headers(self):
        origin = self.headers.get("Origin") or "*"
        allow = origin if ALLOWED_ORIGIN == "*" else ALLOWED_ORIGIN
        self.send_header("Access-Control-Allow-Origin", allow)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Vary", "Origin")

    def _send_json(self, status: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors_headers()
        self.end_headers()

    def do_GET(self):
        if self.path in ("/healthz", "/mayuan/healthz"):
            with _lock:
                _reset_if_new_day()
                used = _global_daily
            self._send_json(200, {
                "status": "ok",
                "model": PRIMARY_MODEL,
                "fallback": FALLBACK_MODEL,
                "dailyUsed": used,
                "dailyLimit": DAILY_GLOBAL_MAX,
            })
            return
        self._send_json(404, {"error": "Not Found"})

    def do_POST(self):
        if not self.path.startswith("/api/grade") and not self.path.startswith("/mayuan/api/grade"):
            self._send_json(404, {"error": "Not Found"})
            return

        if PROXY_TOKEN:
            if self.headers.get("Authorization", "") != f"Bearer {PROXY_TOKEN}":
                self._send_json(401, {"error": "Invalid access token"})
                return

        if not UPSTREAM_API_KEY:
            self._send_json(500, {"error": "Server missing UPSTREAM_API_KEY"})
            return

        xff = self.headers.get("X-Forwarded-For", "")
        ip = xff.split(",")[0].strip() if xff else self.client_address[0]
        ok, err_msg = check_rate_limit(ip)
        if not ok:
            self._send_json(429, {"error": err_msg})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 32768:
                self._send_json(413, {"error": "Invalid or too large payload"})
                return
            raw = self.rfile.read(length)
            body = json.loads(raw.decode("utf-8"))
            messages = body.get("messages") or []
            if not isinstance(messages, list) or not messages:
                self._send_json(400, {"error": "Missing messages"})
                return
            total_chars = sum(len(str(m.get("content", ""))) for m in messages)
            if total_chars > MAX_INPUT_CHARS + 1500:
                self._send_json(400, {"error": f"输入过长，请控制在 {MAX_INPUT_CHARS} 字以内"})
                return

            used_model, content = grade_with_fallback(messages)
            self._send_json(200, {
                "model": used_model,
                "choices": [{"message": {"role": "assistant", "content": content}}],
            })
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", errors="ignore")[:180]
            self._send_json(502, {"error": f"上游 HTTP {e.code}: {detail}"})
        except Exception as e:
            self._send_json(502, {"error": f"AI 判题服务异常：{e}"})


if __name__ == "__main__":
    print(f"[ai-proxy] starting on http://{HOST}:{PORT} primary={PRIMARY_MODEL} fallback={FALLBACK_MODEL}", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
