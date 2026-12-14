# BF6 玩家查询 & S 值计算器（版本 v3）

基于 **单 Cloudflare Worker + Static Assets + KV** 的 BF6 玩家数据查询与 S 值计算工具：`public/index.html` 是前端，`worker.js` 是后端，两者部署在同一个 Worker、同一个域名下；历史记录和 S 值公式都保存在 KV 中。页面分为「玩家查询与计算」和「历史记录」两个 Tab；数据编辑与公式配置共用同一个管理员解锁，删除历史是另一个独立的密码解锁。

本版包含群内名称、管理密码编辑锁、全局 S 值公式、按 **EA ID 的确定性密文分键** 保存、必填数据校验，以及按 S 值和保存时间排序。每条历史记录单独存放在 `records/ea/e/<密文>`，不再是明文 EA ID key，也不再把所有记录塞进一个会无限增长的 `history.json`；记录中的 EA ID 与 KV key 使用**同一套** HKDF-SHA256 + AES-256-GCM 方案（v2），主密钥只保存在 Worker Secret 里，页面只接收密文、不做解密，KV key、KV 记录和 `/api/history` 都不包含明文 EA ID。玩家名称统一为 `matchedName`。S 值公式保存在 `config/s-formula`，管理员保存后所有访客统一使用。另外通过 Cron Trigger 每天北京时间 03:00 和 15:00 各刷新一批「最久没更新」的记录（每次最多 25 条），按 EA ID 重新查一遍 BF6 Tracker，只更新 KPM、K/D、真人击杀、等级和 S 值，具体见「定时刷新玩家数据」。

## 文件用途

| 文件 | 用途 |
| --- | --- |
| `public/index.html` | 前端页面，随 Worker 作为 Static Assets 一起部署，访问 `/` 直接返回。 |
| `worker.js` | Worker 后端：`/api/*` 接口，负责代理 BF6 Tracker、密码校验、按 EA ID 的确定性密文分键读写历史记录，并在保存时用统一方案加密 EA ID；`scheduled()` 处理 Cron Trigger 的定时刷新；非 `/api/` 路径交给静态资源。 |
| `wrangler.toml` | Wrangler 配置：`worker.js` 入口、KV 绑定 `BF6_HISTORY`、`public/` 静态资源目录、兼容日期、Cron Trigger 与定时刷新参数。 |
| `package.json` | 项目依赖与脚本：`wrangler`（devDependency）、`npm run dev/check/deploy`。 |
| `README.md` | 部署和使用说明。 |
| `LICENSE` | MIT 许可证全文。 |

站点图标（favicon 与 apple-touch-icon）以 data URI 内嵌在 `public/index.html` 的 `<head>` 中：橙色圆角方块 + 深色 S，与页面的 `--accent` 主题色一致。不依赖额外图片文件，因此不需要额外上传图片，浏览器标签页和 iOS 主屏图标同样生效。

### 代码结构

项目保持单文件、单 Worker 部署，文件内部按区块组织：

- `worker.js`：配置 → 通用工具 → 限流 → 记录规范化 → EA 统一加密区块（`EA CRYPTO`）→ KV 历史记录（迁移/读取/删除）→ 读取快照（`backup.json`）→ 管理员与 Tracker 代理 → 定时刷新（`refreshRecords`，Cron 与 `/api/refresh` 共用）→ 路由处理器（含全局公式读写、手动重建快照、手动刷新）→ Worker 入口（`fetch` 处理 `/api/*`，`scheduled` 处理 Cron，其余交给 `env.ASSETS`）。
- `public/index.html`：页面结构/样式 → 状态 → 视图 Tab 切换 → S 值公式（云端读取/管理员保存）→ 通用工具 → 玩家查询 → 历史记录渲染（本地搜索 / 滚动分页）→ 管理员密码锁（数据编辑 / 删除历史各自独立）→ 保存 → 搜索 → 初始化。页面不含任何加密实现，只接收和使用密文记录里的明文字段。
- `wrangler.toml`：`name` / `main` / `compatibility_date` → `[observability]` → `[[kv_namespaces]]`（`BF6_HISTORY`）→ `[assets]`（`./public`）→ 注释掉的可选限流绑定。
- `package.json`：`dev`（`wrangler dev`）、`check`（`wrangler deploy --dry-run`）、`deploy`（`wrangler deploy`）三个脚本，`wrangler` 放在 devDependencies。

## 1. KV namespace

已有 KV 就跳过创建，直接把它的 id 填进 `wrangler.toml`；只有从零开始部署时才需要新建：

1. Cloudflare Dashboard → Storage & databases → KV，创建 namespace，例如 `BF6_HISTORY`。
2. 复制 Namespace ID。
3. 填进 `wrangler.toml` 的 `[[kv_namespaces]]`：`binding` 必须是 `BF6_HISTORY`，`id` 填刚复制的 ID（占位符 `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` 必须替换）。

`worker.js` 固定使用绑定名 `BF6_HISTORY`。每条历史记录单独存放在 `records/ea/e/<密文>`，key 由统一加密方案确定性生成，不含明文 EA ID，也不再把所有记录塞进一个 `history.json`。

### 数据存储结构

| Key | 内容 |
| --- | --- |
| `records/ea/e/<密文>` | 单个玩家的完整记录；key 是统一加密方案对 EA ID 的确定性密文（十六进制），不含明文 EA ID。 |
| `records/ea/h/<64 位十六进制>` | 上一版 v1 的 HMAC key；读取历史或保存时自动迁移到 `records/ea/e/` 并删除。 |
| `records/ea/<明文 EA ID>` | 更早的明文 key；首次读取或保存时自动迁移到 `records/ea/e/` 并删除。 |
| `records/legacy/<recordId>` | 没有 EA ID 的旧记录迁移后的存放位置。 |
| `config/s-formula` | 全局 S 值公式（权重与基准值），由管理员保存，所有访客读取。 |
| `backup.json` | 读路径快照：当前全部记录（带原始 `key`）。`/api/history` 直接读它（1 次 `get`），保存/删除后从真源增量重建。 |

- 保存时只读取和写入 `records/ea/e/<密文>` 这一个 key，不再读写整个历史数组；如果发现同 EA ID 的旧 key（明文 key 或 v1 的 HMAC key），会在写入后删除它。
- `/api/history` 直接读取 `backup.json` 快照：**1 次 `get`、0 次 `list`**。只有快照缺失、损坏或版本过旧时才回退到「一次 `list` 前缀 `records/` + 每批 100 个 key 批量读取」，并在后台重建快照；旧格式记录（v1 HMAC key、更早的明文 key）在这条回退路径里自动迁移到 v2。`config/s-formula` 不在 `records/` 下，不会被当成历史记录。
- 旧版 `history.json` 会在首次访问时自动拆分为上述独立 key，记录中的 EA ID 会先按统一方案加密再写入，然后删除旧数组。
- 每条记录的 KV key 上带 `metadata: { t: 保存时间戳 }`（约 24 字节）。`list` 会把这个 metadata 一起返回，所以重建快照时可以只重读「版本变了」的记录，不必每次全表读。同一记录更新时时间戳变化，就是这个版本号；同一毫秒内重复保存会顺延 1ms，保证版本一定变化。
- 每次保存或删除后都会排队重建 `backup.json`（1 次 `list` + 只读改动记录 + 1 次写）；`list` 只随写操作产生，读路径不再消耗 `list` 配额。
- 如果想完全重来：在 KV 中删除 `history.json`、`backup.json` 和 `records/` 下的所有 key 即可；`backups/` 不会被读取，可一并清理。要重置公式，删除 `config/s-formula` 或在页面上点「恢复默认公式」后保存。

