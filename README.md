# 哈工大 2026 秋《马克思主义基本原理》冲刺闪卡 PWA

面向 **哈工大本部 2026 秋闭卷考试（12月13日 13:00–15:00）** 打造的手机优先零构建静态 PWA，参照 `nuki019/xg-flashcards-pwa` 全面升级：

## 核心特性

1. **严格对齐 26 秋考纲（173 张零水分卡片）**：
   - 仅保留考纲 6 章（导论、第 1–4 章第1-2节、第 6 章第一节），**彻底过滤第 5、7 章超纲题**。
   - **5 大卡组**：智能加权冲刺 / 答题技巧与必背模板（8张） / 核心主观题（20张，含高频核心） / 辨析防坑专项（18张） / 交互式单选与多选（127题：26秋训练31题 + 肖1000/腿四精选30题 + 26秋哈工大模拟卷66题）。
2. **按考试分值加权调度**：
   - 绑定 26 秋真实分值（论述 13 / 辨析 8 / 简答 7 / 多选 2 / 单选 1 / 必背模板 10），按 `倍率 × 分值 × (6 - 掌握度)` 动态推送高分薄弱卡，支持顶部弹窗一键切换「官方分值 / 主观急救 / 客观冲刺」。
3. **双引擎判题系统**：
   - **默认离线**：本地采分点秒判，支持「思路速检（写关键词）」和「完整作答」，自动标出命中/遗漏维度并折算考场得分。
   - **服务器转发 AI 判题（GitHub Pages 安全方案）**：在你的服务器上运行 `server/ai-proxy.mjs` 托管真实 API Key 并开放 CORS，前端只需填转发地址与自定义口令即可在手机上安全调用大模型逐点批改。

## 本地预览

```powershell
# 在本目录运行任意静态服务器，例如用 SnowLuma 自带 Node：
& D:\SnowLuma\node.exe -e "
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
const mime = { '.html':'text/html;charset=utf-8', '.js':'application/javascript;charset=utf-8', '.css':'text/css;charset=utf-8', '.json':'application/json;charset=utf-8', '.svg':'image/svg+xml', '.webmanifest':'application/manifest+json' };
http.createServer((req,res)=>{
  const p = path.join('.', req.url==='/'?'index.html':req.url.split('?')[0]);
  if(fs.existsSync(p)&&fs.statSync(p).isFile()){ res.writeHead(200,{'Content-Type':mime[path.extname(p)]||'application/octet-stream'}); fs.createReadStream(p).pipe(res); }
  else { res.writeHead(404); res.end('Not Found'); }
}).listen(4173, ()=>console.log('http://127.0.0.1:4173'));
"
```

## 部署到 GitHub Pages（手机添加到主屏幕）

1. 在本目录 `git init && git add . && git commit -m "init mayuan pwa"`，推送到你的 GitHub 仓库（如 `mayuan-flashcards-pwa`）。
2. 仓库 `Settings -> Pages -> Deploy from a branch (main / root)`，约 1 分钟后即可获得 `https://<你的用户名>.github.io/mayuan-flashcards-pwa/`。
3. 手机 Safari / Chrome 打开后点击「添加到主屏幕」，即可离线秒开刷题。

## 服务器转发 AI Key（`server/ai-proxy.mjs`）

在你的云服务器上运行：

```bash
UPSTREAM_URL=https://api.deepseek.com/v1/chat/completions \
UPSTREAM_API_KEY=sk-你的真实APIKey \
UPSTREAM_MODEL=deepseek-chat \
PROXY_TOKEN=你自定义的访问口令 \
ALLOWED_ORIGIN=https://<你的用户名>.github.io \
PORT=8787 \
node server/ai-proxy.mjs
```

然后用 Nginx/Caddy 反代 HTTPS 到 `https://你的域名/api/grade`，在 PWA 右上角「AI判题」里填入接口地址和访问口令即可。
