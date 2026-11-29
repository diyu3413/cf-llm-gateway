# Changelog

## Unreleased

- Workers 内嵌 Agent 接入会话生图，复用网关全局生图模型和单次提交路由；图片保存到 Agent 私有 R2。Pages 保持纯网关。

- 在「设置 → 请求改写」的视觉选择下增加全局生图与 STT 选择（`imageModelId` / `sttModelId`）。生图／转写端点及无 `/v1` 别名在省略模型、`auto` 或使用已配置聊天模型名时委派所选专用 HTTP 模型；显式专用模型优先，不改变图片编辑和聊天接口。按内部 ID 保存，支持校验、导入导出、失效警告与删除清理；默认关闭保留旧行为。单次提交、不重试、不换模型及真实用量统计不变。增加源码、Pages 与真实浏览器回归。

- 新增 `POST /v1/audio/transcriptions`（含无 `/v1` 别名），显式选择 `transcription` 类型的 HTTP 上游模型；单文件 PCM WAV / MP3，以 multipart 上传并返回同步 JSON。不上送原始文件名，不重试或跨模型回退；KV/D1 用量记实际提交和上游已报时长，不推算 token。不包含语音合成、翻译或实时音频。

- 新增 `POST /v1/images/edits`（含无 `/v1` 别名），显式选择支持编辑的 HTTP 图片模型。限制 multipart 总大小、读取时间、分段和文件类型；接收一张 PNG/JPEG/WebP 原图及可选等尺寸 Alpha PNG 蒙版，返回单张 PNG Base64。与文生图共享只提交一次的规则，修正 workerd 中拒绝跟随重定向的实现。无 Workers AI 原生生图、文件存储或上传管理端点。

- 新增 `POST /v1/images/generations`（含无 `/v1` 别名），独立 `image` 模型对接 GPT Image 风格 HTTP 上游；仅同步单张 PNG Base64。每次只提交一次，不走聊天、辅助视觉或 Workers AI，不因超时或失败重发；无上游用量时不估算 token。

- Gemini 原生上游新增 Chat、无状态 Responses 和 Anthropic Messages 的内联 PNG/JPEG/WebP 图片理解，支持同步和 SSE，保留文字与图片顺序并直接发送给 Gemini。不下载图片 URL、不上传文件、不调用辅助 OCR；不新增图片生成/编辑端点。没有上游用量时，图片编码不计为估算文字 token。

- Gemini 原生上游新增普通函数工具、多轮和并行结果回传，支持 Chat、无状态 Responses、Anthropic Messages 和内嵌 Agent。原生 Parts 和不透明签名封装在认证加密的调用 ID 中；工具历史只回原 Gemini 模型，损坏、不完整或凭证变化时在本地拒绝，流不完整时不发布可执行工具调用。

- 新增 Gemini Developer API 原生文本上游预设，支持原生模型目录、同步 `generateContent`、SSE `streamGenerateContent`、用量转换和兼容候选回退。现有 Gemini OpenAI 兼容层保持可用；暂不开放原生客户端入口或多模态。

- 对齐公开模型 API 的本地错误：请求体超限返回 `413 body_too_large`，错误方法返回 `405 method_not_allowed` 和 `Allow`；保留 OpenAI / Anthropic 各自的响应结构及稳定错误码。新增有状态资源回源设计，不新增接口或存储。

- 模型能力新增独立确认状态，区分待确认、目录标注和手工确认；Chat、Responses 与 Anthropic 桥接请求在出站前跳过明确不支持图片、工具或 JSON 输出的候选，不触发冷却，不改变旧标注的兼容行为。

- Embeddings 固定一个选定模型：显式别名和 `auto` 都不因失败、冷却或绑定缺失而切换向量空间；拒绝不唯一或不存在的模型名，成功响应可辨认实际别名。聊天回退不变。

- 统一登记现有公开模型端点与请求方法；增加网关入口、实际模型 HTTP 调用、Workers AI 调用和本地跳过的诊断统计，不改变现有模型配置与回退默认值。