### EA ID 加密（统一方案 v2）

- 只有一套算法：**HKDF-SHA256 派生 + AES-256-GCM**。主密钥 `EA_CRYPTO_SECRET`、版本号 `EA_CRYPTO_VERSION`（当前为 `2`）和派生参数集中在 `worker.js` 的 `EA CRYPTO` 区块，记录和 KV key 共用。
- **记录里的 EA ID**：每条记录随机生成 16 字节盐和 12 字节 IV，加密后只保留 `eaIdCipher`、`eaIdSalt`、`eaIdIv`、`eaIdEncVersion`，不再有明文 `eaId` 或 `identifier`。
- **KV key**：为了能用同一个 EA ID 定位同一条记录，盐和 IV 改为由 `HMAC-SHA256` 从 EA ID 确定性派生（SIV 思路），再走同一个 AES-256-GCM。所以 key 本身就是密文：同一 EA ID 永远得到同一个 key，不同 EA ID 得到不同 key。它比 HMAC 哈希多一层——持有主密钥时还能算回来，但密钥不在 KV 里。
- 确定性加密必然暴露“同一个 EA ID ↔ 同一个 key”这一对应关系（定位记录本来就需要它），但不会泄露 EA ID 明文；记录之间的内容不会因此多暴露。
- 加密实现只存在于 `worker.js` 的 `EA CRYPTO` 区块（`EA CRYPTO BEGIN` / `EA CRYPTO END`）。**页面不再包含任何加密代码**：浏览器只接收密文，不解密、不展示、也不支持按 EA ID 搜索，因此浏览器里没有密钥。
- 主密钥只保存在 Cloudflare 的 Secret 里（`npx wrangler secret put EA_CRYPTO_SECRET`），不进源码、不进仓库、不下发到浏览器。这层加密用于避免 EA ID 明文出现在 KV key、KV 记录、`/api/history` 响应和 `backup.json` 中；**能拿到 Worker Secret 或 Cloudflare 账号权限的人仍然可以解密**，所以它不是端到端保密。
- 派生方式与参数都没有变，因此同一个密钥值在升级前后算出的 key 和密文完全一致，已有记录不需要迁移。但**更换主密钥**会让旧密钥加密的记录无法解密、旧 key 也无法重算（页面已不持有密钥，不能再协助迁移），换密钥前请先想清楚旧数据怎么处理。
- 旧格式（v1：HMAC key + 另一套 HKDF info）在读取 `/api/history` 或下次保存时会自动迁移：先用 v1 参数解密出 EA ID，再用 v2 重新加密、写入新 key 并删除旧 key，`recordId` 保留不变。

## 2. 本地部署（推荐）

一个 Worker 同时托管页面和接口，部署一次就同时更新前端与后端：

- `public/index.html` → Static Assets，访问 `/` 直接返回页面；
- `worker.js` → `/api/*` 接口，读写 KV 里的历史记录和公式。

### 1. 准备本地项目

```text
bf6-cloudflare-v2-global/
├── worker.js          # Worker 核心代码
├── wrangler.toml      # Cloudflare 部署配置（KV 绑定、Static Assets）
├── package.json       # 依赖与脚本（wrangler）
├── public/
│   └── index.html     # 前端页面，随 Worker 一起部署
├── LICENSE            # MIT 许可证
└── .gitignore         # 忽略 node_modules、.wrangler、.dev.vars 等
```

`wrangler.toml` 里有两处必须改成你自己的值：

- `name`：要和线上已有的 Worker 同名，否则会新建一个 Worker、访问地址随之变化；
- `[[kv_namespaces]]` 的 `id`：填现有 `BF6_HISTORY` 的 namespace id。**不要新建 KV、也不要改 `binding` 名**，否则历史记录和公式都会读不到。

### 2. 安装 Wrangler 并登录

在项目根目录打开 PowerShell（需要 Node.js **22.19 或更高**）：

```powershell
npm install
npx wrangler login
```

`npm install` 会按 `package.json` 装好 wrangler（等价于手动 `npm install -D wrangler`），`package-lock.json` 已随仓库提供；`wrangler login` 会打开浏览器，让你授权 Cloudflare 账号。

### 3. 配置 Secret（只做一次）

```powershell
# 管理密码（页面编辑解锁、删除、写公式用）
npx wrangler secret put ADMIN_PASSWORD

# EA ID 加密主密钥（至少 32 个字符，建议用 32 字节随机数的十六进制）
npx wrangler secret put EA_CRYPTO_SECRET
```

`EA_CRYPTO_SECRET` 可以这样生成（64 个十六进制字符）：

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

按提示分别输入。Secret 存在 Cloudflare 上，不写进代码或仓库，重新部署也不会被删除。**只放 Secret**：不要写进 `worker.js` / `public/index.html`，也不要提交到 Git；本地调试用 `.dev.vars`（已在 `.gitignore` 里），每行一个 `KEY=VALUE`：

```text
ADMIN_PASSWORD=你的管理密码
EA_CRYPTO_SECRET=生成出来的十六进制串
```

未配置 `EA_CRYPTO_SECRET`（或仍使用占位符、长度不足 32）时，`/api/history` 和 `/api/save` 会返回 `503` 并提示具体操作，避免带着弱密钥上线。

### 4. 部署

```powershell
npm run check     # 可选：wrangler deploy --dry-run，只编译不上传
npm run deploy    # 等价于 npx wrangler deploy
```

Wrangler 会读取 `wrangler.toml`，把 `worker.js` 和 `public/` 一起上传。部署后确认：

- `/` 能打开页面；
- `/api/history` 返回 JSON；
- 页面上保存一条记录，刷新后还在（说明 KV 绑定正确）。

注意：部署以 `wrangler.toml` 为配置来源，Dashboard 上临时加的变量/绑定不会被保留（Secret 会保留）；想启用限流绑定就在 `wrangler.toml` 里取消 `[[ratelimits]]` 的注释，别只在 Dashboard 配。

### 5. 后续更新

改完 `worker.js` 或 `public/index.html` 后，重新执行：

```powershell
npx wrangler deploy
```

### 部署后必做

- 调用一次 `POST /api/backup`（带 `X-Admin-Password`）初始化读路径快照 `backup.json`；之后每次保存/删除都会自动重建，也可以随时手动调用。
- 首次重建会给还没有 `metadata` 的旧记录补写版本（每条 1 次写，一次性）。比如 100 条记录就是 100 次写，仍在每日 1,000 次写额度内；之后每次保存只重读变动的那 1 条。
- 从旧架构（Pages 页面 + 另一个 Worker 接口）迁移时：确认新 Worker 绑定的是**同一个 KV**；验证新版可用后再删旧 Pages 项目和旧 Worker。访问域名以新 Worker 为准。

### 可选：GitHub 自动部署（单 Worker + dev 预览）

只使用一个 Worker `bf6-svalue-calculator`：Workers & Pages → 该 Worker → Settings → Builds → 连接 GitHub 仓库，Production branch 填 `main`，Build command 留空，Deploy command 填 `npx wrangler deploy`，并启用 Preview Builds（Worker Previews，Preview command 使用默认的 `npx wrangler preview`）。之后：

