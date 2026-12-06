# 马原闪卡 PWA 后端部署与 AI 中转站交接文档（2026-12-06）

> **重要提醒**：本文件夹为独立新建的交接包，**未修改**上级目录中已有的 `../ai-proxy.mjs` 及项目源码。  
> 同目录下的 `.env.local` 包含真实服务器密码与中转站 Key，已通过 `.gitignore` 屏蔽，**严禁提交到 GitHub**。

---

## 1. 现有基础设施与凭据汇总

| 项目 | 配置值 | 说明 |
| :--- | :--- | :--- |
| **云服务器 (阿里云 ECS)** | `121.199.20.98` | 主机名 `iZbp18hs8in8ccfd7lwnijZ`，Ubuntu (`Linux 5.15.0-190-generic x86_64`)，SSH root 已实测连通 |
| **登录凭据** | 见 `.env.local` | 包含 `ECS_SSH_USER` / `ECS_SSH_PASSWORD` |
| **AI 中转站（实测可用）** | `https://cc2.caaa.tech` | 注意：`C:\Users\wfy\.cc-switch\cc-switch.db` 中记录的旧地址 `cc3.caaa.tech` 返回 `401`，实测同一把 Key 在 `cc2.caaa.tech` 有效 |
| **中转站 API Key** | `sk-84e...a3ca`（完整见 `.env.local`） | 站内余额约 **$500**，公开给所有人使用（约 1000 人次访问量） |
| **实测可用端点** | `POST https://cc2.caaa.tech/v1/responses` | `/v1/chat/completions` 全返回 `503 No available providers`，必须走 Responses API |

---

## 2. ECS 直连模型实测与成本结论

已于 `2026-12-06` 直接在 `121.199.20.98` 上以真实马原主观题（*“简述实践在认识中的决定作用”*）完成端到端压测，ECS 直连 `cc2.caaa.tech` 无需代理：

| 模型 | 状态 | ECS 实测耗时 | 实测 Token | 1 万次简答成本 | 1 万次长材料题成本 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`gpt-5.6-luna`** | ✅ 可用 | **4.92 s** | `145 in / 96 out` | **\$2.25** | **\$6.80** | **主力首选**（速度最快、马原踩点准、\$500 余额占比 < 2%） |
| **`gpt-6.1-terra`** | ✅ 可用 | **9.38 s** | `145 in / 97 out` | \$10.10 | \$30.60 | **备用降级模型** |
| **`gpt-6.1-sol` / `6.2-sol`** | ✅ 可用 | ~4.5–4.8 s（本地测） | — | ~\$20.30 | ~\$61.20 | 可用，但价格为 luna 的 9 倍 |
| **`grok-4.6`** | ✅ 可用 | **23.83 s** | `1345 in / 1327 out` | ~\$0.05 (`x0.00`) | ~\$0.10 | 几乎免费但思考耗时过长，不适合前端同步判题 |
| **GLM 5.x 全系** | ❌ 不可用 | — | — | — | — | 上游智谱 Key 失效（`code:1000 身份验证失败`） |
| **`deepseek-flash`** | ❌ 不可用 | — | — | — | — | 上游 OpenCode Key 过期（`503`） |

详细原始数据见同目录 [`models-benchmark.json`](./models-benchmark.json)。

---

## 3. 接手开发必须注意的 3 个关键技术点

### ① `../ai-proxy.mjs` 协议适配（最关键）
现有 `../ai-proxy.mjs` 是按标准 OpenAI `POST /v1/chat/completions` 编写的，直接指向 `cc2.caaa.tech` 会报 `503` 或 `400`。改造 `ai-proxy.mjs`（或新建 v2 网关）时必须满足以下 4 条约束：
1. **请求地址**：`POST https://cc2.caaa.tech/v1/responses`
2. **请求体格式**：将前端传来的 `messages` 转为 Responses API 要求的数组格式 `input`（`cc2` 明确禁止字符串简写），并开启 `stream: true`：
   ```json
   {
     "model": "gpt-5.6-luna",
     "input": [
       { "role": "user", "content": [{ "type": "input_text", "text": "..." }] }
     ],
     "stream": true
   }
   ```
3. **请求头**：必须带上 `Authorization: Bearer <KEY>` 以及桌面 Chrome `User-Agent`（见 `.env.example` 中的 `UPSTREAM_USER_AGENT`）。
4. **响应转换**：后端消费上游 SSE 流，拼接 `type === "response.output_text.delta"` 的 `delta` 文本，封装为前端 `app.js` 期望的 OpenAI 兼容 JSON（`{ choices: [{ message: { content } }] }`）返回，前端即可零改动对接。

### ② 部署方式与 HTTPS 坑点
- **方案 A（最推荐，零折腾）**：把整个 PWA 静态文件 + `ai-proxy` 后端全部部署在 `121.199.20.98`，由 Nginx 同源反代（`/` 静态前端，`/api/grade` 转发至本地 `127.0.0.1:8787`），彻底消除跨域和 HTTPS Mixed Content 问题。
- **方案 B（坚持使用 GitHub Pages 前端）**：因为 `https://<user>.github.io` 强制 HTTPS，ECS 的 `/api/grade` **必须也通过 HTTPS 暴露**（否则浏览器会直接拦截 HTTP 请求）。大陆 ECS 绑定未备案域名的 `80/443` 端口会被阿里云阻断，需通过备案域名或 Cloudflare Tunnel 等 HTTPS 通道解决。

### ③ 公开访问防刷止损（面向所有人免登录）
`ALLOWED_ORIGIN` 仅约束浏览器，无法防御脚本伪造 `Origin` 头直接刷接口。因为本平台公开给所有人使用，上线前建议在后端加入以下 4 道硬保护：
1. **锁定业务形态**：忽略前端传入的 `model` 参数（后端强制使用 `gpt-5.6-luna`，失败自动降级 `gpt-6.1-terra`），并限制请求体字符长度（如 `<= 1500` 字）防止被当成通用 AI 聊天代理。
2. **单 IP 限流**：如每分钟最多 6 次、每天最多 80 次。
3. **全站每日硬熔断**：如全站每日总调用上限 `2000` 次（对应成本仅约 \$0.45 ~ \$1.36/天），达上限自动返回友好提示，次日重置。
4. **进程守护**：在 ECS 上使用 `systemd` 或 `pm2` 守护 Node 进程，并放行阿里云控制台安全组对应端口。

---

## 4. 交接文件清单
- `README.md`：本交接说明文档
- `.env.example`：脱敏配置模板（可安全提交 Git）
- `.env.local`：包含当前真实 ECS 密码与 CCH API Key 的本地配置（已加入 `.gitignore`）
- `models-benchmark.json`：ECS 实测模型延迟、Token 与成本结构化数据
- `.gitignore`：防止 `.env.local` 泄露到 Git 仓库