- 客户端 Responses 第二批：明确无状态参数规则与降级响应头；新增独立流空闲超时，完善取消释放和单事件上限回归。

- 客户端 Responses 首批修复：完整 SSE 事件断流保护、分片工具身份稳定、空输出与非流式结束语义一致；进度见[分批更新记录](多协议与多任务网关更新记录.md)。

- 模型窗口增加 models.dev 参考补全与编辑页刷新：精确匹配优先，未知中转的 GPT 原厂兜底最高 272000，保留目录原值和手工配置。

- 上游客户端档案更新：Codex CLI 0.172.0（同步 User-Agent/version）、Claude Code 2.1.332、Gemini CLI 0.71.1（terminal surface）；保留 OpenCode 桥接格式与手填头覆盖规则，增加 GPT-6.2 模拟上游版本检查及调用路径回归。

- 新增客户端 `/v1/responses`、`/responses`：原生 Responses 透传，Chat / Workers AI 无状态适配，Codex SSE、namespace/function/custom 工具、历史回传、用量与故障转移；补充可直接使用的 Codex 配置及能力边界。
- 修复自定义鉴权前缀在界面和后端被 trim 导致空格丢失；加入保存/回读、目录和转发回归。

- 模型上下文窗口：目录有值时自动读取，无值时默认保存 128000；支持模型编辑、来源显示、KV/导入导出回读及 `/v1/models` 扩展字段。
- 内置 Agent 将窗口接入历史预算和每候选的输入检查；保留字符安全上限、系统/工具配对和外部请求原样转发行为。
- 新增上下文自检，验证隔离文件持久化、生成产物、真实管理路由、浏览器编辑/刷新以及实际 Agent 会话接线。

- 配置/密钥 KV 读取失败阻止覆盖；管理请求方法/JSON/结构校验、局部设置保留和 revision 乐观冲突提示。
- 调用链隔离模型任务类型；完整 SSE 首事件预读；HTTP 错误体、目录和探针有界读取。
- Agent 实际工具计数及失败跳过、文件/历史分页、上下文限额、R2 ETag 索引与修复队列分页；新增 0004_file_versions.sql。
- 构建同时产出确定性 ZIP，CI 检查源码与两份产物；新增审查复现回归。

- Workers AI 原生 `env.AI` 上游：文本聊天、传统工具调用、同步 dense embeddings；兼容 OpenAI choices / 旧式 response，支持二维 embedding data。
- 原生模型复用 OpenAI / Anthropic / 内嵌 Agent 调用链与 KV/D1 用量；按额度、容量、付费、退役和授权错误分类，取消/超时与请求预算贯通。
- 管理端原生配置无需凭证；缺绑定仍可保存，目录可降级手工添加；HTTP 草稿恢复、工具 schema 显式选择、原生视觉禁用、绑定状态与推理用量确认。
- 补齐适配器构建顺序、设置保存变量、可移植真实 Admin 路由测试、流式/工具/协议与真实 SQLite D1 回归；原生推理与线上部署仍待独立真实验收。

- 可选 D1 用量后端：响应完成后原子记账、幂等事件、显式 KV 历史导入、按后端重置；旧配置保留 KV。
- OpenAI 流式用量字段请求、提供商开关及特定参数 400 的一次兼容重试。
- 默认脱敏网关内部错误和全链失败详情；500 提供关联请求 ID。
- 首页伪装改为无权限 CSP sandbox 静态展示，禁用脚本、表单及连接。
- Agent 请求体实际字节限额、任务状态/互斥、索引修复、流中断保留与外部请求预算。
- 同步器只读检查、显式陈旧文件清理、覆盖实现与独有迁移保护；新增安全、同步和 D1 回归。
- CI 使用 Node 24；跨仓镜像检查接受明确 Agent revision，而非猜测同名分支。
- Pages 产物继续为 `dist/_worker.js`，`dist/_worker.zip` 重新生成并与它一致；陈旧根目录 `_worker.js` 和 `dist/worker.js` 已备份后移除。旧 Release 不等同于当前源码，未发布新版本。

既有功能和历史说明见 README 及工作区 `变更与优化说明.md`。