- 推送 `main`：正式部署，使用顶层 `[[kv_namespaces]]` 指向的生产 KV。
- 推送 `dev` 或其他非 `main` 分支：生成该 Worker 的预览，使用 `[[previews.kv_namespaces]]` 指向的 dev KV，不影响生产。
- 预览不继承生产 Secret，需要在 **Settings → Variables and Secrets → Previews Base** 单独配置 `ADMIN_PASSWORD` 和 `EA_CRYPTO_SECRET`，或执行：

```powershell
npx wrangler preview base-config secret put ADMIN_PASSWORD
npx wrangler preview base-config secret put EA_CRYPTO_SECRET
```

- 不要再为 `dev` 建单独的 Worker。如果之前有 `bf6-s-calculator-d` 的 Git 构建，先在它的 **Settings → Builds** 断开 Git，再删除该 Worker，避免留下孤立触发器。
- 合并到 `main` 时把 `[[previews.kv_namespaces]]` 配置一起带过去（或单独提交到 `main`），否则以后从 `main` 新开的分支没有预览 KV 配置。

管理密码只保存在 Worker Secret 中，不写入 `public/index.html`。页面解锁后密码只在当前页面内存中暂存；刷新页面或重新锁定后需要重新输入。数据编辑与公式保存共用 02 区的解锁密码，删除历史是另一个独立的解锁入口。

## 3. 同域访问

- `API_BASE` 为空字符串，页面用相对路径请求：`fetch('/api/history')` 就是当前域名的接口，不存在跨域，也不用再配 CORS。
- 静态文件命中时请求不会进入 Worker；只有 `/api/*` 和找不到的路径才会执行 `worker.js`（入口对非 `/api/` 路径仍会调用 `env.ASSETS.fetch` 兜底）。
- Worker 里的 CORS 头保留着，只用于兼容旧的分域部署（Pages 页面 + Worker 接口）。
- 需要分域部署（页面在 A 域名、接口在 B 域名）时，把 `public/index.html` 的 `API_BASE` 改成 Worker 地址（不要以 `/` 结尾），再单独部署页面；加密只发生在 Worker 侧，页面改动不涉及密钥。

`node_modules/`、`.wrangler/` 和 `.dev.vars` 都在 `.gitignore` 里，不会污染提交。

## 4. 功能说明

### 页面结构（Tab）

- 页面顶部有两个 Tab：「玩家查询与计算」包含 01 搜索、02 输入玩家数据、03 S 值结果；「历史记录」包含 04 历史记录表格和独立的删除密码框。
- 切换 Tab 不会清空数据：查询结果、解锁状态、排序方式、勾选的记录都会保留。
- 地址栏 hash 同步为 `#query` / `#history`，可以直接用 `https://.../#history` 打开历史记录 Tab；本地用 `file://` 打开时浏览器不允许改写 URL，会自动忽略同步，不影响切换。
- 历史记录 Tab 会把版心放宽到 1240px，宽表格在桌面端基本不需要横向滚动；其他 Tab 保持 900px。
- 历史记录表格支持按群内名称、玩家名搜索（数值 EA ID 已加密存储、页面不持有密钥，因此不支持按 EA ID 搜索），并采用前端滚动分页（每批 50 条），详见下面「历史记录与旧数据兼容」。
- 历史记录不在打开页面时加载；首次切换到「历史记录」Tab 会自动请求一次 `/api/history`，之后切换 Tab 不再重复请求，只有点「刷新历史」才拉最新数据。加载中表格显示「正在加载历史记录...」，失败时提示可点「查询历史」重试；未加载时不会被误读成云端没有记录。

### 防抖与限流

- 前端：「刷新历史」有 3 秒冷却，冷却期间按钮保持禁用，连点不会重复请求 `/api/history`；首次切到历史 Tab 的自动加载只触发一次，失败后需手动点「查询历史」重试；「查询并填入」0.8 秒、「保存当前记录」3 秒、「删除选中」1.5 秒内只接受一次触发；「保存当前记录」在冷却期间保持禁用并显示剩余秒数（避免连点把同一条记录写两次）；历史搜索框输入仍是 220ms 防抖。
- Worker：按 IP + 路径做 60 秒固定窗口限流——`/api/history` 30 次、`/api/save` 20 次、`/api/delete` 10 次、`/api/backup` 5 次、`/api/refresh` 3 次、`/api/verify-password` 10 次、`/api/formula` 120 次、`/api/v2/search` 与 `/api/v2/profile` 各 60 次。超出返回 `429`、`Retry-After: 60` 和 `{ "error": "请求过于频繁，请稍后再试" }`；`OPTIONS` 预检不受限。
- 触发限流时会输出一条 `console.warn`：`[rate-limit] <IP> <path> <limit>/60s`，可在 Cloudflare Workers Logs 里按 `rate-limit` 搜索；日志包含 IP，属于个人信息，排查后注意保留策略。
- `wrangler.toml` 已启用 `[observability.logs]`（`invocation_logs = true`、`head_sampling_rate = 1`）和 traces，不需要重复添加；如果是在 Dashboard 手动贴代码部署，需要先在 Dashboard 开启 Workers Logs。
- 限流优先使用可选的 Cloudflare Rate Limiting 绑定 `RATE_LIMITER`（`env.RATE_LIMITER.limit({ key })`，跨实例生效）；没有配置时退回 Worker 单个 isolate 的内存计数，只能挡住同一实例上的突发请求，重启、换实例或分布式请求会绕过。要真正防滥用，请在 Cloudflare 侧再加 WAF Rate Limiting 规则。

### 查询与 S 值

- 通过 Worker 代理 BF6 Tracker 的搜索和资料接口；搜索命中多个玩家时，页面最多列出前 30 个候选项供选择。
- KPM、K/D 优先读取 `skillScopes.warfare.skillComponents`，缺失时回退 `stats.all.overview`；击杀数取 `stats.warfare.overview.dividedKills.human`（缺失时回退 `stats.all.overview.dividedKills.human`），即**真人击杀**，不含 AI 击杀，与 KPM、K/D 的真人口径一致；等级取搜索结果中的 `rank`。
- 缺少 KPM、K/D、真人击杀数或等级时，页面会提示查询数据不完整，并拒绝填入和保存。
- S 值公式（默认值）：

  ```text
  S = 0.5 × KPM / 1.1 + 0.4 × KD / 1.7 + 0.05 × 真人击杀 / 15000 + 0.05 × Lv / 400
  ```

