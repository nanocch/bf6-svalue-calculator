# BF6 玩家查询与 S 值计算器

输入玩家 ID 后按回车或点击「查询并填入」。如果有多个匹配结果，点击要查询的玩家。查询成功后，页面会根据 BF6 Tracker 的战绩计算 S 值。

## 保存与查看群内榜单

- **02 / 玩家数据**中的群内名称默认使用「已填入 xxx 的数据」里的玩家名，每次查询成功后都会更新。保存前可改成群内昵称。四项战绩始终只读。
- 点击「保存当前记录」即可保存。同一 EA ID 再次保存会更新已有记录。
- 打开 `/#history` 查看榜单，默认按 S 值从高到低排列。可按群内名称或 EA ID 搜索，也可切换到按保存时间排序。
- S 值从低到高依次用灰绿、薄荷绿、雾蓝和香槟金标示。鼠标悬停在分数上只显示对应称号（薯薯、薯条、Pro、大Pro）。

页面和 API 由同一个 Cloudflare Worker 提供。历史页的「刷新历史」只重新读取已存数据。要从 Tracker 拉取最新战绩，请使用[手动刷新接口](#手动刷新)。

## 玩家数据刷新

### 自动刷新

生产和独立测试 Worker 每天按北京时间 **03:00、04:00** 各执行一次。两份 Wrangler 配置使用 UTC，分别为 `0 19 * * *` 和 `0 20 * * *`。修改后需部署到对应环境才会生效。

- 每轮从快照中选择使用加密 EA ID 键的记录，按最近保存或刷新时间从早到晚取前 25 条（`REFRESH_MAX_PER_RUN`）。
- 同一记录的最小刷新间隔为 300 分钟（`REFRESH_MIN_INTERVAL_MINUTES`）。04:00 会跳过 03:00 刚写回的记录。若所有记录都在冷却期内，本轮不会查询 Tracker。
- 先选取，再逐条检查。跳过或失败后不补位，因此每天实际更新的记录可能少于 50 条。

### 手动刷新

向 `POST /api/refresh` 发送请求，在 `X-Admin-Password` 请求头中提供管理密码。参数放在 URL 中，无需请求体。

| 参数 | 作用 |
| --- | --- |
| `limit=N` | 最多选取 N 条，传正整数。省略时使用环境配置，超过 100 按 100 处理 |
| `force=1` | 跳过最小刷新间隔，仍按最旧优先选取 |
| `dry=1` | 查询 Tracker 并报告差异，不写回本轮战绩或刷新时间。快照无效时仍可能重建快照 |

以下 PowerShell 示例先预览 10 条。将域名换成目标站点，输入密码时不会回显。

```powershell
$site = 'https://example.com'
$password = Read-Host '管理密码' -AsSecureString
$headers = @{ 'X-Admin-Password' = [System.Net.NetworkCredential]::new('', $password).Password }
$result = Invoke-RestMethod -Method Post -Uri "$site/api/refresh?force=1&limit=10&dry=1" -Headers $headers
$result.records | Format-Table matchedName, status, changed, reason
```

确认后在同一个 PowerShell 窗口执行写入。两次请求各自选取当时最旧的记录。

```powershell
Invoke-RestMethod -Method Post -Uri "$site/api/refresh?force=1&limit=10" -Headers $headers
Remove-Variable headers, password
```

返回结果中，`processed` 是本轮处理数，包含跳过和失败的记录。实际写入时，`updated` 表示战绩变化，`unchanged` 表示战绩未变但已推进时间戳。预览时查看 `records` 中的 `changed` 状态。明细不列出未变化的记录。

出现 `skipped` 时查看 `skipReasons`。常见原因有冷却中（`recent`）、无法解出 EA ID（`no-ea-id`）和战绩不完整（`incomplete-stats`）。`failed` 大于零时查看对应记录的 `reason`。默认内存限流对该接口按 IP 每分钟允许 3 次请求，预览也计入。

## S 值计算

默认公式为 `S = 0.50 × KPM / 1.1 + 0.40 × KD / 1.7 + 0.05 × 真人击杀数 / 15000 + 0.05 × 等级 / 400`。保存时 S 值四舍五入到小数点后四位。

KPM 和 K/D 优先取真人数据，缺失时回退到总览指标。击杀数只取真人击杀。刷新时若缺少这三项中的任一项，会跳过该记录。若只缺等级，则沿用原值。

管理员可在「03 / S 值结果」展开「自定义公式」，输入管理密码并点击「解锁编辑」，修改并保存全局公式。删除历史记录需要在历史页另行解锁。

刷新时仅在战绩字段发生变化后重算 S 值，优先使用记录自带的有效公式，其次使用全局公式，全局公式不可用时使用默认值。**仅修改公式后，即使强制刷新，也不会重算战绩未变化的记录。**

## 本地开发

需要 Node.js 22.19.0 或更高版本。在项目根目录运行 `npm ci`，然后创建不提交到 Git 的 `.dev.vars` 文件。

```dotenv
ADMIN_PASSWORD="替换为本地管理密码"
EA_CRYPTO_SECRET="替换为至少32个字符的随机密钥"
```

可用以下命令生成密钥。已有加密记录的环境应保留原密钥，换密钥会影响旧记录的解密和匹配。

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

运行 `npm run dev`，打开终端显示的本地地址。若本机无法直连 Tracker，可在 `.dev.vars` 中设置 `LOCAL_TRACKER_RELAY=https://你的站点域名` 并重启。该站点需已部署本项目，地址不带 `/api`。这只转发页面的搜索和详情查询，后台刷新仍直连 Tracker。

前端源文件在 `public/`，构建脚本将 HTML 片段合并到 `dist/index.html` 并复制 CSS 和 JavaScript。单独构建用 `npm run build`。Worker 入口为 `worker.js`，接口实现位于 `server/`。运行 `node --test` 可验证 Tracker 查询和本地转发逻辑。

## 部署

| 环境 | 配置文件 | 本地预检 | 发布 |
| --- | --- | --- | --- |
| 生产 | `wrangler.toml` | `npm run check` | `npm run deploy` |
| 独立测试 | `wrangler.dev.toml` | `npm run check:dev` | `npm run deploy:dev` |

1. 运行 `npx wrangler login`。先核对目标配置中的 Worker 名称和 `BF6_HISTORY` 绑定。仓库已填写 KV ID，部署到其他账户时需换成自己的 ID。新建命名空间可用 `npx wrangler kv namespace create BF6_HISTORY`。
2. 为每个环境分别设置管理密码和加密密钥。本地 `.dev.vars` 不作为线上密钥使用。以下命令针对生产，独立测试使用同样的命令并追加 `--config wrangler.dev.toml`。

   ```sh
   npx wrangler secret put ADMIN_PASSWORD
   npx wrangler secret put EA_CRYPTO_SECRET
   ```

3. 按表格运行目标环境的预检和发布命令。两者都会构建前端。默认发布命令始终指向生产，切换 Git 分支不会切换配置。
4. 如使用分支预览，核对 `wrangler.toml` 中的 `[[previews.kv_namespaces]]`，并在 Previews Base 单独配置两个密钥。预览、独立测试与生产使用不同的 KV。

## 接口与存储

管理接口统一使用 `X-Admin-Password` 请求头。提交 JSON 时使用 `Content-Type: application/json`。

| 方法与路径 | 权限 | 用途 |
| --- | --- | --- |
| `GET /api/v2/search?name=...&limit=10` | 公开 | 搜索玩家 |
| `GET /api/v2/profile?identifier=...` | 公开 | 查询玩家详情 |
| `GET /api/history` | 公开 | 读取历史记录 |
| `POST /api/save` | 公开 | 按 EA ID 保存或覆盖记录 |
| `GET /api/formula` | 公开 | 读取全局公式 |
| `POST /api/formula` | 管理员 | 保存权重和基准值 |
| `POST /api/verify-password` | 管理员 | 校验管理密码 |
| `POST /api/delete` | 管理员 | 批量删除，接受 `records` 或 `recordIds` 数组 |
| `POST /api/refresh` | 管理员 | 查询 Tracker 并更新历史战绩 |
| `POST /api/backup` | 管理员 | 从 KV 重建历史快照，`?full=1` 强制重读所有记录 |

KV 中的 `records/` 保存独立记录，`config/s-formula` 保存全局公式。`backup.json` 是历史页使用的快照，写入后可能短暂滞后。直接修改 KV 后如需同步历史页，可调用 `POST /api/backup?full=1`。该操作不会查询 Tracker。

保存接口要求玩家名（`matchedName` 或 `name`）、群内名称（`groupName`）、EA ID（`eaId` 或 `identifier`）以及非负数值 `kpm`、`kd`、`kills`、`level`、`s`。接口接受客户端提交的数值，页面编辑锁无法防止直接提交。

新记录的 EA ID 加密存储，玩家名、群内名称和战绩可公开读取。两份配置均设置了 `redact_query_string = false`，日志可能包含查询中的玩家名或 EA ID。请勿把管理密码放入 URL。

## 数据来源与许可

本项目是非官方工具，与 Electronic Arts、DICE 和 BF6 Tracker 无关联。战绩来自 BF6 Tracker，可能存在延迟或缺失。S 值仅供群内交流参考，请勿将玩家数据用于商业用途、对外排名或骚扰他人。如需反馈侵权或申请删除内容，请联系 [bf6-svalue-email@66551818.xyz](mailto:bf6-svalue-email@66551818.xyz)。

代码遵循 [MIT 许可证](LICENSE)。第三方数据和商标的权利归各自所有者。
