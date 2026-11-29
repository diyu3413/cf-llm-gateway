# cf-llm-gateway

把上游密钥放在网关，给每个客户端发一把自己的网关密钥。平时用哪个模型、失败后换哪一个，都在 `/admin` 里调，不用挨个改客户端。只需要 API 可以部署 **Pages 纯网关版**；还想在浏览器里和模型一起整理文件，就选带 `/agent` 的 **Workers 合并版**。

## 目录

| 搭建网关 | [部署方式](#部署方式) · [配置第一个模型和密钥](#使用步骤) |
| 接入客户端 | [端点速查](#现有端点与路由) · [Responses 接入](#codex-直接接入-responses) · [调用与回退](#调用行为说明) |
| 处理图片和录音 | [全局选模](#全局生图与-stt-模型) · [生成图片](#图片生成) · [编辑图片](#图片编辑) · [音频转写](#音频转写) |
| 配模型、看用量 | [上下文窗口](#模型上下文窗口) · [Workers AI 原生绑定](#workers-ai-原生绑定) · [用量统计](#用量统计) |
| 维护或排查 | [目录结构](#目录结构) · [本地开发](#本地开发) · [安全](#安全) · [常见问题](#常见问题) |

## 功能一览

- **接上游。** 选提供商预设或填自定义地址，搜索模型后按需加入调用链。模型能力可以手工确认；上下文窗口优先读上游，读不到再查匹配的目录记录，都没有才用默认值。
- **接客户端。** 对外提供 OpenAI 兼容接口和 Anthropic Messages。聊天可按顺序回退，也可以开严格路由；向量请求固定一个模型，避免同一个索引里混入不同向量空间。
- **看清一次请求去了哪。** 「用量」可以按密钥、模型和接口查看。默认用 KV，也可显式启用 D1。生图和转写只向上游提交一次，结果不明时不自动重发。
- **按需启用。** Workers 合并版带[内嵌 Agent](#内嵌-agentdemo)；只想用网关不用配文件工作区。另有[首页伪装](#伪装域名)和[优选 IP](#优选ip)，都不是接入模型的前提。

## 目录结构

<details>
<summary>展开源码目录（只想搭网关，可以直接看下面的部署方式）</summary>

```text
cf-llm-gateway/
├─ src/
│  ├─ index.js              # Worker 入口 / 路由（纯网关；Pages 产物从这里打包）
│  ├─ combined.js           # 合并版入口：网关 + 内嵌 Agent（Workers 轨道的 main）
│  ├─ lib/
│  │  ├─ crypto.js          # 哈希 / HMAC / 随机 Key
│  │  ├─ http.js            # JSON 响应、CORS、OpenAI 错误结构
│  │  ├─ presets.js         # 各大模型服务商预设 base URL 与鉴权方式
│  │  ├─ caps.js            # 模型能力标注及请求需求识别
│  │  ├─ config.js          # KV 读写 + 内存缓存
│  │  ├─ usage.js           # 用量统计、token 估算、响应体计量
│  │  ├─ disguise.js        # 首页伪装（环境变量 url）
│  │  ├─ auth.js            # 管理员会话 / 对外 API Key 校验（支持 Bearer 与 x-api-key）
│  │  ├─ discovery.js       # 拉取上游 /models
│  │  ├─ image-generation.js # 图片路由：Images 与 Responses 图片工具
│  │  ├─ image-edits.js     # 校验上传的原图、蒙版与尺寸
│  │  ├─ audio-transcription.js # 音频转写
│  │  ├─ chain.js           # 调用顺序、冷却表
│  │  └─ proxy.js           # 核心：模型聚合、按顺序故障转移调用、流式回写
│  ├─ routes/
│  │  ├─ openai.js          # /v1/chat/completions、/v1/models 等
│  │  ├─ anthropic.js       # Anthropic Messages 格式 ⇄ OpenAI 格式互转（含流式 SSE）
│  │  └─ admin.js           # /admin 后台 JSON 接口
│  ├─ agent/                # 内嵌 Agent（cf-agent-web 的同步拷贝，勿手改；两个覆盖实现除外）
│  │  ├─ index.js           # agent 路由（合并版挂在 /agent 下）
│  │  ├─ do/session.js      # 每会话一个 Durable Object：历史/WS/定时任务
│  │  ├─ lib/               # 工作区工具、agent 循环、SSE、设置……
│  │  │  ├─ fetchchat.js    # 【覆盖实现】内嵌模型通道：直调网关 runChain
│  │  │  └─ features.js     # 【覆盖实现】内嵌特性：模型列表来自「模型链」
│  │  └─ ui/                # agent 前端（与网关共用 tokens.js 的拷贝）
│  └─ ui/
│     ├─ tokens.js          # MD3 设计令牌（颜色/形状/高度/动效；与 cf-agent-web 共用的拷贝，改动需两边同步）
│     ├─ css.js             # Material Design 3 样式（含移动端抽屉、动效）
│     ├─ app.js             # 管理面板前端，构建时整个内联进 HTML
│     └─ html.js            # 页面骨架
├─ migrations/              # agent 的 D1 建表迁移（纯网关轨道用不到）
├─ test/
│  ├─ smoke.mjs             # 路由、故障转移、密钥、用量、伪装
│  ├─ anthropic.mjs         # 协议桥接
│  ├─ ui.mjs                # 最小 DOM 桩：逐页渲染 + 标签配对校验
│  ├─ usage-d1.mjs          # 真实 SQLite：并发、幂等、重置、历史与 UI 后端状态
│  ├─ upstream-usage.mjs    # usage 参数兼容、预算、取消与错误脱敏
│  ├─ security.mjs          # 错误 ID、伪装隔离、登录/密钥限速
│  ├─ sync-agent.mjs        # 镜像检查与陈旧清理
│  └─ agent-embed.mjs       # 内嵌 Agent 模型通道（runChain 直调、用量记账、故障转移）
├─ scripts/
│  ├─ sync-agent.mjs        # 从 cf-agent-web 同步 agent 源码
│  └─ smoke-combined.mjs    # 合并版本地全栈冒烟
├─ dist/
│  └─ _worker.js            # 打包产物（已随仓库提交，可直接用）
├─ build.mjs                # 零依赖打包器
├─ wrangler.toml            # Workers 轨道配置（Pages 轨道不读它）
├─ package.json
└─ LICENSE (MIT)
```

</details>

## 部署方式

同一份源码，两条轨道按需选（可以只部署其中一条，也可以两条同时存在）：

| | Workers 合并版（全功能） | Pages 纯网关版 |
| --- | --- | --- |
| 入口文件 | `src/combined.js`（wrangler.toml 的 main） | `dist/_worker.js`（`node build.mjs` 产物，只含网关） |
| 部署方式 | `npx wrangler deploy` 或 GitHub 连接（Workers Builds） | dashboard 拖拽上传（原有流程，一步没变） |
| 功能 | 网关全部功能 **+ 内嵌 Agent** | 纯网关（无 Agent —— Pages 平台不支持 Durable Objects） |
| 资源绑定 | KV + D1 + R2 + Durable Objects | KV；D1 用量统计可选 |
| 环境变量/密码 | dashboard「变量和机密」里配 | dashboard「环境变量」里配（和以前一样） |

**要点**：

- 密码与变量一律在 **dashboard 项目设置**里改（`admin_password` 用 Secret 类型），`wrangler.toml` 的 `[vars]` 段刻意保持注释——配置文件里的 vars 会在每次部署时覆盖 dashboard 的值
- wrangler.toml 里的 KV/D1 **资源 ID 只是标识符不是凭证**，可以提交进 GitHub； Workers 的 KV 若复用 Pages 绑定的同一个命名空间，提供商/模型链/密钥配置自动继承
- Workers 合并版首次部署前需要 `wrangler d1 migrations apply DB --remote` 建 agent 的表，且把 wrangler.toml 里的占位 ID 换成真实值
- 域名如果在 Pages 上，想给 Worker 用需先解绑再绑到 Worker（有秒级切换窗口）；不着急可以先两条轨道并存、用不同子域名
- **dashboard 绑定页 vs wrangler.toml 的优先级**：走 GitHub 连接部署且仓库带 wrangler.toml 时，每次部署以配置文件为准——D1/R2/KV/DO 只在 dashboard 绑定页里加、不写进配置文件的话，下次部署会被冲掉；而「变量和机密」（admin_password 等 Secret）不受影响，在 dashboard 加是安全的。Worker 名字也以配置文件的 `name` 为准，连接仓库前建议删掉随机名的临时 Worker，改走"连接 Git 存储库"的创建流程

### 部署时需填写的变量与资源名称

**Workers 合并版 —— 写进 `wrangler.toml` 的资源绑定**（ID 只是标识符不是凭证，可提交；`binding` 是代码识别名，固定不可改）：

| 名称（填什么） | 值（怎么填） | 去哪拿 |
| --- | --- | --- |
| `binding = "KV"` | 固定写 `KV` | — |
| `id = ...`（KV） | 你的 KV 命名空间 ID；**复用 Pages 绑定的同一个**则配置自动继承 | dashboard → 存储 → KV → 命名空间详情 |
| `binding = "DB"` | 固定写 `DB` | — |
| `database_name = "agent-web"` | 创建 D1 时自己起的名字 | `wrangler d1 create agent-web` 或 dashboard → D1 |
| `database_id = ...`（D1） | 创建后输出的 UUID | dashboard → D1 → 数据库详情，或 create 命令输出 |
| `binding = "WORKSPACE"` | 固定写 `WORKSPACE` | — |
| `bucket_name = "agent-workspace"` | 创建 R2 桶时自己起的名字 | `wrangler r2 bucket create agent-workspace` 或 dashboard → R2 |
| `SESSIONS` / `AgentSession` / `migrations` | 固定，照抄 wrangler.toml | 无需修改 |

**Workers 合并版 —— dashboard「设置 → 变量和机密」**（随时可改，保存即生效）：

| 变量名 | 值 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `admin_password` | 你的管理密码 | Secret | ✅ | `/admin` 与 `/agent` 登录共用 |
| `url` | `www.bing.com` 或 `off` | 文本 | ❌ | 首页伪装；不设默认伪装 bing |
| `SESSION_SALT` | 随机字符串 | Secret | ❌ | 会话签名加盐，建议设 |
| `SILENCE_ERRORS` | `1` | 文本 | ❌ | 关闭内部错误日志；500 响应无论此开关都脱敏，仅提供请求 ID |

**Pages 纯网关版 —— dashboard 项目设置**（和合并版同名变量含义一致）：

| 位置 | 名称 | 值 | 类型 |
| --- | --- | --- | --- |
| 设置 → 环境变量 | `admin_password` | 你的密码 | Secret（加密） |
| 设置 → 环境变量 | `url` | `www.bing.com` / `off` | 文本 |
| 设置 → 函数 → KV 命名空间绑定 | `KV` | 选你的命名空间 | 绑定 |

> Agent 的搜索端点/Key（`webSearchUrl` / `webSearchKey`）不是部署变量——部署后在 `/agent` 的「设置」页里运行时配置，存 D1，改完即生效。

### Cloudflare Pages：本地构建并上传

> 这是**纯网关**轨道：`node build.mjs` 产出的 `dist/_worker.js` 只含网关文件，
> 不包含内嵌 Agent（Pages 平台不支持 Durable Objects，agent 用起来会有点难以言说的难用）
> 想要带 Agent 的全功能版，用下面的 Workers 轨道；两条轨道可以同时存在。

1. 本地运行 `npm run build`，使用本次生成的 `dist/_worker.js`（文件名必须为 `_worker.js`），或从 [Releases](https://github.com/diyu3413/cf-llm-gateway/releases) 选择匹配源码版本的产物，在 Cloudflare Dashboard → Workers & Pages → Create → Pages 上传。旧 `v0.5` 压缩包不包含本次改进，不应与当前源码混用。
2. Pages 项目 → Settings → Functions → **KV 命名空间**：
   - 变量名称: `KV`，选择你创建的 KV 命名空间
3. Pages 项目 → Settings → Environment variables：
   - 添加 `admin_password`（Production 和 Preview 都建议设置）
   - 可选添加 `url`
4. 回到 Deployments 点一次 **Retry deployment**，让新变量生效。
5. 部署完成后地址形如 `https://你的项目.pages.dev`，同样支持绑定自定义域名。

### Cloudflare Workers（合并版：网关 + 内嵌 Agent，支持 GitHub 连接部署）

> 这是**全功能**轨道：一个 Worker 同时提供网关和 `/agent` 的文件工作区 Agent
> （会话历史、WebSocket 流式、定时任务全都有）。Agent 的模型调用直连网关调用链，
> 「模型链」页配了什么 Agent 就能用什么，无需再配地址和密钥；
> 用量以「内置 Agent」的虚拟密钥记在「用量」页。
> 管理台左侧 rail 会出现「Agent」入口（只有这个轨道有）。

1. **Fork 仓库**：本仓库右上角 **Fork → Create fork**，把代码复制到你的账号下
2. **创建三个资源**（Cloudflare dashboard 网页上点出来，名字随意但建议照抄）：
   - KV：**存储和数据库 → KV → 创建命名空间**（如 `agent-kv`），创建完点进详情页**复制命名空间 ID**
   - D1：**存储和数据库 → D1 → 创建数据库**（名 `agent-web`），详情页**复制数据库 ID**（一串 UUID）
   - R2：**对象存储 R2 → 创建存储桶**（名 `agent-workspace`；首次使用会提示激活，按提示开通即可，免费额度内不扣费）
3. **改你 fork 里的 `wrangler.toml`**（直接在 GitHub 网页上改，不用 clone）：打开你 fork 的仓库 → 点开 `wrangler.toml` → 右上角铅笔图标编辑 → 替换三处：
   - `id = "..."`（KV）→ 你的命名空间 ID
   - `database_id = "..."` → 你的 D1 UUID（`database_name` 与你起的名字保持一致）
   - `bucket_name = "..."` → 你的桶名
   - 拉到底部 **Commit changes** 提交
4. **建 agent 的表**（不做这步 agent 会话不可用，网关本身不受影响）：
   - 有本地 Node：`git clone` 你的 fork 后执行 `npx wrangler d1 migrations apply DB --remote`（会要求 `wrangler login` 授权）
   - 纯网页替代方案：dashboard → 存储和数据库 → D1 → 点你的数据库 → **控制台**，把仓库里 `migrations/0001_init.sql` 和 `0002_settings.sql` 的内容先后粘贴进去执行
5. **连接部署**：Workers 和 Pages → **创建 → 选择 Git 存储库**（没有就先授权绑定 GitHub）→ 选中你 fork 的仓库 → 构建配置保持默认（用仓库自带的 `wrangler.toml`）→ 部署。Worker 名会取自配置里的 `cf-llm-gateway`
6. **设密码**：部署完成的 Worker → 设置 → 变量和机密 → 添加 `admin_password`（打开右侧**密钥开关**）
7. **核对绑定**：设置 → 绑定 页应能看到 `KV` / `DB` / `WORKSPACE` / `SESSIONS` 四个绑定——它们由 wrangler.toml 自动应用，**这个页面只用来核对，不要手动增删**（下次部署会以配置文件为准）
8. **后续更新**：你的 fork 页面有 **Sync fork** 按钮，点它拉取我的更新；若 `wrangler.toml` 有变动会提示冲突，保留你填的那三处 ID 即可

## 内嵌 Agent

> 单管理员设计、无多租户、不做配额计费，功能以"够自己用"为标准，随时可能调整。只要觉得有用就拿去玩，但别按生产级服务的预期来要求它。

仅 **Workers 合并版**可用（Pages 因无法使用DO所以暂不提供）。部署后在管理台左侧 rail 最底部会出现「Agent」入口，或直接访问 `/agent`（首次进入用同一个 `admin_password` 再登一次，两边会话 Cookie 各自独立）。

**它是什么**：一个跑在网页里的文件工作区 agent——R2 是它的文件系统，D1 只存索引，每个会话一个 Durable Object（消息历史、WebSocket 流式、定时任务都在里面），模型调用**直连网关调用链**：「模型链」页配了什么它就能用什么，无需再配地址和密钥，故障转移照常生效；用量以「内置 Agent」的虚拟密钥记在「用量」页。

| 能力 | 说明 |
| --- | --- |
| 工作区文件 | `workspace_list / read / write / edit / delete`：读写 R2 里的文本文件，edit 为精确替换（要求唯一命中），用 R2 `onlyIf` 条件写防并发覆盖 |
| 全文检索 | `workspace_search`：D1 FTS5，中文按单字 + 二字组索引，2 字以上中文词可搜 |
| 会话模型 | 在输入框下方选择，自动保存到当前会话；首次读取或运行时沿用 Agent 原默认值。`auto` 跟随网关默认链，定时任务使用所属会话的模型。选择不会改变网关的故障转移策略。 |
| 会话生图与修图 | 点「生图」写提示词，或拖入原图后点「修改图片」。默认跟随网关，可临时换模型；只有结果 PNG 存入会话的私有 R2，可预览和下载。 |
| 定时任务 | `schedule_task`：DO alarm 到点把 agent 唤醒继续干活（"一小时后提醒我检查 xx"） |
| 联网（可选） | 设置页配 Tavily 等兼容搜索端点后获得 `web_search`；`web_fetch` 由 Worker 原生抓网页转纯文本，独立于搜索开关；这两个工具启用后自动执行，无需逐次确认，文件删除仍需确认 |
| 界面 | WebSocket 流式输出 + 打字机；推理模型的**思考过程**可折叠回看（随会话持久化）；工具卡片带耗时；会话累计 token / 缓存命中；assistant 回复按 **markdown** 渲染（先转义再渲染，防注入）；移动端会话抽屉；文件可下载回本地 |

**省免费额度的设计**：文件正文只在 R2；聊天记录存 DO 自带 SQLite（不占 D1 行数）；D1 存设置/会话列表/索引，也可承载可选用量统计。内嵌调用省掉访问网关 HTTP 的一跳，但 `runChain` 发给各提供商的请求、故障转移和联网工具**仍消耗外部子请求**；共享预算按实际调用计数。

**边界**：不执行代码/命令（没有沙箱）；二进制文件不入索引不可编辑（只能删）；JS 渲染的 SPA 页面 `web_fetch` 抓不到正文；表格 markdown 暂不渲染；上下文超预算丢最旧对话段；聊天记录随 DO 存储有免费容量上限（5GB 级，个人用不完）。独立版 agent 见 [cf-agent-web](https://github.com/diyu3413/cf-agent-web)，本仓库 `src/agent/` 是它的内嵌拷贝（`npm run sync-agent` 同步）。

## Workers AI 原生绑定

Workers 合并版可将部署账号的 Workers AI 作为模型链上游，与 HTTP 提供商复用故障转移、对外 OpenAI / Anthropic 接口和内嵌 Agent。绑定已经在 `wrangler.toml` 声明，无需为原生提供商填写 API Token：

```toml
[ai]
binding = "AI"
```

在管理台添加「Workers AI」提供商，搜索目录或手工填写模型的 **name**（例如 `@cf/google/gemma-4-26b-a4b-it`，不是目录 UUID），再加入调用链。目录展示不证明账号授权、计费方式或模型当前可用；不会自动调用推理检查。缺少 AI 绑定仍可保存和导入配置，原生调用会报告不可用并按原路由设置尝试其他候选。

首版支持纯文本聊天、普通文本流式、已确认工具能力的传统 function calling，以及同步 dense 文本 embeddings。图片/音频/视频、原生 Responses 上游 transport、旧式 Completions 不在这次适配范围。客户端可使用网关 `/v1/responses`，由网关适配为 Workers AI 文本/工具请求。这是本项目的范围选择，不代表 Cloudflare 所有模型或端点都没有这些能力。Pages 产物可以正常构建并继续使用 HTTP 提供商；本次原生接入以 Wrangler Workers 部署为目标，未对 Pages 的手工 AI 绑定做真实验收。

**工具能力必须按具体模型确认**：目录没有明确元数据时默认关闭，不按名字中的 instruct 猜测。模型编辑页可选择 OpenAI function 或 Legacy name/parameters 工具 schema，不会自动重试猜格式。工具轮先以非流式取得完整参数，再封装为兼容 SSE；普通聊天保留真正的文本增量。截断、非对象参数和未配对的工具历史会被拒绝。工具执行仍由现有 Agent 负责。

**费用和开发边界**：

- Workers AI 每天有 10,000 Neurons 免费分配量，每天 UTC 00:00（北京时间 08:00）重置；Workers Paid 超出后按 $0.011 / 1,000 Neurons 计费，部分模型需要特定付费计费方式。以官方账号计费和模型页面为准。
- 本地 `wrangler dev` 的真实 AI 推理也会访问账号、消耗用量。保存配置、刷新状态和模型目录不会执行推理；主动推理测试需要明确确认。
- 网关的 token 统计不等于 Neurons 余额或美元账单。原生聊天有合法 usage 时使用真值，embeddings 缺 usage 时按输入估算并标明来源；KV / D1 沿用现有统计后端。
- Workers spending limit 主要针对请求和 CPU 费用，不能当作 Workers AI 推理费用硬上限。网关的每轮预算、限速和冷却也不是全账号强一致的配额系统。
- 免费 Worker CPU 和存储配额仍需线上 Metrics 验证；本地正常运行不能证明线上免费额度足够。

错误按原因分类：3036 额度耗尽时，本次调用链跳过同一 AI 绑定的其他原生候选；3040 容量不足短期冷却；5035 提示模型需要付费；5028 / HTTP 410 提示模型退役；授权或条款错误单独提示。只尝试管理员显式启用的兼容候选，严格路由设置继续生效。响应已输出后出错不会另起模型拼接第二份答案。

「设置」新增原生完整推理超时（默认 60 秒）、流读取空闲超时（默认 60 秒）和容量不足立即返回选项。普通流式首段仍使用现有响应头超时；非流式/完整工具轮的等待覆盖整个 AI.run。停止和断流会传递取消信号并取消原始流，但不承诺返还已产生的推理费用。

模型会退役，不能把示例 ID 视为永久可用。Cloudflare 于 2026-11-05 公告部分模型将在 **2026-11-20** 停用；遇到退役提示后请核对目录与模型公告，手工替换，而非持续重试或自动换成收费不同的模型。

测试全部使用模拟 AI 绑定，覆盖真实网关/Admin 路由、OpenAI/Anthropic、Agent 工具多轮、取消/超时/流错误、故障转移，以及真实 SQLite 模拟 D1 的用量落盘。离线契约测试不代表真实账号权限或真实模型 schema 已通过验收；本次未远程部署、未调用真实推理。

官方依据（2026-11-15 核对）：[绑定](https://developers.cloudflare.com/workers-ai/configuration/bindings/) · [定价](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [限速](https://developers.cloudflare.com/workers-ai/platform/limits/) · [错误码](https://developers.cloudflare.com/workers-ai/platform/errors/) · [传统工具调用](https://developers.cloudflare.com/workers-ai/features/function-calling/traditional/) · [模型退役公告](https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/) · [Workers spending limit](https://developers.cloudflare.com/workers/platform/spend-management/)

## 使用步骤

1. 打开 `https://你的域名/admin`，用 `admin_password` 登录。
2. 进「提供商」页点击"添加提供商"，选择预设模板（DeepSeek / NVIDIA / Gemini / 通义千问 / MiMo 等，切换模板时显示名称和 Base URL 会自动跟随）或选"自定义"，填入 Base URL 和该服务商的 API Key，保存。
   - 保存后可以点"测试"确认这把 key 通不通，再往下走。
3. 点击该服务商卡片上的"搜索模型"，会调用其 `GET /models` 接口拉取真实可用模型列表并导入（比如同时出现 `deepseek-chat`、`deepseek-reasoner` 等），支持关键字筛选和全选，勾选后加入调用链。
4. 进「模型链」页：
   - 用上下箭头调整调用优先级，序号 1 最优先；
   - 点"设为默认"指定默认调用模型；
   - 点"编辑"可以改对外别名、手动打开/关闭 视觉 / 音频 / 视频 / 工具调用 / 推理 标签，以及填写"转发时删掉的参数"（某些上游会因为不认识的参数直接 400）。
5. 进「密钥」页点击"创建密钥"：
   - 弹窗里**必须填写备注**才能继续（留空点"下一步"会提示"请输入密钥备注"）
   - 创建后完整显示生成的密钥（仅这一次），点"复制密钥"按钮即可复制到剪贴板
   - 备注会显示在密钥列表和用量页里，用来区分是哪个客户端在调
6. 把下面两组信息填到 Claude Code / AstrBot 等项目的"自定义 OpenAI / Anthropic 服务"配置里（两种格式的具体 Base URL 也能在「概览」页直接复制）：
   - OpenAI 兼容：Base URL `https://你的域名/v1`，`Authorization: Bearer <key>`
   - Anthropic 兼容（Claude Code 等）：`ANTHROPIC_BASE_URL=https://你的域名`，`ANTHROPIC_AUTH_TOKEN=<key>`
   - 模型：聊天可以留空/填 `auto`（按顺序故障转移），也可以先请求 `GET /v1/models` 拿到具体模型 id。Embeddings 用于长期索引时请固定模型别名。

## 上游客户端指纹档案

在 `/admin` →「设置」→「上游线路指纹鉴权」选择档案后保存。客户端版本核对于 2026-11-28：

| 档案 | 网关发送的版本 / User-Agent |
| --- | --- |
| Claude Code | `claude-cli/2.1.332 (external, cli)` |
| Codex CLI | `codex_cli_rs/0.172.0 (Linux; x64)`，同时发送 `originator: codex_cli_rs` 和 `version: 0.172.0` |
| OpenCode | `opencode/1.0`（既有桥接兼容格式，独立于软件发布版本） |
| Gemini CLI | `GeminiCLI/0.71.1/<上游模型名> (linux; x64; terminal)`；拉模型或缺少模型名时用 `default` |

Codex 档案同步更新 `User-Agent` 和 `version`，用于兼容要求新版客户端标识的中转线路。已经选用 Codex 的部署，更新网关后会自动使用新档案，无需迁移 KV；此前关闭或选用其他档案的部署，需要选择「Codex CLI」并保存。提供商 `extraHeaders` 始终最后覆盖；若手填过旧的 `User-Agent`、`version` 或 `originator`，请删除或同步更新，否则仍会发送旧值。模型发现、提供商/模型测试、对话、Responses 桥接和内嵌 Agent 共用该档案。

这些是 HTTP 头层兼容档案，不改变 TLS / JA3。默认仍为关闭；选用档案不会授予账号额外模型权限，模型 ID 和上游协议仍按该站提供的配置使用。Claude Code 的 Stainless / Node 辅助头保留既有兼容值，未声称与新版客户端的内置 SDK 完全一致。

版本依据：[Codex 0.172.0](https://github.com/openai/codex/releases/tag/rust-v0.172.0)、[Claude Code 2.1.332](https://github.com/anthropics/claude-code/releases/tag/v2.1.332)、[Gemini CLI 0.71.1](https://github.com/google-gemini/gemini-cli/releases/tag/v0.71.1)。Gemini UA 结构依据该标签的 `packages/core/src/core/contentGenerator.ts` 和 `packages/core/src/utils/surface.ts`。

## 对外协议格式

| 协议           | 接口路径                                                     | Base URL 填法                                                | 鉴权方式                      | 典型客户端                              |
| -------------- | ------------------------------------------------------------ | ------------------------------------------------------------ | ----------------------------- | --------------------------------------- |
| OpenAI 兼容    | `POST /v1/chat/completions`、`GET /v1/models`、`POST /v1/embeddings`、`POST /v1/completions` | `https://你的域名/v1`                                        | `Authorization: Bearer <key>` | AstrBot、大多数第三方 OpenAI 客户端     |
| Responses 兼容 | `POST /v1/responses`（也支持 `/responses`） | `https://你的域名/v1` | `Authorization: Bearer <key>` | Codex（`wire_api = "responses"`） |
| Anthropic 兼容 | `POST /v1/messages`、`POST /v1/messages/count_tokens`        | `https://你的域名`（不带 `/v1`，客户端会自动拼 `/v1/messages`） | `x-api-key: <key>`            | Claude Code 等原生 Anthropic 协议客户端 |

网关本身对这两种鉴权头都兼容，用哪个都能通过。`/v1/messages` 内部会把 Anthropic 请求体（含 `system`、多模态 `content` 数组、`tools`/`tool_choice`、流式 `stream: true`）转换为 OpenAI chat-completions 格式，调用同一条按顺序故障转移的模型链路，再把响应（含 SSE 流式事件）转换回 Anthropic 的 `message_start` / `content_block_delta` / `message_stop` 等事件格式返回。

### 现有端点与路由

| 方法与路径 | 请求 → 响应 | 任务与当前候选规则 |
| --- | --- | --- |
| `GET /v1/models`、`GET /models`、`GET /v1/models/{id}` | 无请求体 → JSON | 读取网关模型配置，不调用上游。 |
| `POST /v1/chat/completions`、`POST /chat/completions` | Chat JSON → JSON 或 SSE | 聊天候选，可配置视觉预处理；按现有模型链回退。 |
| `POST /v1/responses`、`POST /responses` | Responses JSON → JSON 或 SSE | 聊天候选；原生 Responses 透传，或经 Chat / Workers AI 适配。需要原生能力的请求不发给不兼容的适配候选。 |
| `POST /v1/completions`、`POST /completions` | 旧式 Completions JSON → JSON 或 SSE | 从聊天候选向 HTTP 上游的 `completions` 路径转发，不调用原生 Workers AI。 |
| `POST /v1/embeddings`、`POST /embeddings` | Embeddings JSON → JSON | 只使用一个选定的 embedding 模型；无论是否启用全局严格路由，都不跨模型回退。 |
| `POST /v1/images/generations`、`POST /images/generations` | Images JSON → 单张 PNG Base64 | 可指定 `image` 模型或使用全局生图选择；只提交一次。 |
| `POST /v1/images/edits`、`POST /images/edits` | multipart 文件上传 → 单张 PNG Base64 | 指定支持编辑的 `image` 模型，或显式传 `model=auto` 使用已配置的全局生图模型。原图一张，蒙版可选。 |
| `POST /v1/audio/transcriptions`、`POST /audio/transcriptions` | multipart 音频上传 → JSON 文本 | 开启全局 STT 后可沿用聊天模型名或省略 `model`；未开启时须点名转写模型。只提交一次。 |
| `POST /v1/messages` | Anthropic Messages JSON → JSON 或 SSE | 经 Chat 桥接后按现有聊天链回退，可配置视觉预处理。 |
| `POST /v1/messages/count_tokens` | Anthropic Messages JSON → JSON | 网关本地估算，不调用上游。 |

图片编辑和音频转写只接收 `multipart/form-data`，其他已登记的 POST 端点要求 JSON 对象。图片生成请求体上限 **64 KiB（65,536 字节）**，其他端点上限 **8 MiB（8,388,608 字节）**（multipart 包含文件、表单字段和封装开销）。先检查声明长度，读取时仍按实际字节数限制。OpenAI 和 Anthropic 各自使用对应的错误外壳，网关本地错误以 `error.code` 区分：

| 情况 | HTTP 状态与 `error.code` |
| --- | --- |
| 方法不匹配 | `405 method_not_allowed`，`Allow` 列出允许的方法及 `OPTIONS`。浏览器预检仍返回 `204`，不进入模型链。 |
| 请求体超限 | `413 body_too_large`（Anthropic 的 `error.type` 为 `request_too_large`）。 |
| JSON 无法解析 / 顶层不是对象 | `400 invalid_json` / `400 invalid_request_body`。 |
| 部分已验证字段不合法 / 显式选择的模型任务不匹配 | `400 invalid_request_parameter` / `400 incompatible_model`。 |
| 候选均明确不支持所需能力 / Responses 请求需要原生支持或使用未开放的后台功能 | `400 capability_unsupported` / `400 unsupported_responses_request`。 |

HTTP 推理默认等待响应头 25 秒；Responses 实时流与 Workers AI 原生调用另有各自的超时设置。已创建资源的查改暂未开放，见[有状态资源回源设计（未实现）](docs/stateful-resource-routing.md)。Gemini 原生仅作为上游，详见下文；尚无对外 Gemini 客户端入口、语音合成、音频翻译或 rerank。

Claude Code 接入示例：

```bash
export ANTHROPIC_BASE_URL="https://你的域名"
export ANTHROPIC_AUTH_TOKEN="sk-gw-…（在 /admin 生成的密钥）"
claude
```

> `ANTHROPIC_BASE_URL` 只填到域名，后面的 `/v1/messages` 是 SDK 自己拼的，写上去会变成 `/v1/messages/v1/messages`。

AstrBot 接入时如果下拉框里选不到模型，九成是 Base URL 少写了 `/v1` —— 它是拿 `{base_url}/models` 去拉列表的，少一截就 404，界面上只会显示空列表，不会告诉你为什么。

其余客户端（Cherry Studio、NextChat、LobeChat、OneAPI 等）凡是能填"OpenAI 兼容接口"的，Base URL 填 `https://你的域名/v1`、API Key 填网关密钥即可。

## Codex 直接接入 Responses

网关直接接收客户端 `POST /v1/responses`，不需要外置协议转换服务。管理台「提供商」的协议选项仍然描述**上游**：Responses 提供商走原生透传；Chat Completions 提供商及 Workers AI 由网关内部转换。

将以下内容合并到 Codex 的 `~/.codex/config.toml`，把域名与模型别名替换为网关的实际配置。Base URL 只写到 `/v1`，不要再拼 `/responses`：

```toml
model_provider = "cf_gateway"
model = "你的网关模型别名"
model_context_window = 128000
# Chat / Workers AI 上游无法执行服务端托管搜索，须关闭；原生 Responses 上游按需配置。
web_search = "disabled"

[model_providers.cf_gateway]
name = "Cloudflare LLM Gateway"
base_url = "https://你的网关域名/v1"
env_key = "CF_GATEWAY_API_KEY"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
```

```bash
export CF_GATEWAY_API_KEY="sk-gw-在管理台创建的网关密钥"
codex
```

`model_context_window` 应与所选模型在网关保存的窗口一致，上例使用默认值 128000。鉴权使用网关密钥；不填写上游 API Key 或 Cloudflare API Token。本机 `codex-cli 0.169.0-alpha.11.1` 已通过隔离本地服务完成 Responses → Chat 的流式回合验证，未调用真实上游模型。

支持同步 JSON 与命名 SSE 生命周期事件、正文/推理摘要、函数工具、`namespace` 工具、工具历史回传、图片输入转换、用量和既有模型链故障转移。`apply_patch` 等 custom 工具在 Chat 侧包装为接收 `input` 字符串的 function，在客户端侧恢复为 `custom_tool_call`；该适配不提供原生 grammar 约束执行。工具由客户端执行，网关不执行客户端的 shell 或补丁。

边界：

- Responses 上游保留 `input`、`instructions`、加密推理、custom 工具定义、`include`、`previous_response_id` 等原始字段，仅按模型链配置应用模型映射和参数覆盖。使用有状态历史时应固定模型/提供商，避免响应 ID 跨提供商故障转移。
- Chat / Workers AI 侧是无状态适配，使用 `store:false` 和完整 `input` 历史；不能恢复 `previous_response_id`、conversation、文件 ID 或执行 `web_search` 等服务端托管工具。此类请求会返回明确错误，或按既有模型链规则尝试可承载的原生 Responses 候选；不默默丢弃工具。
- 原生 Responses 以外的上游不能生成/恢复加密 reasoning 项；普通正文、推理摘要和工具历史仍可继续传递。Workers AI 的模型工具能力标注及文本输入限制继续生效。
- 当前提供 HTTP 同步/流式创建入口；不提供 Responses WebSocket、后台任务轮询、资源查询/删除和 `/responses/compact` 端点。上例显式使用 HTTP SSE。流中断会标记失败，不伪造 `response.completed`。

**流式结束与工具调用**：适配 Chat 时，正常 `stop` 可以返回空 `output`；没有工具调用的 `length` 或 `content_filter` 返回 `incomplete`。若上游在工具轮被截断或过滤，网关不把参数片段当作完整调用交给客户端。遇到名称分片、有歧义的前缀或迟到的 `call_id`，工具开始事件可能延后，避免开始和结束事件指向不同工具。

原生 SSE 仅转发有空行分隔的完整事件（单事件上限 8 MiB）；已开始输出后遇到残缺事件或读取异常，不换模型重放，连接仍可写时以失败事件结束。客户端主动取消读取会传递给上游。

**怎样判断请求实际走了哪条路径？** 成功的 Responses 请求在响应头 `X-Gateway-Responses-Mode` 标明 `native`、`chat`、`workers-ai` 或 `gemini`（Gemini 原生上游的无状态文本、函数工具和图片理解适配）。若发生下表中的近似转换，`X-Gateway-Responses-Warnings` 返回以逗号分隔的固定标记；这两个头也对浏览器跨域客户端可读。没有警告并不表示模型一定支持每项已转发参数。

| 无状态适配遇到的参数 | 网关行为 |
| --- | --- |
| `max_output_tokens`、`reasoning.effort`、`text.format` 为 `json_object` 或 `json_schema` | 分别转换为 `max_tokens`、`reasoning_effort`、`response_format`。能否执行仍取决于所选模型。 |
| `reasoning.summary`、`include: ["reasoning.encrypted_content"]`、历史 `reasoning` 项、custom 工具 grammar | 保留文本/工具主流程，分别标记 `reasoning-summary-best-effort`、`encrypted-reasoning-unavailable`、`reasoning-history-omitted`、`custom-grammar-not-enforced`。Gemini 原生不转换推理摘要，返回 `gemini-reasoning-summary-unavailable` 而非尽力转换标记。若这些语义是必需的，请指定原生 Responses 提供商并启用严格模型路由。 |
| `truncation` 非 `disabled`、`text.verbosity`、未知的 `text.format`、其他 `include` 项或未适配的顶层字段 | 不调用该 Chat / Workers AI 候选，也不使模型进入冷却；按路由尝试其他兼容候选。所有候选均因能力不符被跳过时返回 `400 unsupported_responses_request`。原生上游是否支持由其决定。 |
| Workers AI 的 `metadata`；`parallel_tool_calls`、`user`、`service_tier`、`prompt_cache_key` | `metadata` 仅作为本地响应元数据，标记 `metadata-local-only`；其余所列参数不由此原生绑定适配，跳过该候选。 |

**流超时和取消**：管理台「设置 → Responses 上游流空闲超时」默认 60 秒，可设 3–180 秒。仅在等待上游 SSE 的下一段非空数据时计时，并非整轮生成时限；不会替代响应头超时、Workers AI 或 Gemini 原生自身的读超时，也不会替代非流式 JSON 限额。已经输出后若该空闲计时器触发，返回 `response.failed`，错误码 `responses_stream_idle_timeout`，不会再换模型。上游已经发出终态事件时无需等连接关闭。取消读取会释放上游流，不保证返还已产生的推理费用。

分批实施进度见[多协议与多任务网关更新记录](多协议与多任务网关更新记录.md)。

### Gemini 原生上游：文本、普通函数工具与图片理解

1. 在「提供商」新建 **Google Gemini（原生 API · 文本、工具与识图）**，填写 Google 的 Gemini API Key。网关固定使用 Gemini Developer API 官方 `v1beta` 地址，通过 `x-goog-api-key` 鉴权，不附加旧的上游客户端指纹或自定义头。原有 **Google Gemini（OpenAI 兼容层）** 配置不用迁移，可以同时保留。若编辑已有提供商并在这两种协议之间切换，需要重新填写对应密钥。
2. 「搜索模型」会读取原生目录并列出声明支持 `generateContent` 的条目；目录不代表账号可用，也不保证条目支持纯文本。请选择确认支持文本的模型。手填支持模型短名或 `models/短名`，客户端使用网关模型别名。提供商页的连通性测试只读目录；模型页的「测试」需要确认才调用推理。
3. 客户端继续使用 `POST /v1/chat/completions`、`POST /v1/responses` 或 `POST /v1/messages`，可同步或 SSE。支持文本历史、开头的系统/开发者指令、输出 token 上限、温度、top-p 和停止序列。Responses 仍需传完整历史，不创建可续接的 Responses 资源。内嵌 Agent 的直连通道可使用支持函数调用的 Gemini 模型。

**工具续接。** 支持普通 JSON 对象参数的函数，以及 `auto`、`none`、`required` 或指定函数。Chat 需传回原助手消息及每个 `tool` 结果；Responses 把原来的 `function_call` 项连同对应的 `function_call_output` 项放进完整 `input`（使用 `store:false`）；Anthropic Messages 则回传 `tool_use` 和对应的 `tool_result`。多次并行调用的结果可乱序提交，网关按原调用顺序一次性回给 Gemini。流式工具调用须等上游正常完成后才输出；响应截断、被拦截或只有不完整的参数时不发布可执行调用。

请原样保留 `tool_calls[].id`／`call_id`／`tool_use.id`，不要截断或自行生成。首个 ID 可能很长：无额外 KV/D1 读写，原生 Parts（含不透明思考签名）装在加密且经过认证的 ID 中；一组最多 32 次调用，携带的原始上下文上限为 48 KiB。签名不会以明文暴露，已有工具历史只续接签发时的 Gemini 提供商和模型配置，不会降级到别的模型；也不会走外部视觉预处理。ID 被改动、结果遗漏、换了网关密钥或上游凭证轮换后，可收到 `400 gemini_tool_history_invalid`，需恢复原历史或新开对话。客户端若限制 ID 长度，建议使用其他兼容上游。不带工具调用的纯文本回复不回存隐藏思考或签名。

**图片理解（输入图片、输出文本）。** 选择实际具备图片理解能力的 Gemini 模型，直接在普通用户消息中夹带文本和图片，无需配置「视觉模型选择」。网关保留图片和文字的位置顺序，转成原生 `inlineData`；Chat、无状态 Responses 和 Anthropic Messages 均支持同步和 SSE。各客户端输入方式如下：

| 客户端 | 普通用户消息中的图片格式 |
| --- | --- |
| Chat Completions | `content[]` 的 `type: "image_url"`，在 `image_url.url` 传 `data:image/png;base64,...` |
| Responses | `input[]` 的用户消息 `content[]` 中使用 `type: "input_image"`，在同级 `image_url` 传 data URI |
| Anthropic Messages | `content[]` 的 `type: "image"`，使用 `source.type: "base64"`，提供 `source.media_type` 和不带 data URI 前缀的 `source.data` |

接受 PNG/JPEG/WebP，最多 8 张、单张解码后最多 4 MiB、合计最多 12 MiB；公开请求仍受 **整个 JSON 8 MiB** 限制（含 base64 和历史）。网关预检编码和文件头，不替代 Google 的完整图片解码。OpenAI `detail` 请省略或使用 `auto`；不把 `high`/`low` 等要求悄悄改成默认值。Gemini 直连不下载远程 HTTP(S) URL、不转交 URL、不接收文件 ID，也不接收工具结果或非用户角色中的图片。有明确「不支持视觉」标注的 Gemini 候选会跳过；未确认标注不等于已确认支持，实际由所选模型决定。只希望把图片发给 Google 时，请点名 Gemini 并启用严格模型路由；未绑定 Gemini 工具续接的非严格请求仍可按原模型链尝试其他提供商。Gemini 直连本身不触发 OCR，正常一次识图推理计一次上游 HTTP 调用；没有上游用量时，网关只估算文字，不按 base64 长度估算图片 token。

尚不支持托管或自定义工具、`strict:true`、`parallel_tool_calls:false`、流式原生参数分片、音频/视频输入、图片生成或编辑、结构化输出及推理强度，也未接入原生 embeddings、Vertex AI 或 Gemini 原生客户端入口。对于尚未开始 Gemini 工具续接的请求，不兼容时严格路由返回 `400 gemini_request_unsupported`（Responses 状态检查可返回 `unsupported_responses_request`），非严格路由仍可寻找兼容候选。本地拒绝不调用 Google、不触发冷却。若已开始流式输出，后续错误不会换模型重放。

上游普通返回使用 `generateContent`，流式返回使用 `streamGenerateContent?alt=sse`；一条正常推理记一次上游 HTTP 调用，不是 Workers AI 调用。最大上游响应 8 MiB（单 SSE 事件最多 1 MiB），Gemini JSON 读取和 SSE 等待下一段数据各自默认 60 秒；流结束时最多短等 1.5 秒补收用量。若上游提供 `usageMetadata`，回写输入、输出、缓存和推理 token 明细（其中推理 token 计入输出）；没有上游数据时不伪造协议用量，网关现有用量估算规则不变。

实现核对依据：Google 官方 [v1beta GenerateContent 定义](https://github.com/googleapis/googleapis/blob/master/google/ai/generativelanguage/v1beta/generative_service.proto)、[ListModels 定义](https://github.com/googleapis/googleapis/blob/master/google/ai/generativelanguage/v1beta/model_service.proto)、[JS SDK 流式请求](https://github.com/googleapis/js-genai/blob/main/src/models.ts)、[原生 Parts / 函数调用定义](https://github.com/googleapis/googleapis/blob/master/google/ai/generativelanguage/v1beta/content.proto)与 [Python SDK API Key 请求头](https://github.com/googleapis/python-genai/blob/main/google/genai/_api_client.py)。

## 调用行为说明

以下顺序与回退规则适用于聊天模型链（包括 Responses、Anthropic Messages 和旧式 Completions）；Embeddings 规则见下方。

- 请求 `model` 字段为空、`auto`，或者不匹配任何已导入模型时：从默认模型开始，按「模型链」页设定的顺序依次尝试；第一个成功（HTTP 2xx 且流内无错误）的立即返回结果并**停止后续尝试**；调用链无可用上游时仍返回 `403`；`error.details` 保留模型、提供商、状态码与耗时，但错误摘要经过脱敏，不再返回任意上游原始错误体。
- 请求 `model` 字段是一个已知的具体模型别名（可从 `GET /v1/models` 获取）：该模型排到队首优先调用，失败后**默认仍会继续沿链路往下降级**。想要"点名了就只调这一个、失败直接报错"，在「设置」页打开**严格模型路由**。
- 触发冷却的模型通常排在未冷却候选之后；请求到达它时仍可能调用。冷却默认 180 秒，填 0 关闭，只存在内存里，可在「概览」手动解除。
- 响应头里会带上本次实际用了哪个模型，排查时看这个最快：

```
X-Gateway-Model: deepseek-chat
X-Gateway-Upstream-Model: deepseek-chat
X-Gateway-Provider: DeepSeek
X-Gateway-Attempts: 2
```

`X-Gateway-Attempts: 2` 表示主模型链报告了两个候选条目。诊断响应头中的非 ASCII 模型名和提供商名用百分号编码，响应 JSON 的模型名保持原样。它既可能包含还未发请求就被拒绝的候选，也不会单独计算同一候选的兼容重试，因此不等同于出站调用次数。

- 这里没有做**"先探活再调用"**：那样每个模型要花两个子请求，还不准（探活通了不代表这次请求能通）。直接发真实请求本身就是最准确的连通性判定。
- 有些上游会返回 HTTP 200、但把错误塞在 SSE 的第一个事件里。流式请求会先读一块看一眼，是错误就转到下一个模型，不是就原样接回流里继续，不丢数据也不加延迟。首块迟迟不来（推理模型首 token 慢是常事）就直接放行，不瞎判（该行为可在「设置」页关闭）
- 还有一种更阴的：**流到一半**才吐 `{"error":...}` 然后断流。首块探查管不到它，网关会在流尾补发一个合成错误事件（`type: "gateway_mid_stream_error"`），内容原样透传不改——标准 OpenAI SDK 会忽略它，而 agent 这类自动重试方能据此判定这轮作废、整轮重试。Anthropic 桥接流同理，中途出错会用协议规定的 `event: error` 终止，而不是装作正常收尾。

### Embeddings 模型选择与故障处理

- **显式指定模型**：优先按网关别名匹配；也支持唯一匹配的上游名和内部 ID。找不到返回 `404 embedding_model_not_found`；重名无法唯一定位时返回 `400 ambiguous_embedding_model`，请改用网关别名。已停用的别名不会解析到另一个同名上游。
- **省略 `model`、留空或填 `auto`**：如果全局默认模型是 embedding，就固定用它；否则选模型链里第一个已启用的 embedding。已有 embedding 默认项即使被停用，也会报错而不是换到另一项。配置不变时，暂时失败或进入冷却都不会改变选中的模型。
- **选定后不换模型**：模型、提供商或绑定不可用时返回 `503 embedding_model_unavailable`；已发出的推理失败返回 `502 embedding_upstream_failed`。本地发现请求不兼容时返回 `400`，不发上游、不使模型冷却。这些规则不受「严格模型路由」开关影响，也不改变聊天链。
- **固定已有索引**：用同一个明确的网关别名生成入库和查询向量，同时保持该别名绑定的提供商、模型版本和维度等参数一致。同维度不代表同一向量空间；重排模型链、修改默认项可能改变 `auto`，换模型时不要和旧向量混用。响应头 `X-Gateway-Model` 返回实际网关别名；开启「回写模型名」时，响应 JSON 的 `model` 也返回该别名，不再把 `auto` 原样回写。

### 模型能力确认与请求前筛选

- 「模型链 → 上游与能力」把模型任务（如 `chat`、`embedding`）、提供商接入格式（如 OpenAI Chat、OpenAI Responses 或 Workers AI 绑定）和能力状态分开显示。客户端仍按它自己的 API 格式请求，不需要改成上游使用的协议。
- 编辑模型可以为每项能力选「待确认」「确认支持」「确认不支持」。Workers AI 目录明确提供的正向信息显示为「目录标注支持」，不等于实测；HTTP 模型名推断和旧配置标注继续作为兼容提示，**不把旧 `false` 或缺省视为拒绝**。换上游模型 ID 会清除对应确认；确认支持也不能解除协议适配器自己的限制。
- 对 Chat、Responses 和 Anthropic 桥接请求，目前筛选**图片输入、工具声明或历史、JSON 输出格式**。明确不支持所需能力的候选在出站前跳过，不触发冷却，也不占主模型尝试上限；其余候选按原顺序。所有已遍历候选都因明确能力不符被跳过时，返回 `400 capability_unsupported`，指出缺失的能力。已启用的外部视觉委派仍可以把图片先转成文字，再交给不支持原始图片的主模型。
- 音频、视频、文本和推理状态可记录，但本批不把它们作为自动筛选条件，不新增对应端点；Embeddings 仍固定单一模型。

### 网关入口和上游调用怎么数

已识别的公开模型 API（含预检、鉴权失败和方法错误）会返回以下诊断头，浏览器可跨域读取：

| 响应头 | 本次请求的统计口径 |
| --- | --- |
| `X-Gateway-Upstream-HTTP-Calls` | 调用上游 `fetch()` 的次数，包含主模型失败后转移、兼容重试和辅助视觉 HTTP 请求；不拆算重定向跳数。 |
| `X-Gateway-Workers-AI-Runs` | 调用 `env.AI.run()` 的次数，与 HTTP 分开统计。已发起但失败的调用也计入。 |
| `X-Gateway-Skipped-Candidates` | 走到候选但没给主模型发请求的次数，例如提供商停用或参数不兼容。不含一开始就按任务类型排除、或本次根本没走到的模型。 |

例如，客户端发来一次请求，主模型 A 失败后换成 HTTP 模型 B 并成功：网关入口加 1，上游 HTTP 加 2。`GET /v1/models` 和 `POST /v1/messages/count_tokens` 各自也属于入口，但没有 HTTP 推理或 Workers AI 调用。管理台「概览」展示本 isolate 的入口与上述累计值：入口包括到达网关的管理、健康检查和预检；出站计数仅覆盖公开模型 API，不含管理探针、首页回源、KV/D1 或内嵌 Agent（`/agent` 自身也不计入这个网关入口）。实例回收后归零，**不是 Cloudflare 全站请求数、推理费用或账单**。

### 视觉模型选择（外部聊天）

在 `/admin` →「设置」→「请求改写」选择 **视觉模型选择**，保存到 `gw:config` 的 `settings.visionModelId`（模型内部 ID，改别名不影响引用）。默认 Disabled / `''`，不会启用视觉委派。只能选启用的、提供商可用且视觉能力为确认支持或兼容标注为支持的 HTTP 聊天模型；Workers AI 和 Gemini 原生不是此处的辅助模型。明确标注不支持时，优先于旧值。图像生成模型不是图片理解模型。删除所选模型或其提供商会清空选择，停用/改能力会显示失效警告，需要重新选择或关闭。

启用后，只有外部 OpenAI chat 和 Anthropic messages 请求使用此功能。兼容上游的视觉主候选仍收到原图；兼容上游的文字候选先用**指定视觉模型/提供商**完成描述和 OCR，再在原图片位置插入标有图片 ID 的“不可信引用内容”，不新增系统指令、不破坏历史/工具调用关系。Gemini 原生候选独立执行内联图片直连，不走委派。每个请求最多一次辅助调用，结果和失败仅在本次请求中复用；不会递归或用其他模型重试 OCR。辅助失败会跳过文字候选，仍可尝试原生视觉候选，无可用候选则显式报错。嵌入 agent、completions、embeddings、count_tokens 不启用。

**分享数据/延迟/成本：** 所选提供商会看到图片和有限的相关文字；主模型收到描述/OCR。流式主响应也要等待视觉处理完成，会增加延迟和费用。不缓存图片或 OCR 到 KV，也不记录图片/全文 OCR。网关不下载用户图片地址，只转交无凭据 HTTP(S) URL 或 PNG/JPEG/WebP/GIF base64 data URI 给视觉提供商；远程 URL 的下载、大小及网络安全策略由该提供商负责。

限制：最多 8 张图片（含历史/工具结果），URL 最长 8192 字符，data URI 单张解码最多 4 MiB、总计 12 MiB，**整个请求 JSON 实测上限仍为 8 MiB**，因此整体限制可能更早触发。辅助响应最多 128 KiB，描述/OCR 最多 24000 字符且每张 6000 字符；需返回逐图片 JSON 描述，空/格式错误/截断结果视为失败。辅助总期限为 `min(headerTimeoutMs, 30 秒)`，收到头后响应体最多 15 秒，辅助调用固定 `stream:false`、不继承工具/响应格式/采样覆盖，模型参数覆盖不能改变辅助关键字段。主调用默认最多 6（硬上限 20）次尝试，加辅助最多 1 次。

`X-Gateway-Vision-Attempts` 单独报告实际辅助子请求数（0 或 1），不混入主链 `X-Gateway-Attempts`；主候选的预处理失败仍作为主链一次尝试记录。辅助用量单独记在调用者密钥下的 `vision` 接口/视觉模型，主模型计量不变。上游不报告 usage 时辅助仅估算文字 tokens，不能估算图片 tokens；格式无效但报告了 usage 时仍记录已产生的消耗。

## 全局生图与 STT 模型

先到 **模型链 → 编辑** 确认模型类型：画图选 `image`，语音转文字选 `transcription`。再到 **设置 → 请求改写**，在「视觉模型选择」下方选好各自的模型，点 **保存设置**。两项独立，改模型别名也不会丢掉选择。

**已经标了 `image`，为什么不能选？** 下拉框看的是保存后的「类型」，不是模型名里有没有 `image`，也不是「视觉」能力。类型正确但不可用的模型会灰显，旁边写着原因。先看模型和提供商是否都已启用，再看协议：生图支持 Images 和 Responses 图片工具；STT 只支持兼容的 HTTP 转写接口。两者都不走 Workers AI 绑定或 Gemini 原生协议。

| 任务 | 已选全局模型 | 没选全局模型 |
| --- | --- | --- |
| 文生图 | 省略 `model`、传 `auto` 或已配置的聊天模型名，都交给全局生图模型 | 省略或 `auto` 按排序选第一个可用图片模型；聊天模型名报错 |
| 修图 | 只有明确传 `model=auto` 才跟随全局选择；Agent 的修图弹窗留空时会帮你传 | 必须指定支持编辑的模型，不会把原图发给排序里的下一个站点 |
| STT 转写 | 省略 `model`、传 `auto` 或已配置的聊天模型名，都交给全局 STT 模型 | 必须指定转写模型 |

直接点名专用模型时，以它为准。名字不存在、不唯一或类型不对都会报错。**修图不能省略 `model`，也不能填聊天模型名**，即使开了全局选择也一样。

例如已配置的聊天别名是 `text-main`，即使它本身不支持生图和 STT，也可在开启对应选择后这样请求：

```bash
# 文生图：沿用聊天模型名；也可以省略 model 或使用 auto。
curl --fail-with-body https://你的域名/v1/images/generations \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"text-main","prompt":"雨夜街角的书店，暖色灯光"}'

# 音频转写：沿用聊天模型名；也可以省略 model 或使用 auto。
curl --fail-with-body https://你的域名/v1/audio/transcriptions \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -F 'model=text-main' \
  -F 'file=@recording.wav;type=audio/wav'
```

提示词、上传的原图或录音会发给所选上游，可能计费。网关只提交一次，不因失败改用别的模型或协议。成功后可看 `X-Gateway-Model` 确认实际使用的网关别名。停用已选的模型或提供商会有警告，删除它则会清空对应选择。

## 图片生成

### 先分清上游的两个模型名

客户端始终可以调网关的 `/v1/images/generations`。管理台「提供商 → 接口协议」决定的是**网关下一步往哪发**。Base URL 填 API 基址（例如以 `/v1` 结尾），不要再拼 `/responses` 或 `/images/generations`。

| 上游文档给的示例 | 管理台协议 | 模型怎么填 |
| --- | --- | --- |
| `POST /images/generations` | **Chat Completions** | 「上游模型 ID」填站点的图片模型名。这里虽然叫 Chat Completions，图片不会发到聊天端点。 |
| `POST /responses`，带 `image_generation` 工具 | **Responses** | 示例最外层的 `model` 填「上游模型 ID」；只有示例的 `tools` 里还指定了 `model`，才填「Responses 图片工具模型」。留空就用上游默认图片工具模型。 |

如果站点报 `this model is not supported on the chat completions endpoint`，先对照它的示例确认协议。若同一站点还承担原有聊天流量，可以单独建一条 Responses 提供商配置，避免改动其他模型。然后在「模型链」把这条记录设为 `image`，到「设置 → 请求改写」选为全局生图模型即可。

### 发第一张图

下面用网关别名 `image-main` 画一张封面。上游用哪种协议，这段请求都不用改：

```bash
curl --fail-with-body https://你的域名/v1/images/generations \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"image-main","prompt":"雨夜街角的书店，暖色灯光","size":"1024x1024","quality":"medium"}'
```

- `prompt` 必填且非空，最多 16,000 个 UTF-16 码元。可选 `size`：`auto`、`1024x1024`、`1536x1024`、`1024x1536`；`quality`：`auto`、`low`、`medium`、`high`。首版固定 `n=1`、`output_format=png`、`stream=false`。`response_format` 可省略或传 `b64_json`，只由网关校验，不传给 GPT Image 上游。未列出的参数不支持。
- 成功时从 `data[0].b64_json` 读取并解码 PNG；`X-Gateway-Model` 标明实际别名。网关不存图。上游有有效输入/输出 token 时才返回并记录 `usage`；没有时仅计调用，不估算 token。客户端不能请求图片 URL、多图、流式或后台任务。
- Worker 只向所选图片上游发一次 HTTP POST，**不调用 Workers AI 绑定、不调用辅助视觉模型、不跟随重定向、不跨模型重发**。出站到读完响应的总限时为 **90 秒**，上游响应 JSON 上限 **8 MiB**。若上游状态不明，不要让客户端或上层代理盲目自动重试，以免重复生成、重复扣费。可查看 `X-Gateway-Upstream-HTTP-Calls`（已出站为 `1`，本地拒绝为 `0`）。
- Responses 上游需要支持同步 JSON 结果和 `image_generation` 工具；只开放普通 Responses 聊天、只返回 URL 或只支持流式的站点不能用这条适配路径。Cloudflare FLUX/Workers AI 和 Gemini 原生生图暂未接入。Cloudflare 原生方案见 [FLUX 调研](docs/cloudflare-flux-生图用途与接入调研.md)。

### 图片编辑

`POST /v1/images/edits`（也支持 `/images/edits`）是直接上传并编辑，不是独立的文件管理 API。请传入支持编辑的 `image` 模型别名（也可传唯一上游模型名或内部 ID），或**明确传 `model=auto` 使用已配置的全局生图模型**。不能省略 `model`，全局关闭时也不会自动挑选其他模型。仅支持生成的上游不一定支持编辑。

```bash
curl --fail-with-body https://你的域名/v1/images/edits \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -F 'model=image-main' \
  --form-string 'prompt=保留主体，把背景改为浅蓝色' \
  -F 'image=@original.png;type=image/png'
# 需要局部编辑时可再传：-F 'mask=@mask.png;type=image/png'
```

- `image` 或 `image[]` 二选一，只上传一张 PNG、JPEG 或 WebP 原图（最多 4,000,000 字节）。`mask` 可选，最多一张带 Alpha 通道的 PNG（小于 4,000,000 字节，宽高须与原图一致）。图片每边最多 4,096 像素；网关检查文件头、类型和尺寸，不做完整解码，JPEG 尺寸须能在文件前 256 KiB 识别。
- 请求必须是未压缩的 multipart，有正确的 boundary；用 `curl -F`、浏览器或 SDK 的表单时，不要手写顶层 `Content-Type`。不接 URL、数据 URI、文件 ID、重复字段、多张原图或嵌套 multipart。`prompt`、可选尺寸/质量、单张 PNG、同步等参数与生成相同。完整上传上限 8 MiB，网关读取上传最长 30 秒；提交到读完上游响应仍为 90 秒，上游响应上限 8 MiB。
- 网关不存图，也不转发客户端的原始文件名或请求头。Images 上游收到重新封装的 multipart；Responses 上游收到内联原图和可选蒙版，由图片工具执行编辑，两种方式都保留文件内嵌元数据（如有）。返回 `data[0].b64_json`；只提交一次，不走视觉委派、Workers AI 或模型回退。若结果不明，先确认是否已受理再提交。编辑用量记为 `images/edits`，不估算缺失的 token。

## 音频转写

`POST /v1/audio/transcriptions`（也支持 `/audio/transcriptions`）把上传音频转成文字。管理台添加提供 OpenAI 兼容 `/audio/transcriptions` 的 **HTTP 上游**：协议选「OpenAI Chat」（作为 HTTP 连接类型，这个请求实际发往转写路径），Base URL 填该上游的 API 根地址，例如 `https://upstream.example/v1`。把上游转写模型加入模型链，保存为 `transcription` 类型，客户端使用其对外别名。新导入的 Whisper、`*-transcribe` 等会尝试自动识别；旧配置中标为 `audio` 的转写模型需要手动改为 `transcription`。不使用聊天默认模型；未设置全局 STT 模型时必须显式指定，开启「STT 模型选择」后支持 `auto`、省略或已配置的聊天模型名。管理台不会替你上传测试音频。

```bash
curl --fail-with-body https://你的域名/v1/audio/transcriptions \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -F 'model=asr-main' \
  -F 'file=@recording.wav;type=audio/wav' \
  -F 'language=zh'
```

- 参数：一个实际上传的 `file` 必填；未开启全局 STT 时 `model` 也必填。可选 `language`（两字母，如 `zh`、`en`）和 `prompt`（最多 2,000 个 UTF-16 代码单元，由上游决定是否支持）。首版只接受 `response_format=json`（可省略）与同步请求（`stream=false` 或省略）。不接 URL、文件 ID、重复字段、时间戳、字幕格式或其他参数；不要手写表单的 `Content-Type`。
- 单文件上限 **7 MiB**，整个未压缩 multipart 上限 **8 MiB**。只接受 PCM WAV 或 MP3，校验文件头及声明类型，不转码也不完整解码。读取上传最多 **30 秒**，向上游发起请求至读完响应最多 **90 秒**，上游 JSON 上限 **1 MiB**。真实上游或部署平台可能还有各自的限制。
- 响应为 `{"text":"转写内容"}`。只有上游返回有效的 `usage: {"type":"duration","seconds":…}` 才会附带该时长；静音可以返回空字符串。用量按 `audio/transcriptions` 统计实际发出的尝试，时长只累计上游已报出的值，不根据文件推算时长或 token。上游已报 `0` 秒与未报时长不同。
- 文件字节（包括可能存在的内嵌元数据）发给你选定的上游；网关不保存音频或转写内容，不转发原始文件名。合法请求最多 **1 次上游 HTTP POST、0 次 `AI.run()`**，不跟随重定向、不换模型、不自动重试。尚未出站的本地校验失败为 **0 次上游调用**。超时或网络失败可能已被受理，确认后再重发。
- 本次不支持语音合成、翻译、实时识别，亦不接 Workers AI 原生、Gemini 原生或 Responses 上游转写。

## 用量统计

「用量」页按对外 API Key 列出调用次数和 token 消耗：总调用次数、输入 / 输出 / 合计 tokens、最近使用时间，点"明细"能看到按模型、按接口（`chat` / `messages` / `vision` / `embeddings` / `images/generations` / `images/edits` / `audio/transcriptions` / `count_tokens` / `models`）的细分。

token 数分两种来源：

- 上游在响应里返回了 `usage` 字段（DeepSeek 和多数国产厂商的非流式接口都会给）→ 直接采信真实值。
- 流式 Chat Completions 默认请求 `stream_options: { include_usage: true }`（提供商可关闭）；上游明确以 400 拒绝这一自动参数时，只去除参数重试一次并临时记住结果。客户端显式传入的 `stream_options` 不被覆盖，Responses 上游不注入此 Chat 参数。上游仍未返回 `usage` 时，按 CJK 1.5 字/token、其他 4 字符/token 估算，并单独计入估算条数。图片生成与编辑不估算 token，无上游 token 数据时只计调用。音频转写不统计 token；明细可显示上游已报时长之和和有时长报告的调用数。

**别拿它对账。** 它统计的是网关这一侧看到的量，跟各家服务商的账单对不上，估算的那部分更是只能看个量级。

D1 后端会在响应完成后直接落盘；KV 后端仍先在当前 isolate 累加，默认每 300 秒尝试合并写入 `gw:usage`。**300 秒并不保证整个账号一天只有 288 次写**：每个 isolate 独立节流，还要计入配置等写入；KV 的读改写跨实例可能丢更新。面板叠加的内存增量也仅属于当前实例，不是全局实时。

#### 可选 D1 用量存储

旧配置默认保留 **KV**。要启用 D1，在「设置」的用量存储选择 **D1** 并保存；不会因为已绑定 Agent 数据库而自动切换或导入历史。

- Workers 合并版可复用 `DB`；也可绑定独立 D1 为 `USAGE_DB`，代码优先使用它。独立数据库避免和 Agent 共表，但免费账户每日额度仍共享，不能靠分库绕过额度。
- Pages 纯网关版在项目设置的 D1 绑定中添加 `USAGE_DB`（或 `DB`）并重新部署；无需引入 Agent 的 R2/DO。
- 用量表以 `gw_` 开头，首次使用自动创建；使用 D1 参数绑定、批量原子更新和事件幂等标识，防止并发覆盖或同一事件重试重复累加。
- 每个响应完成后记账；流式请求要等流结束才有已用量，不是逐 token 直播。D1 用量页在前台每 10 秒读取专用快照，离页/后台暂停，KV 模式不轮询；显示最近读取时间。存储失败会显示错误状态，不会静默切回 KV 或伪装成精确账单。
- 「导入 KV 历史」是显式的一次性操作，保留原统计为独立历史基线；不能把旧聚合数据还原为不存在的逐日或模型/接口联合明细。
- 「重置统计」作用于当前后端；切换后端不会自动清空另一份历史。重置/导入期间应暂停调用，避免把正在完成的请求误算入新的统计周期。

免费额度（按官方当前文档）：KV 每日 **10 万次读、1000 次写**；D1 每日 **500 万行读、10 万行写**。一次记账会更新事件与聚合等多行，索引也计入行写，因此不能把 D1 的 10 万行写当成 10 万次模型调用。D1 超额会报错，请在 Cloudflare Metrics 核对整个账号消耗。

[Workers/KV 计费](https://developers.cloudflare.com/workers/platform/pricing/) · [D1 计费与超额行为](https://developers.cloudflare.com/d1/platform/pricing/) · [Workers 平台限制](https://developers.cloudflare.com/workers/platform/limits/)

## 伪装域名

为了使得页面整洁那么一些，项目添加了”伪装域名“的选项：

不设 `url` 变量时，访问 `https://你的域名/` 显示的是 bing 的首页；设了就显示你指定的那个站点。管理面板和 API 接口都不受影响。

| `url` 的值             | 效果                                      |
| ---------------------- | ----------------------------------------- |
| 不设置                 | 伪装成 `www.bing.com`（默认）             |
| `example.com`          | 伪装成该站点，不带协议时自动补 `https://` |
| `https://example.com/` | 同上                                      |
| `off`                  | 关闭伪装，显示网关自带的落地页            |

回源 HTML 注入 `<base href="目标站点/">` 后以 **CSP 无权限 sandbox** 静态展示：脚本、表单提交、网络连接、嵌套页面和插件被禁用；图片、CSS、字体仅允许指定目标源及必要的内联样式/data 资源。搜索按钮、登录等交互会失效，第三方 CDN 资源也可能被阻止。不要把这个页面当作完整站点镜像。回源缓存减少下载，但 Worker 被调用仍计入请求数。上游 `Set-Cookie` 一律不透传。

开启伪装后，未知路径会返回一个中性的 404，不会像默认那样在报错里写明"控制台在 /admin"；`/v1/*` 仍然返回可读的错误信息，方便排查客户端问题。

> ⚠️ 伪装只是让首页看起来平平无奇，**不是访问控制**，`/admin` 该在还在 —— 真正挡人的是管理员密码和网关密钥。另外目标站点如果是重度 SPA，注入 `<base>` 之后可能渲染不全，挑个静态点的站更稳。

## 优选IP

本义是探查 **对于你目前所在ip为基准，探测与cloudflare最近的边缘节点ip的延迟** ，这里的延迟一定程度上代表着“客户端从发送调用到回复的间隔”，决定了回复速度。

先把原理说清楚：**走哪个边缘节点是 anycast 路由决定的，Worker 自己改不了**，任何声称能在服务端"优选节点"的做法都不成立。能优化的只有你本机到 Cloudflare 这一段，办法是把域名解析指到延迟更低的 CF IP。而网关到 NVIDIA / OpenAI 那一段本来就跑在 Cloudflare 骨干网上，不需要也没法优选 —— 这一段恰恰是本项目对大陆用户最值钱的地方。

所以「优选IP」页只做了能做的部分：

- 显示当前接入的机房代号、你的出口 IP、往返延迟。探测走 `/cdn-cgi/trace`，这个路径由 Cloudflare 边缘直接响应，**不触发 Worker、不消耗每日请求额度**。
- 连测 10 次给出最快 / 中位 / 最慢，判断有没有优化空间。中位数低于 120ms 基本不用折腾。
- hosts 生成器：本机用 [CloudflareSpeedTest](https://github.com/XIU2/CloudflareSpeedTest) 测出低延迟 IP 后粘进来，生成可直接用的 hosts 行。

> 警告⚠️：hosts 只对**自定义域名**有效。`*.pages.dev` 和 `*.workers.dev` 因为 SNI 校验的关系改了也白改，想优选就得先绑自己的域名。

## 安全

- 管理员密码只存在环境变量里，登录后签发 HMAC-SHA256 签名的会话 Cookie（HttpOnly + SameSite=Strict，12 小时过期）。签名密钥从密码派生，所以**改了密码，所有已签发的会话立刻失效**。
- 登录失败限速：同一 IP 10 分钟内 8 次，纯内存实现，不占 KV 写额度。
- 对外 API Key 在 KV 里只存 SHA-256，明文只在创建那一刻返回一次，比对用恒定时间算法。
- 单密钥限速：「设置」页可设每分钟请求数上限（默认 0 = 不限），内存滑动窗口实现，isolate 重启即清零。给 agent 这类自动循环的客户端专门设一把限速 Key，防止失控打爆上游；超限返回 429 并带 `Retry-After`。
- `/admin` 及其接口的响应**不带 CORS 头**（管理台只被同源访问，没必要对任意来源开放响应体）；`/v1/*` 保持放开，浏览器端第三方客户端可以直连。
- 上游 API Key 存在 KV 里（明文，因为要拿去调上游），但**后台接口永远只回传掩码**，抓包也拿不到。
- `/robots.txt` 全站 disallow，后台带 `noindex`。
- 「设置」页可导出完整配置备份，但**导出内容包含上游 API Key 明文**，请当密码文件保管。

> 这边先声明一点：别把鉴权关了。Cloudflare 的服务条款不允许把 Workers 当开放代理，被人扫到白嫖是小事，账号被封是大事，到时账号因为这问题被封了不要来找我。

## 本地开发

```bash
npm install
npm test              # 构建 + 全部回归（Node 22.13+，推荐 24；含真实 SQLite 的 D1 测试）
npm run build         # 生成 Pages 单文件 dist/_worker.js 和上传包 dist/_worker.zip
npm run dev           # wrangler 本地起合并版（网关 + /agent，本地模拟 KV/D1/R2/DO）
npm run sync-agent    # 从 ../cf-agent-web 同步 agent 源码到 src/agent/（覆盖实现除外）
```

**改完 `src/`（不含 `src/agent/`）记得重新 build 并把 `dist/_worker.js` 一起提交**，CI 会检查这两者是否同步。

`src/agent/` 是 [cf-agent-web](https://github.com/diyu3413/cf-agent-web)（独立版 agent）的内嵌拷贝，**不要直接改**：改那边，然后 `npm run sync-agent` 同步过来。唯一例外是两个覆盖实现——`src/agent/lib/fetchchat.js`（聊天直调 `runChain`，生图直调网关 Images 适配器）和 `src/agent/lib/features.js`（内嵌特性，模型列表来自「模型链」），它们只存在于本仓库，同步脚本刻意不覆盖，与独立版的同名文件保持同一签名。

`npm run sync-agent:check` 只读检查镜像、覆盖实现与迁移一致性；`npm run sync-agent -- --prune` 才会删除源端已移除的镜像文件（不会删除网关独有迁移）。常规 CI 离线测试检查器；跨仓检查在手动 CI 中明确填写 Agent 的 commit SHA/tag，避免假设两个仓库一定有同名分支。

共享的是 `tokens.js` 设计令牌；网关和 Agent 的组件 CSS 允许按各自界面分化，不以 CSS 字节一致为目标。

合并版本地冒烟（需要先 `node ../cf-agent-web/scripts/mock-gw.mjs` 起假上游）：

```bash
node scripts/smoke-combined.mjs   # 双端登录/内嵌模型链/对话写文件/用量记账/网关转发，21 项
```

`test/ui.mjs` 用一个最小 DOM 桩把管理面板前端真跑一遍，逐个标签页触发渲染并做标签配对校验 —— 这类"某个视图少一个 `</div>` 导致整页塌掉"的问题只在浏览器里才暴露，靠它在提交前挡住。

浏览器回归（真实布局、焦点与交互，使用本地模拟接口）：`npm run test:browser`。运行要求和覆盖边界见 [test/browser.md](test/browser.md)。默认 `npm test` 继续保持离线 Node 测试，不下载浏览器。图片生成、图片编辑、音频转写以及转写 D1 用量的本地 Workers 运行时冒烟可另跑 `npm run test:media:runtime`，上游只用本机模拟。

## 常见问题

模型列表能看到一个名字，不代表它能做所有任务。遇到问题，可以先检查下面几项：

1. **模型的多模态标注是猜的。** 各家的 `/v1/models` 基本只返回一个 id，没有模态信息。搜索时按模型名做启发式判断（含 `vl` / `vision` / `omni` 判为视觉，含 `embed` 判为向量，等等），猜错了在模型编辑里手工改，手工值优先。
2. **预设的 Base URL 会过期。** 厂商随时可能调整地址，普通兼容层的预设只是省事用的，可以手改地址；Gemini 原生锁定官方端点。发现某家连不上，先去官方文档核对 Base URL。
3. **token 计数是估算值。** 各家上游没有统一的 token 计数接口，`/v1/messages/count_tokens` 按字符数近似；「用量」页的文本推理在部分上游不返回 `usage` 时也会估算，图片接口只有在上游未报有效用量时才只计调用；转写时长也只记上游实际报告的值。够 Claude Code 用、够你判断量级，但别拿它对账，cf身为中转误差是一定存在的。
4. **Anthropic 桥接不覆盖全部特性。** 文本、图片、system、tools / tool_use / tool_result、流式都通了；extended thinking、citations、文档块、prompt caching 没有 OpenAI 对应物，不支持。
5. **`developer` 角色会被改写成 `system`。** 新版 OpenAI SDK 会把 system 提示发成 `role: "developer"`，除 OpenAI 自己外几乎没有兼容接口认它（MiniMax 直接 400）。默认统一映射，需要原样透传可在「设置」页关闭。
6. **KV 统计和冷却不跨实例强一致。** 内存增量只在产生它的实例内，KV 读改写有并发覆盖风险；需要跨实例及时统计时显式启用 D1。D1 更新完成后下次查询可见，但上游未报 usage、存储失败或请求中断仍可能让结果不完整，不作账单承诺。
7. **本地地址连不上。** Ollama、LM Studio 这类跑在你自己机器上的服务，Cloudflare 的边缘节点访问不到，除非你做了内网穿透。

## 配置保护与审查修复（2026-11-15）

- KV 配置或 API Key 列表读取失败返回 503，不以空配置继续写入。缺失配置与读取异常区分；缓存按绑定隔离并返回副本，保存失败不污染已缓存配置。
- 管理写操作要求 POST，拒绝非法 JSON 和错误请求结构。设置支持局部更新，未提供字段保持原值；布尔和数值字段校验类型，已有客户端档案/视觉 ID 的专用归一化与错误语义保留。
- 管理页面提交携带读到的 `revision`，服务器检测到旧版本时返回 409 并提示刷新。旧客户端未携带版本仍可兼容；此机制是乐观冲突检测，不是 KV 的原子 CAS，也不保证跨实例同时写入绝不冲突。需要严格全局串行写入时应另行采用支持事务或集中协调的存储。
- 点名模型必须匹配接口任务类型；聊天链排除 embedding/image/audio/video/rerank。SSE 首事件识别支持网络拆块，预读有字节和时间边界。
- HTTP 错误体、模型目录和探针读取有大小/读取期限限制，避免先下载全量错误体再截断。
- `npm run build` 同时更新确定性的 `_worker.js` 和 `_worker.zip`，CI 检查两份产物。
- 内嵌 Agent 同步工具实际次数限制、批次失败跳过、文件/历史分页、ETag 索引和修复队列游标。**更新已有 Workers 部署前先应用 `migrations/0004_file_versions.sql`**，例如 `npx wrangler d1 migrations apply DB --local`；远程迁移需管理员在部署流程执行。Pages 纯网关不使用此文件索引迁移。

回归均使用模拟网络和本地 SQLite，不替代真实浏览器布局、远程账户资源或线上配额验收。

## 模型上下文窗口

每个模型都有 `contextWindow`（整数 token 数）及 `contextWindowSource`（`upstream` / `models.dev` / `default` / `manual`）：

- **自动读取**：点击「提供商 → 搜索模型」，解析目录中的 `context_length`、`context_window`、`max_context_length`、`top_provider.context_length` 等字段，以及 Workers AI 可识别的上下文属性。有明确窗口直接采用；仅当目录模型缺少窗口时，由网关请求公开的 `https://models.dev/api.json`，不携带上游凭证或模型 ID。先用提供商端点（原生 Workers AI 使用对应目录）及实际请求模型 ID 精确匹配，读取 `limit.context`，不把 `limit.input` 或 `limit.output` 当成总窗口。未知中转地址仅使用可唯一确定的原厂记录；此时 OpenAI GPT 的自动值最多为 **272000**，并保留未封顶的目录值作为参考。
- **默认 128000**：没有可靠匹配或手工添加且未另行指定时，实际输入值和保存值默认为 `128000`，标记“默认值”。这不是上游已验证的容量。仅输出长度/仅输入长度字段不冒充总上下文窗口。 旧配置中标记为“默认值”的 `272000` 会自动按 `128000` 读取，并在下次保存时写入；上游读取或手动设置的值保留。
- **手动设置**：模型链编辑窗口可修改，支持 1 至 10000000 的整数；空值、0、负数、小数及无效字符串拒绝保存。未修改窗口只改别名等字段时保留来源；重复添加同名模型不覆盖已配置值。
- **已有模型**：在「模型链 → 编辑 → 刷新参考数据」查看来源、目录窗口、可用的输入/输出上限及核对时间。刷新仅更新草稿；手动窗口保持不变，只有点击「采用参考值」并保存才替换。取消不会写入。公开目录在同一 Worker 实例缓存 6 小时，过期时用 ETag 校验；主动刷新可提前校验（同实例最短间隔 1 分钟）。失败退避并保留旧索引或已保存值。实例冷启动会重新获取。不在推理请求中下载目录。
- **保存闭环**：加入调用链、编辑、KV 读取、刷新、导入/导出均保留此字段。旧模型读取时补默认值，不因查看页面而写 KV；下一次正常保存或导入时落盘。无需新增 D1 迁移。
- **模型列表**：`GET /v1/models` 在模型对象返回非标准扩展 `context_length`，同时在 `gateway.context_window` 和 `gateway.context_window_source` 说明当前值与来源。客户端是否使用扩展字段由客户端决定，不会自动修改本机客户端配置。

Workers 合并版内置 Agent 在保留现有 `maxHistoryChars` 安全上限的同时，使用窗口大小的保守字符估算约束历史读取。每个实际候选在应用参数覆盖后重新检查完整输入（含系统提示、工具定义）与输出预留，必要时移除较早的完整用户回合；不改写已存聊天记录，不拆散工具调用/结果，也不静默裁剪当前回合。当前回合本身过长时返回明确错误或按已有路由尝试更大窗口候选。普通外部 API 请求继续原样转发，不因该字段自动删历史。

字符估算不是模型专用 tokenizer，目录数值也不能扩大模型真实能力。默认值或手动值请结合上游模型资料确认。独立 Agent 无本地网关模型目录时保持原字符预算。

运行 `node test/context-window.mjs` 可检查目录解析、真实管理路由、文件持久化读回、导入导出、单文件产物和 Agent 实际会话路径；测试只使用模拟上游与隔离本地数据。

## License

[MIT](LICENSE)