- 「03 / S 值结果」里的「自定义公式」可以调整四项权重百分比（默认 50% / 40% / 5% / 5%）和各项基准值（默认 1.1 / 1.7 / 15000 / 400）。调整会实时更新公式行、权重标签、各项贡献和 S 值；权重合计不是 100% 时页面会提示，S 值仍按实际权重直接相加（可点「归一化到 100%」校正）。
- 公式自定义与 02 区的数据编辑共用同一个管理员解锁：未解锁时公式输入框、「保存公式」「归一化到 100%」和「恢复默认公式」都是禁用状态，只有通过 Worker 校验 `ADMIN_PASSWORD` 并点击「解锁编辑」后才能修改和保存。
- 公式保存在 Worker KV 的 `config/s-formula`，读取公开；管理员点击「保存公式」后写入云端，所有访客刷新页面后统一使用。`localStorage`（键 `bf6-s-formula-v1`）只作为本机缓存，用于刷新时先显示上次公式；云端读取成功后会覆盖缓存，读取失败时才退回缓存或默认值。
- 修改公式不会重算历史记录中已保存的 S 值；保存记录时，如果当时用的是自定义公式，记录会额外带上 `formula.weights` / `formula.baselines`，历史表格的 S 值悬停可查看保存时使用的权重。
- KPM、K/D、击杀数、等级默认只读；通过 Worker Secret `ADMIN_PASSWORD` 验证后才可在页面上手动修改。锁定/解锁只影响 02 区域的四个输入框和 03 区域的公式自定义，不改变保存接口的权限，也与历史记录 Tab 的删除解锁互不影响。
- 保存时前端将 S 值四舍五入到 4 位小数提交。

### 保存与更新

- 保存前必须在页面上填写群内名称，并且已经成功查询到玩家数据（此时一定有 EA ID）。
- 前端会校验 `kpm`、`kd`、`kills`、`level` 四项输入（其中 `kills` 保存的是真人击杀数）；Worker 还会校验 `s`：字段必须存在，能转换为数字，且为非负值。
- 保存时必须提供 `eaId`（或旧字段 `identifier`），Worker 用统一方案把 EA ID 确定性加密成 key：`records/ea/e/<密文十六进制>`。
- 写入前会把记录中的 `eaId` 替换为 `eaIdCipher` / `eaIdSalt` / `eaIdIv` / `eaIdEncVersion`（版本 `2`），KV 记录中不保留明文 EA ID。
- 如果 KV 里还有旧 key（`records/ea/<明文 EA ID>` 或 v1 的 `records/ea/h/<64 位十六进制>`），Worker 会读取它、保留原 `recordId`，写入新 key 后删除旧 key。
- 同一 EA ID 再次保存时更新原记录，不重复追加；更新时保留原 `recordId`，但 `timestamp` 使用服务器当前时间，并使用新的盐值和 IV 重新加密。
- 不再按“玩家名称 + 平台”去重：同一 EA ID 就是同一条记录；不同 EA ID 即使名称相同也会各存一条。
- 请求中带有 `identifier` 时，Worker 会先把它转为 `eaId` 再加密写入，不会保留 `identifier` 字段；玩家名称统一保存为 `matchedName`，同时兼容旧字段 `name`。
- Worker 会把 `s` 当作普通非负数值校验，不会重新计算公式；S 值由前端按当前公式（默认或自定义）计算并提交。使用自定义公式保存时，记录会带上 `formula` 字段（权重 `weights` 与基准值 `baselines`），Worker 原样保存，不参与校验。

### 历史记录与旧数据兼容

- 历史记录读取公开，无需密码；打开页面不请求，首次切到历史 Tab 自动加载一次，之后切换 Tab 不重复请求，点「刷新历史」才拉最新数据。
- `/api/history` 直接返回 `backup.json` 快照里的 `records`（1 次 `get`）；响应头 `X-History-Source: snapshot` 表示走快照，`rebuild` 表示这次是回退重建。
- 快照缺失/损坏/版本过旧时回退到全量读取：用**一次** `list`（前缀 `records/`）拿到全部 key，只保留 `records/ea/` 和 `records/legacy/` 下的记录，再按每批 100 个批量读取；`records/ea/` 下的旧格式记录（v1 HMAC key、更早的明文 key）会在这条路径里自动迁移到 `records/ea/e/` 并删除，同时后台重建快照。
- 支持按 S 值降序/升序、保存时间最新/最早切换；排序在前端完成，快照里的记录已按保存时间倒序排列。
- 列表默认只渲染 50 条，向下滚动到接近底部时自动追加下一批（每批 50 条），也可以点「加载更多」；表格下方显示「已显示 X / Y 条」。排序或搜索后回到第一页。
- 搜索框在浏览器本地过滤群内名称与玩家名（不区分大小写，输入后 220ms 生效，回车立即执行）。数值 EA ID 已加密存储且页面不持有解密密钥，因此**不支持按 EA ID 搜索**，也不需要为搜索做任何解密。
- 表头「全选」只选中当前搜索结果，不会选中被搜索过滤掉的记录；改变搜索词会清空已勾选的记录，避免误删看不见的行。
- 表格列：最左侧多选框、群内名称、「EA ID」、S 值、平台、KPM、K/D、真人击杀、等级、保存时间。其中「EA ID」这一列表头沿用旧名，实际展示的是玩家名称 `matchedName`（数值 EA ID 已加密存储、不再展示）；群内名称和玩家名称列固定宽度，内容超宽时在单元格内左右滚动，不会撑开表格或挤占其他列。
- 页面拿到历史记录后不做解密：EA ID 只有密文，表格只用记录里的明文字段（玩家名称、群内名称、各项数值）渲染。
- 历史记录中的 `kills` 字段统一按真人击杀解读；早期按总击杀（含 AI）保存的旧记录没有标记，与新记录不可直接比较，需要时请用新口径重新查询保存。
- 旧记录中的 `name` 会映射为 `matchedName`，`identifier` 会转为 `eaId`。旧版 `history.json` 在首次访问时自动拆分并加密，然后删除旧数组。
- 上一版留下的 per-key 记录（v1 的 `records/ea/h/<64 位十六进制>` 和更早的 `records/ea/<明文 EA ID>`），会在 `/api/history` 读取或下次保存时自动迁移到 `records/ea/e/<密文>`，因此第一次读取会多花一点时间；同一 EA ID 的新旧 key 同时存在时保留时间较新的一条。
- 没有 EA ID 的旧记录会迁移到 `records/legacy/<recordId>`；这类记录不能用 EA ID 更新，重新查询保存会以 EA ID 新建一条记录，需要时请手动删除旧记录。

### 删除记录

- 历史表格每行左侧有多选框，表头复选框可以全选当前筛选结果；选中后点击“删除选中 (N)”。
- 删除需要先在「历史记录」Tab 顶部的密码框输入 `ADMIN_PASSWORD` 并点击「解锁删除」；这个解锁与 02 区域的数据编辑解锁互相独立，未解锁时点击删除会提示先解锁。
- 前端调用 `POST /api/delete`，请求头 `X-Admin-Password`，请求体 `{ "records": [{ "recordId": "...", "key": "records/ea/e/..." }] }`；`key` 来自 `/api/history` 或保存响应，一次最多 500 条。页面会按每批 100 条提交，避免选中几百条时超过服务端 32 KiB 的请求体上限。
- 某一批删除失败时，已经成功的批次会从页面移除，剩余记录保持选中，可以直接重试。
- 页面优先携带 `key`（密文形式的 KV key，不是解密密钥，也不含明文 EA ID）：服务端直接按 key 删除，不需要 `list` 全表；只有旧页面或没有 `key` 的旧记录才回退到按 `recordId` 查找，这时才会 `list` 一次。key 合法但记录已不存在时按“已删除”处理，也不回退。
- Worker 收到带 `key` 的记录时先校验 key 前缀，再 `kv.delete(key)`；没有 key 或 key 读取失败时回退按 `recordId` 查找删除。
- 删除成功返回 `{ "status": "success", "deleted": N, "deletedIds": [...] }`；密码错误返回 `401`，未配置 `ADMIN_PASSWORD` 返回 `503`。
- KV 删除也是最终一致性；页面会先在本地移除已删除记录，避免刷新后短时间内重新出现。

### 写入延迟（最终一致性）

- Cloudflare KV 是最终一致性存储：写入通常在发起写入的 Cloudflare 位置立即可见，但其他位置最多可能需要约 **60 秒**（或更久）才能看到；对“不存在的 key”的负缓存也会造成同样的延迟。
- 保存成功后不再自动请求 `/api/history`：页面直接用 `/api/save` 返回的 `record` 更新本地列表。需要最新列表时点击「刷新历史」，此时会合并本次会话保存但 KV 列表暂未返回的记录，避免看起来像保存失败。
- 全局公式同样存放在 KV：管理员保存后，其他 Cloudflare 边缘位置的访客可能需要刷新或等待最多约 60 秒才能读到新公式。
- 如果多端同时操作，或要求保存后立刻强一致地读到最新列表，KV 不适合；需要改用 Cloudflare **D1** 或 **Durable Objects**。

### 读取快照（backup.json）

- `backup.json` 是 `/api/history` 的**读路径**：记录本体仍按 EA ID 分键存在 `records/ea/e/<密文>`，快照只是物化的读模型，目的是把「刷新历史」从「1 次 `list` + N 次读」降到「1 次 `get`」。它不在 `records/` 下，不会被当成记录。
- 每次 `POST /api/save`、`POST /api/delete` 成功后都会排队重建：同一个 isolate 内串行执行，避免较早启动的快照较晚写入、覆盖更新的快照；不同 isolate 仍受 KV 最终一致性影响。Worker 有 `ctx.waitUntil` 时在响应返回后异步执行，不拖慢保存/删除。
- 重建是**增量**的：先读上一份快照作为基准，再 `list` 一次拿到全部 key 和它们的 `metadata.t`（版本 = 保存时间戳），只有「新增」「快照里没有」「版本不一致」「旧记录没有 metadata」这几种情况才去 `get` 对应记录；list 里已不存在的 key 会从快照里剔除。正常一次保存只读 1 条（刚保存的那条）。
- 旧记录没有 metadata 时，重建会读一次并顺手补写 metadata，之后就不再重复读（一次性回填）。
- 同一个 key 每秒只能写 1 次：重建写入失败时会等约 1 秒，**重新从真源重建**后再写，而不是重放旧快照（最多 3 次）。
- 结构（版本 `2`；`records` 按保存时间倒序，`key` 是记录在 KV 里的原始 key）：

  ```json
  {
    "version": 2,
    "updatedAt": "2026-12-12T02:30:00.000Z",
    "count": 2,
    "records": [
      {
        "key": "records/ea/e/f13c2335a6913acf40e02c73a5d71ca44d3b9f6441a6c625acdeecc657",
        "recordId": "73025704-a5d5-422f-986c-a4cb869eb47e",
        "matchedName": "油麦的小黄鸭",
        "eaIdCipher": "122d57d77356f0c1f0502e93d90a15d8f673f624d368edb00566ce967d",
        "eaIdSalt": "bad4208fc8e2e9dcc26d5fd11d759b97",
        "eaIdIv": "b578b48dda87f7cddfe6462e",
        "eaIdEncVersion": 2,
        "s": 1.2547,
        "timestamp": "2026-12-12T02:30:00.000Z"
      }
    ]
  }
  ```

- 快照里的 EA ID 仍是密文，不会因为多了这个文件而出现明文；损坏的单条记录会被跳过，不影响其他记录。旧记录如果还带明文 `eaId`，重建时会加密回写记录，快照里只保留密文。
- 需要手动校准时，调用 `POST /api/backup` 并带上 `ADMIN_PASSWORD`，默认走增量重建并返回 `count` / `updatedAt`；加 `?full=1` 会强制全量重读（用于手工改过 KV、绕过 metadata 版本的情况）。旧版本（version 1）或手工放入的快照会被判为无效，首次读取历史时自动重建一次（消耗 1 次 `list`）。
- 成本：一次保存的重建 = 1 次 `list` + 1 次读旧快照 + 1 次读取改动记录 + 1 次写；读路径是 1 次 `get`。也就是说 `list` 只跟保存/删除次数成正比，不再跟历史页刷新次数成正比，也不随记录总数增长（只有首次回填 metadata 时会全量读一次）。
- 并发保存时，两份重建快照可能互相覆盖：被覆盖的那一条只影响「下一次重建之前的列表显示」，记录本体一直在 `records/` 下，下一次保存重建即可恢复；不会丢数据。
- 它是「读模型」而不是「版本备份」：只保留最新一份，不存历史版本，也绕不开 KV 的最终一致性。

### 备份

- 当前版本**不写 `backups/` 版本备份**：同 EA ID 更新时直接覆盖 `records/ea/e/<密文>`；整体数据由上面的 `backup.json` 汇总。
- 旧版本留下的 `backups/` 不会被 `/api/history` 读取，可手动清理；旧备份可能包含明文 EA ID。
- 如果需要真正的可回滚备份，请使用 Cloudflare KV 的导出功能，或自行定期导出 `records/`。

### 定时刷新玩家数据（Cron Trigger）

- `wrangler.toml` 的 `[triggers]` 注册 `crons = ["0 19 * * *", "0 7 * * *"]`：UTC 19 点 = 北京时间次日 03:00，UTC 7 点 = 北京时间 15:00，每天两次。改 cron 表达式要重新 `npx wrangler deploy` 才生效。
- 每次触发按「最久没刷新」挑一批 `records/ea/e/` 记录：用 `EA_CRYPTO_SECRET` 解出 EA ID → 请求一次 Tracker 的 `/v2/profile` → 按前端同一口径取 `kpm`、`kd`、`kills`、`level`，有变化就更新并重算 `s`；`recordId`、`groupName`、`matchedName`、`timestamp` 都不动。
- 「谁最旧」直接读**读路径快照** `backup.json`（1 次 `get`，里面已经是全部记录，每条都带它在 KV 里的 `key` 和加密后的 EA ID），按记录里的 `timestamp`（保存时间 = 最近一次更新时间）升序排序，取最旧的 25 条。不用 `list`，也不用逐条读记录。
- 每次 25 条（`REFRESH_MAX_PER_RUN`），一天两次共 50 个名额，**50 条记录当天就能全部刷一遍**；记录更多时按「最旧优先」往后排，例如 120 条约 3 天轮完。想让每条更勤就多排 cron 时段。
- 写回时把 `timestamp` 顺延成当前时间（刷新即更新保存时间）：它同时是下一轮的排序依据，刷完这批就排到队列末尾，历史页它们也会挪到最前。即使数值没变也会写回一次（其余字段原样），否则它第二天还是最旧的，会把队列卡住。
- 数值有变化时更新 `kpm`/`kd`/`kills`/`level`（记录里有 `rank` 时同步）和 `s`；`metadata.t` 跟着 `timestamp` 一起变，快照重建才看得见这次修改。
- `s` 优先用记录自带的 `formula` 快照重算（与保存时同一套公式）；记录没有 `formula`（默认公式保存的）时用当前全局公式。
- 数值口径与页面「查询并填入」完全一致：KPM / K/D 取 `skillScopes.warfare.skillComponents` 的真人数据（缺失才回退 `stats.all.overview`），击杀数取 `stats.warfare.overview.dividedKills.human`，等级取 `profile.playerProfiles[0].playerCard.rank`（和 `/v2/rank` 的 `rank.career.rank` 同值，75 / 156 / 187 实测一致，所以不需要再请求 `/v2/rank`；响应里没有这个字段时沿用记录里的旧值）。KPM / K/D / 击杀任意一项缺失就整条跳过，不会把好数据覆盖成残缺值。
- 同一记录在 `REFRESH_MIN_INTERVAL_MINUTES`（默认 300 分钟）内不会被重复刷新，防止 Cron 重试或重复投递时白跑。
- 页面手动保存和定时刷新都写同一个 `timestamp`：谁最后更新谁排前面，5 小时内也不会被定时任务重复刷。
- 一轮成功的日志形如 `[refresh] 完成 {"processed":25,"updated":2,...}`，在 Workers Logs 里按 `[refresh]` 搜索；单条失败只计入 `failed`，不影响同一轮的其它记录（失败的记录不会被写回，下一轮还会先被挑到）。
- 配额（免费计划，按调用）：外部 subrequest 最多 50 次（Tracker 请求，一条记录 1 次）；内部服务（KV / R2 / D1）最多 1,000 次操作——**KV 操作属于内部服务，不算在那 50 次里**（见 Workers Limits / KV Limits）。一轮 25 条：外部 25/50；内部 = 读快照 1 + 读公式 1 + 写回 25 + 快照重建（1 次 `list` + 读旧快照 + 重读改动 ≤25 + 1 次写）≈ 55/1,000。KV 免费每日 100,000 读 / 1,000 写 / 1,000 list，一天两次远低于上限；CPU 免费 10ms/次，25 条约 2–3ms 也够用。
- 手动补跑：页面上**没有按钮**，只提供接口 `POST /api/refresh`（请求头 `X-Admin-Password`），参数 `?limit=N`、`?force=1`（忽略 5 小时冷却）、`?dry=1`（只返回差异，不写记录）。手动默认和定时任务一样受 5 小时冷却约束。日常还是靠定时任务轮转；想确认效果看 Workers Logs 里的 `[refresh]` 日志，或 `npx wrangler tail` 盯一次 03:00 / 15:00 的执行。

## 5. 接口

| 方法 | 路径 | 说明 | 鉴权 |
| --- | --- | --- | --- |
| `GET` | `/api/v2/search?name=...&limit=100` | 代理 BF6 Tracker 玩家搜索。 | 无 |
| `GET` | `/api/v2/profile?identifier=...` | 代理 BF6 Tracker 玩家资料。 | 无 |
| `GET` | `/api/history` | 返回历史记录数组（EA ID 为密文），默认直接读 `backup.json` 快照。 | 无 |
| `GET` | `/api/formula` | 返回全局 S 值公式；未保存过时返回默认公式。 | 无 |
| `POST` | `/api/formula` | 保存全局 S 值公式。 | 管理密码 |
| `POST` | `/api/verify-password` | 校验管理密码，请求头 `X-Admin-Password`。 | 管理密码 |
| `POST` | `/api/delete` | 多选删除历史记录。 | 管理密码 |
| `POST` | `/api/backup` | 重建读路径快照 `backup.json`；`?full=1` 强制全量重读。 | 管理密码 |
| `POST` | `/api/refresh` | 手动补跑一轮玩家数据刷新（页面无按钮，参数 `?limit=N`、`?force=1`、`?dry=1`）。 | 管理密码 |
| `POST` | `/api/save` | 新增或更新一条历史记录（以 `eaId` 为 key）。 | 无 |
| `OPTIONS` | 任意 | CORS 预检，返回 `204`。 | 无 |

- 允许跨域来源为 `*`，允许的请求头为 `Content-Type` 和 `X-Admin-Password`。
- 除 `OPTIONS` 外，接口只接受表中列出的方法，其他方法返回 `405`；未知路径返回 `404`。
- 所有接口（`OPTIONS` 除外）都受「防抖与限流」一节的每 IP 限流约束，超限返回 `429` 和 `Retry-After: 60`。
- `/api/verify-password`：密码正确返回 `{ "status": "ok" }`；密码错误返回 `401`；未配置 `ADMIN_PASSWORD` 时返回 `503`。
- `/api/formula`：`GET` 返回 `{ "formula": { "weights": {...}, "baselines": {...} }, "updatedAt": "..." }`，KV 中没有配置时返回默认公式；`POST` 需要请求头 `X-Admin-Password`，请求体 `{ "formula": { "weights": { "kpm": 50, "kd": 40, "kills": 5, "level": 5 }, "baselines": { "kpm": 1.1, "kd": 1.7, "kills": 15000, "level": 400 } } }`，权重必须在 0–100 之间、基准值必须大于 0。密码错误 `401`，未配置 `ADMIN_PASSWORD` `503`，公式格式不正确 `400`，请求体上限 8 KiB。
- `/api/save` 请求体上限为 64 KiB，超过返回 `413`；JSON 无效或字段校验失败返回 `400`；KV 写入失败返回 `500`。
- `/api/delete` 请求体 `{ "records": [{ "recordId": "..." }] }`（`key` 可选，也兼容旧的 `{ "recordIds": [...] }`），请求头 `X-Admin-Password`；成功返回 `{ "status": "success", "deleted": 2, "deletedIds": ["..."] }`。密码错误 `401`，未配置 `ADMIN_PASSWORD` `503`，没有选择记录 `400`，超过 500 条 `400`，请求体超过 32 KiB `413`。
- `/api/backup`：`POST`，请求头 `X-Admin-Password`，无请求体。默认按 metadata 版本做增量重建，成功返回 `{ "status": "success", "key": "backup.json", "full": false, "count": 12, "updatedAt": "..." }`；带 `?full=1` 时强制全量重读（`full: true`），用于手工改过 KV 之后校准。密码错误 `401`，未配置 `ADMIN_PASSWORD` `503`，写入失败 `500`，`GET` 等其他方法返回 `405`。
- `/api/refresh`：`POST`，请求头 `X-Admin-Password`，页面不提供按钮。和 Cron Trigger 走同一段逻辑：读一次 `backup.json` 快照 → 按 `timestamp` 取最旧的一批 → 查 Tracker → 写回。返回 `{ "status": "success", "processed": 8, "updated": 2, "unchanged": 6, "skipped": 0, "failed": 0, "total": 57, "maxPerRun": 8, "dryRun": false, "records": [...] }`。`?limit=N` 改本轮条数（仍受 `REFRESH_HARD_MAX_PER_RUN` 限制），`?force=1` 忽略 5 小时冷却，`?dry=1` 只算差异、不写记录（快照本身缺失时会先重建一次 `backup.json`，那是读模型、不是数据）。默认与定时任务一样遵守冷却。密码错误 `401`，未配置 `ADMIN_PASSWORD` 或 `EA_CRYPTO_SECRET` `503`，`GET` 等其他方法返回 `405`。
- `/api/history` 返回的每条记录包含 `eaIdCipher`、`eaIdSalt`、`eaIdIv`、`eaIdEncVersion`，不包含明文 `eaId`；页面不解密，只用记录里的明文字段（玩家名称、群内名称、各项数值）渲染表格。
- `POST /api/save` 请求体中的 `eaId` 会通过 HTTPS 传给 Worker，Worker 收到后立即加密再写入 KV。

`POST /api/save` 请求体示例：

```json
{
  "matchedName": "PlayerName",
  "eaId": "ea-or-steam-identifier",
  "platform": "pc",
  "rank": 42,
  "groupName": "群内名称",
  "kpm": 1.23,
  "kd": 2.34,
  "kills": 318,
  "level": 42,
  "s": 0.5678
}
```

- `matchedName` 和旧字段 `name` 至少提供一个，Worker 优先使用 `matchedName`。
- `eaId` 必填（兼容旧字段 `identifier`），用于生成历史记录 key；缺少时返回 `400`。
- `recordId` 和 `timestamp` 可以省略：如果省略，新记录会自动生成 `recordId` 并使用服务器时间；更新记录会保留原 `recordId` 并刷新 `timestamp`。

成功响应：

```json
{
  "status": "success",
  "count": 12,
  "updated": true,
  "message": "该 EA ID 的记录已更新",
  "record": {
    "key": "records/ea/e/f13c2335...",
    "recordId": "8f4c2a6e-...",
    "matchedName": "PlayerName",
    "eaIdCipher": "0f1e2d...",
    "eaIdSalt": "a1b2c3...",
    "eaIdIv": "d4e5f6...",
    "eaIdEncVersion": 2,
    "s": 0.5678,
    "timestamp": "2026-12-11T14:00:00.000Z"
  }
}
```

- `record` 是刚保存的加密记录，并带上它在 KV 里的 `key`（密文 key）。页面会先用它更新本地列表，删除时也能直接按 key 删除；历史记录只在首次切到历史 Tab 时自动拉取一次，之后点「刷新历史」重新拉取，拉取时会合并本次会话保存的记录，避免 KV 最终一致性导致刚保存看不到。
- 新增记录时 `updated` 为 `false`，`message` 为 `记录保存成功`；`count` 直接取读路径快照的记录数估算（新记录 +1，更新已有 EA ID 不变），不再为统计它额外 `list` 一次。快照缺失或并发写入时 `count` 可能为 `null` 或短暂不精确，快照重建后以文件里的 `count` 为准。

## 6. 历史记录字段

每条历史记录单独存放在 `records/ea/e/<密文>`，记录内容如下（EA ID 已加密）：

```json
{
  "recordId": "8f4c2a6e-...",
  "matchedName": "PlayerName",
  "eaIdCipher": "0f1e2d...",
  "eaIdSalt": "a1b2c3...",
  "eaIdIv": "d4e5f6...",
  "eaIdEncVersion": 2,
  "platform": "pc",
  "rank": 42,
  "groupName": "群内名称",
  "kpm": 1.23,
  "kd": 2.34,
  "kills": 318,
  "level": 42,
  "s": 0.5678,
  "timestamp": "2026-12-11T14:00:00.000Z"
}
```

- `eaIdCipher` 是 AES-256-GCM 密文的十六进制表示；`eaIdSalt`（16 字节）和 `eaIdIv`（12 字节）同样是十六进制。
- `eaIdEncVersion` 当前为 `2`，用于区分旧格式和以后升级加密方案。
- 记录中不再保存明文 `eaId`；KV key `records/ea/e/<密文>` 由同一套方案确定性加密 EA ID 得到，不含明文，同一 EA ID 始终对应同一个 key，因此仍可用于定位和更新。
- `/api/history` 和保存响应里的记录会额外带 `key`（该记录的 KV key，密文形式），页面删除时用它直接定位记录，不必再 `list` 全表；`key` 不是记录内的持久字段，`backup.json` 里也有同样的 `key`。
- `kills` 保存的是**真人击杀数**（对应 Tracker 的 `overview.dividedKills.human`），不是含 AI 击杀的总击杀数；字段名为了兼容旧数据没有改动。
- `kpm`、`kd` 同样是真人对手口径，由页面按接口原值四舍五入到两位小数后提交。

## 7. 安全与限制

- `POST /api/save` 没有鉴权。任何能访问站点的人都可以新增或覆盖记录；`ADMIN_PASSWORD` 用于 `/api/verify-password` 校验、页面编辑解锁、`/api/delete` 和写入 `/api/formula`，不是保存接口的访问控制。公开部署前建议给保存接口增加鉴权，或使用 Cloudflare Access / WAF / Rate Limiting 限制访问。
- 默认限流是单 isolate 的内存计数（未配置 `RATE_LIMITER` 绑定时），只能缓解同一实例上的突发请求，不能替代 Cloudflare WAF / Rate Limiting，也不能阻止分布式来源的滥用。
- EA ID 的加密密钥只存在于 Worker Secret（`EA_CRYPTO_SECRET`），源码和页面都不包含它，因此匿名访客无法从页面或接口拿到明文 EA ID。能拿到该 Secret 或 Cloudflare 账号权限的人仍可解密，所以这是存储层保护，不是端到端保密。
- KV 的 key 是确定性 AES-GCM 密文，不含明文 EA ID；持有共享密钥的人仍可对候选 EA ID 重算 key 并比对，但这比直接暴露明文多一层保护。
- 修改或更换 `EA_CRYPTO_SECRET`（或派生参数、版本号）会导致已有记录无法解密、旧 key 也无法重算；页面已不持有密钥，不能再协助迁移。只改代码不动密钥时，派生结果完全一致，无需迁移。
- 旧版本留下的 `backups/` 可能包含明文 EA ID，建议清理；当前版本不再写备份。
- `/api/history` 公开可读；接口 CORS 为 `*`。
- KV 是最终一致性存储，多人几乎同时保存同一条记录时仍可能出现读-改-写覆盖竞争；当前方案适合低频记录，不是强事务数据库。
- 每次保存主要产生 1 次按加密 key 读取 + 1 次写入 + 1 次读取 `backup.json` 估算 `count`，并排队重建一次 `backup.json`（1 次 `list` + 1 次读旧快照 + 只读版本变了的记录 + 1 次写）；如果发现旧格式 key，会额外读取/删除旧 key。删除带 `key` 时每条 1 次读取 + 1 次删除，并同样排队重建一次（不会重读其它记录）。key 已不存在时也不再回退，只有旧页面或没有 `key` 的旧记录才回退全量查找。`/api/history` 走快照时只需要 1 次 `get`；只有快照缺失/版本过旧时才回退到 1 次 `list` + 批量读（批量读按 1 次操作计算）。记录版本存在 key 的 metadata 里，`list` 免费带回，不额外计费。
- KV key 长度随 EA ID 长度变化（`(EA ID 字节数 + 16) × 2` 个十六进制字符），远小于 KV 的 512 字节 key 上限；玩家名称、群内名称仍没有长度限制。保存接口只校验 `s` 为非负数值，不会按全局公式重算；公式配置本身由 `/api/formula` 校验（四项齐全、权重 0–100、基准值大于 0）。
- 全局公式对所有人可读，但写入需要 `ADMIN_PASSWORD`；普通访客只能使用管理员保存的公式，不能修改。
- BF6 Tracker 可能调整 API 或限制来自 Cloudflare 的请求；请求上游发生异常时 Worker 返回 `502`，上游的非 2xx 状态会原样透传。
- `API_BASE` 是同域的相对路径（空字符串）；改成独立域名后要重新部署页面，并确认该域名在页面的 CSP/混合内容限制之内。

## 8. 常见问题

| 现象 | 排查方向 |
| --- | --- |
| `npm install` 提示 Node 版本过低 | wrangler 4 要求 Node **22.19+**，升级 Node LTS 后重跑 `npm install`。 |
| 部署报 `[assets]` 或 `assets` 未知字段 | 本地 wrangler 太旧；`npm i -D wrangler@latest` 后重新部署。 |
| `503`，提示未配置 `ADMIN_PASSWORD` | 在 Worker 的 Variables and Secrets 中添加 Secret `ADMIN_PASSWORD`，保存后重新部署。 |
| `503`，提示未配置 `EA_CRYPTO_SECRET` | 执行 `npx wrangler secret put EA_CRYPTO_SECRET` 填入至少 32 个字符的随机密钥（不要用占位符），然后重新访问页面。 |
| 历史记录显示「解密失败」 | 该提示已随版本移除；若仍看到，说明浏览器缓存了旧页面，强制刷新即可。 |
| `/api/history` 或保存返回 `500` | 检查 KV 绑定名是否为 `BF6_HISTORY`，以及 namespace 是否可用。 |
| `502`，提示 BF6 Tracker 请求失败 | 检查上游 API 是否可访问、路径或参数是否变化，以及 Cloudflare 是否被上游限制。 |
| `400`，提示查询数据不完整 | Tracker 返回的 KPM、K/D、真人击杀或等级缺失/无效，重新查询或换用其他玩家数据。 |
| `400`，提示缺少 EA ID | 没有成功查询玩家，或请求体缺少 `eaId`；重新查询后再保存。 |
| 删除时提示先解锁 | 删除需要管理密码；切换到「历史记录」Tab，在表格上方的密码框输入 `ADMIN_PASSWORD` 并点击「解锁删除」。 |
| `401`，删除提示管理密码错误 | 页面内存中的管理密码错误或已失效；重新锁定后再解锁。 |
| `/api/formula` 返回 `404` 或页面提示未同步 | 部署的是旧版 Worker；重新部署当前 `worker.js`，然后刷新页面。 |
| 打开 `/` 返回 404，或页面打不开 | 确认 `wrangler.toml` 的 `[assets]` 指向 `./public`，且 `public/index.html` 确实存在并已随 Worker 部署；Dashboard 里手动贴代码不会上传静态资源。 |
| 页面能打开但接口全部 `404` | 部署的 Worker 没有 Static Assets 入口分流，或请求路径不是 `/api/*`；重新部署当前 `worker.js`。 |
| 改了 `public/index.html` 但页面没变化 | 浏览器缓存，或这次部署没包含 `public/`；强制刷新，并确认部署日志里有上传静态资源。 |
| 页面与接口不同域，提示跨域/混合内容 | 页面里 `API_BASE` 被改成了别的地址；同域部署时应为空字符串。 |
| 保存公式提示 `401` | 管理密码错误、已修改或页面已重新锁定；重新解锁后再保存。 |
| 删除后刷新又出现 | KV 删除是最终一致性；页面已在本地移除，稍后刷新即可。 |
| 表格里的「EA ID」列显示的是玩家名称 | 表头沿用旧名，数值 EA ID 已加密存储、不再展示。 |
| 换了 `EA_CRYPTO_SECRET` 后历史记录读不出来 | 旧记录由旧密钥加密，无法用新密钥解密；页面也不再持有密钥，无法协助迁移。换密钥前请先决定旧数据如何处理。 |
| 空 KV 首次插入或同 EA ID 更新出现 `backups/` | 当前版本任何保存都不会写 backup；如果出现，说明部署的是旧版 Worker。旧版初始版本每次保存都会写 `backups/<时间戳>.json`，请重新部署当前 `worker.js` 并清理旧 key。 |
| KV 里有记录但历史为空 | 确认 Worker 是当前版本；`/api/history` 只保留 `records/ea/` 和 `records/legacy/` 下的记录，旧 `history.json` 和旧的 `records/ea/<EA ID>` key 会在首次访问时自动迁移。 |
| KV 里没有 `backup.json` 或内容不更新 | 它是 `/api/history` 的读路径：缺失或版本过旧时，首次读取历史会自动回退全量读取并重建；也可以调用 `POST /api/backup`（带 `X-Admin-Password`）立即重建。记录本体在 `records/` 下，快照缺失不影响数据。 |
| 在 Dashboard 手改了记录内容，历史页没变 | 重建按 `metadata.t`（保存时间戳）判断版本，手改 value 不会改 metadata。调用 `POST /api/backup?full=1` 强制全量重读即可校准。 |
| KV 里同时有 `records/ea/e/<密文>`、`records/ea/h/<64 位十六进制>` 和旧的 `records/ea/<EA ID>` | 正常迁移中间状态；读取历史或下次保存会保留时间较新的一条并删除旧 key。 |
| `413`，提示请求内容过大 | 保存请求体超过 64 KiB，检查是否提交了多余字段。 |
| 保存成功但历史列表暂时没有新记录 | Cloudflare KV 是最终一致性存储，其他位置最多约 60 秒后才看到；页面已用保存响应先显示这条记录。需要强一致请改用 D1 或 Durable Objects。 |
| 保存成功但页面列表未更新 | 同上；点击“刷新历史”可重新拉取，若仍未出现请等 KV 传播完成或检查是否被旧记录覆盖。 |

## 9. 免责声明

- 本项目为个人非官方工具，与 Electronic Arts、DICE 及 BF6 Tracker 均无关联，也未获得其授权或认可；相关商标与内容归各自所有者。
- 玩家数据来自 BF6 Tracker 公开接口，可能存在延迟、缺失或不准确；S 值按本页自定义公式计算，仅供群内娱乐参考，不代表官方评价，也不构成任何排名或资格认定，请以游戏内和 BF6 Tracker 官方页面为准。
- 历史记录中的玩家 EA ID 已加密存储，KV 记录与 `/api/history` 响应中不含明文 EA ID；玩家名称、群内名称和各项数值仍为明文。加密主密钥只保存在 Worker Secret 中，不下发到浏览器，页面不解密也不展示 EA ID。该措施避免 EA ID 明文出现在存储和接口里，但不构成端到端保密（持有 Worker Secret 者仍可解密）。KV key 使用确定性密文，同一 EA ID 始终对应同一个 key，这是更新记录所必需的。
- 本项目按“现状”提供，不对可用性、准确性或适用性作任何担保；因使用或无法使用本项目造成的任何直接或间接损失，作者不承担责任。
- 如权利人认为页面内容（包括玩家数据、名称或商标）侵犯其合法权益，请发送邮件至 `bf6-svalue-email@66551818.xyz`，核实后会尽快删除或调整相关内容。
- 本项目仅供交流学习使用，请勿将页面数据用于商业用途、对外排名或骚扰他人。

## 10. 许可

本项目基于 [MIT 许可证](LICENSE) 开源，版权归 `nanocch` 所有。

- 可以自由使用、修改、分发本项目代码（含商业用途），只需保留版权声明和许可证文本。
- 页面数据来自 BF6 Tracker 公开接口，相关商标与数据权利归各自所有者，不在本许可证的授权范围内。
- 软件按“现状”提供，不附带任何担保；具体条款以 [LICENSE](LICENSE) 为准。
