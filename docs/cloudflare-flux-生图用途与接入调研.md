# Cloudflare FLUX 生图用途与接入调研

- **核验日期：2026-11-28（Asia/Shanghai）。** 依据当日公开的 Cloudflare 官方模型目录、原始 schema、平台文档、发布记录及官方运行时源码；动态页面以后可能变更。
- **范围：只做文档调查，不实现 FLUX，不部署，不调用推理接口，不进行付费探测。** 未验证任何账号权限、余额、区域容量、实际延迟或模型实时可用性。
- 标签约定：**【官方事实】**有直接一手来源；**【代码现状】**来自本地源码快照；**【建议／推断】**是本项目的设计判断，不是平台承诺。

## 1. 先说结论

1. **【官方事实】Cloudflare-hosted 的 FLUX 不只有 schnell。** 此次确认了四个完整模型 ID；FLUX.1 schnell 以文本生图为主，FLUX.2 dev、klein 4B、klein 9B 还支持参考图输入／编辑。它们的 Cloudflare 原生请求并非 GPT Image 请求的直接替代品，尤其 FLUX.2 即使纯文生图也要求 multipart。来源见下表及第 2、3 节。
2. **【代码现状】本项目当前 `/v1/images/generations` 是单次同步 GPT Image 风格 HTTP 适配，且只接受单张 PNG Base64。** 已有 `env.AI.run()` 聊天／embedding 接入，不等于已接入 FLUX 图片生成。模型名被识别为 `kind=image`，也不等于其 transport 已受支持。见第 6 节。
3. **【建议】保留现有 HTTP 生图与独立 HTTP edits 路径；将 FLUX 列为未来显式启用的独立图片 transport。** 不在 HTTP 图片失败后自动调用 FLUX，不在 FLUX 失败后切到另一模型，不把图片生成塞进聊天／视觉 OCR 回退链。
4. **【建议】FLUX 的价值是多一个可按图片任务选用的后端，不是“免费、零子请求、保证秒出图”的兜底。** 计费按模型而异，绑定调用仍是远端推理；官方运行时使用内部 fetcher，不能据此声称不占任何平台额度。见第 4、5 节。

## 2. 模型 ID、状态及任务边界

### 2.1 已确认的 Cloudflare-hosted 模型

| 完整 ID（不可省略前缀） | 文档确认的任务 | 当前可确认的状态／证据 |
| --- | --- | --- |
| `@cf/black-forest-labs/flux-1-schnell` | 文本→图片；公开输入 schema 只有 `prompt`、`steps`，没有参考图或 mask | [模型页](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/) 与 [输入 schema](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/schema-input.json) 仍公开；当前定价表仍列出该 ID。未找到此 ID 的明确弃用公告。 |
| `@cf/black-forest-labs/flux-2-dev` | 文本→图片；多参考图生成／编辑 | [模型页](https://developers.cloudflare.com/workers-ai/models/flux-2-dev/) 仍公开；[2025-11-25 发布记录](https://developers.cloudflare.com/changelog/post/2025-11-25-flux-2-dev-workers-ai/) 说明支持最多 4 张参考图；当前定价表仍列出。未找到明确弃用公告。 |
| `@cf/black-forest-labs/flux-2-klein-4b` | 文本→图片；参考图编辑 | [模型页](https://developers.cloudflare.com/workers-ai/models/flux-2-klein-4b/) 仍公开；[2026-01-15 发布记录](https://developers.cloudflare.com/changelog/post/2026-01-15-flux-2-klein-4b-workers-ai/) 确认最多 4 张输入、固定 4 步；当前定价表仍列出。未找到明确弃用公告。 |
| `@cf/black-forest-labs/flux-2-klein-9b` | 文本→图片；多参考图编辑 | [模型页](https://developers.cloudflare.com/workers-ai/models/flux-2-klein-9b/) 仍公开；[2026-01-28 发布记录](https://developers.cloudflare.com/changelog/post/2026-01-28-flux-2-klein-9b-workers-ai/) 确认最多 4 张输入、固定 4 步；当前定价表仍列出。未找到明确弃用公告。 |

**【官方事实／状态加强证据】官方文档仓库 production 分支的四个原始目录对象均明确为 `deprecated: false`：** [schnell](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/workers-ai-models/flux-1-schnell.json)、[dev](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/workers-ai-models/flux-2-dev.json)、[klein 4B](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/workers-ai-models/flux-2-klein-4b.json)、[klein 9B](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/workers-ai-models/flux-2-klein-9b.json)。这是“公开目录未标记弃用”的直接证据，比单纯页面存在更强；仍不能代替实际推理／账号授权验证。

**【官方事实】最近的 [2026-11-20 Workers AI 模型弃用公告](https://developers.cloudflare.com/changelog/product/workers-ai/) 列出的图片退役对象是其他 Stable Diffusion 模型，推荐替代项包含 `@cf/black-forest-labs/flux-2-klein-9b`；本次未在其中发现上述四个 FLUX ID 被列为退役。** 模型页顶部通用“Model Deprecations”横幅不能单独证明当前页模型已弃用。

**【证据边界】“仍有公开模型页／定价条目、未找到弃用公告”不是实时可调用证明，也不是账号授权证明。** 真正服务端弃用有独立错误 `5028 / HTTP 410`；模型不存在、账号不允许、额度耗尽及容量不足另有错误。需要上线时明确检查，不能把所有失败都当“已弃用”。来源：[Workers AI 错误表](https://developers.cloudflare.com/workers-ai/platform/errors/)。

**【建议】不要仅用字符串 `flux` 做接入决策。** 以上清单限定为本次核实的 `@cf/black-forest-labs/...` 托管图片模型；不宣称囊括外部 BFL API、其他供应商或 Cloudflare AI Gateway 所能代理的一切 FLUX 产品。`@cf/deepgram/flux` 在 [定价表的 Audio 一节](https://developers.cloudflare.com/workers-ai/platform/pricing/#audio-model-pricing) 是音频模型，并非 BFL 图片模型。

### 2.2 文生图、参考图编辑与 mask 编辑不是同一契约

- **【官方事实】schnell 的原始 schema**：`prompt` 必填，长度 1–2048；`steps` 是整数、最大 8，描述默认 4；`additionalProperties:false`。因此不能把 GPT Image 的 `n`、`quality`、`size`、`output_format` 全量透传。模型页示例出现 `seed`，但当前 schema 没有它，这是**官方示例与 schema 的不一致**，不是已确认支持。来源：[schnell 输入 schema](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/schema-input.json)、[模型示例](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/)。
- **【官方事实】FLUX.2 的 Cloudflare 示例**用 `input_image_0` 至 `input_image_3` 作为二进制 multipart 图片字段；可无图片，仅给 prompt。三份发布记录均说明最多 4 张；其参考图说明写的是输入图 **smaller than 512×512**，dev 的上文又概括为 512×512。这一边界措辞不完全一致，应按模型再次核验，不能套用 BFL 本家接口更大的能力。来源：[dev](https://developers.cloudflare.com/changelog/post/2025-11-25-flux-2-dev-workers-ai/)、[4B](https://developers.cloudflare.com/changelog/post/2026-01-15-flux-2-klein-4b-workers-ai/)、[9B](https://developers.cloudflare.com/changelog/post/2026-01-28-flux-2-klein-9b-workers-ai/)。
- **【官方事实】上述发布记录列出**必填 `prompt`，可选 `guidance`、`seed`、`width`、`height`；宽高各 256–1920，默认 1024×768。dev 可带 `steps`；klein 4B／9B 固定 4 步，不允许调步数。当前模型页的外层原始 schema 仅给出 `multipart` 包装，并不完整约束内部表单；发布记录是补充证据，不应伪装成更严格的现行字段 schema。来源：上述三份发布记录及 [9B 外层输入 schema](https://developers.cloudflare.com/workers-ai/models/flux-2-klein-9b/schema-input.json)。
- **【建议／推断】参考图引导的改色、换背景、风格融合适合作为独立 edits 能力候选；不等于任意 OpenAI mask／透明蒙版编辑兼容。** 此次资料未确认以上模型接收 `mask`、承诺像素级保留未编辑区、支持透明 PNG、保证文字完全正确或角色始终一致。未被确认的字段应拒绝，不能默默忽略后宣称兼容。

### 2.3 另外一套 ID：第三方统一目录不是 `@cf` 托管模型

**【官方事实】当前官方统一目录还列出以下 BFL ID（没有 `@cf/` 前缀），不能因为名字更新就替换前述 Workers AI 模型。** 这些是不同条目／提供商路由；以下仅确认目录存在，未确认实时可用性。原始对象的 `banner:null` 不是与 `deprecated:false` 等价的弃用状态保证。

| 精确 ID | 目录任务／区别 | 官方目录原始对象 |
| --- | --- | --- |
| `black-forest-labs/flux-1-kontext-max` | 图片生成／编辑 | [源文件](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/catalog-models/black-forest-labs-flux-1-kontext-max.json) |
| `black-forest-labs/flux-1-kontext-pro` | 图片生成／编辑 | [源文件](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/catalog-models/black-forest-labs-flux-1-kontext-pro.json) |
| `black-forest-labs/flux-2-flex` | 图片生成／编辑 | [源文件](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/catalog-models/black-forest-labs-flux-2-flex.json) |
| `black-forest-labs/flux-2-max` | 图片生成／编辑 | [源文件](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/catalog-models/black-forest-labs-flux-2-max.json) |
| `black-forest-labs/flux-2-pro-preview` | 图片生成／编辑；ID 明确带 preview | [源文件](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/catalog-models/black-forest-labs-flux-2-pro-preview.json) |
| `black-forest-labs/flux-3-image-klein` | 图片生成／编辑／多参考图 | [源文件](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/catalog-models/black-forest-labs-flux-3-image-klein.json) |
| `black-forest-labs/flux-3-video` | Text-to-Video，不能当静态生图后端 | [源文件](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/catalog-models/black-forest-labs-flux-3-video.json) |
| `black-forest-labs/flux-video-upscale` | 视频处理，不能当静态生图后端 | [源文件](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/catalog-models/black-forest-labs-flux-video-upscale.json) |

**【官方事实】例如 `black-forest-labs/flux-3-image-klein` 的目录示例**使用不带 `@cf/` 的 binding ID；REST 示例则为账号 `/ai/run` 加 JSON `{model,input}`，而不是前述 `/ai/run/{@cf模型ID}` multipart。其输入 schema 为 JSON，`images` 是最多 10 项的 URI 数组，输出 `image` 也是 URI；对象标记 `supports_async:false`、`zdr:false`，并有自己的美元定价。**不能把本报告后文针对四个托管模型的 Base64、512 参考图边界、Neurons 表或零留存标签套给它。** 来源：[FLUX 3 Image Klein 官方目录对象及调用示例](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/catalog-models/black-forest-labs-flux-3-image-klein.json)。

**【建议】本项目若以后要接这条统一目录／第三方路由，应另做 endpoint、凭据／账单、URL 输出取回与安全评审。** 本次主要接入建议仍以四个 `@cf/black-forest-labs/...` 模型为界，不暗中实现第三方图片 URL 抓取。

## 3. 调用方式与传输形状

以下仅是协议说明，不是新增实现，也没有执行过这些示例。

### 3.1 Workers AI binding：同一 `run()`，两种输入

**【官方事实】绑定以 Wrangler 的 `[ai] binding = "AI"` 配置，通过 `env.AI.run(modelId, inputs)` 调用。** 绑定不是第三方 URL／API Key 配置方式。来源：[Workers AI bindings](https://developers.cloudflare.com/workers-ai/configuration/bindings/)。

schnell 的文档化最小输入是普通对象，默认结果包含 Base64 `image`，不是可直接当图片发送的对象：

```js
const result = await env.AI.run('@cf/black-forest-labs/flux-1-schnell', {
  prompt: 'An editorial illustration of a mountain observatory',
  steps: 4,
});
// result.image: Base64 字符串；并非 OpenAI data[0].b64_json。
```

来源：[schnell 模型页](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/)。

FLUX.2 要先生成带 boundary 的 multipart body，再传 `multipart:{body,contentType}`。这个 `ReadableStream` 是**请求体**，不表示输出是渐进图片流：

```js
const form = new FormData();
form.append('prompt', 'Change the background of image 0 to a quiet studio');
form.append('width', '1024');
form.append('height', '1024');
// 纯文生图时不添加 input_image_0。
// 编辑时：form.append('input_image_0', validatedImageBlob, 'reference.png');
const encoded = new Response(form);
const result = await env.AI.run('@cf/black-forest-labs/flux-2-klein-9b', {
  multipart: {
    body: encoded.body,
    contentType: encoded.headers.get('content-type'),
  },
});
// result.image: Base64 字符串。
```

该形状见 [9B 官方绑定示例](https://developers.cloudflare.com/changelog/post/2026-01-28-flux-2-klein-9b-workers-ai/)；4B 与 dev 同类。**不能丢掉 `Content-Type` 的 boundary，也不能把 ReadableStream JSON.stringify 后提交。**

### 3.2 REST：账号 endpoint + Bearer token

**【官方事实】REST endpoint 是 `POST https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/run/{MODEL_ID}`**，凭据为 Cloudflare API token，不是本项目客户端网关密钥。手工创建 token 时，官方 REST 入门要求 Workers AI Read 与 Edit 权限。来源：[REST 入门](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)。

- schnell：JSON 请求体 `{ "prompt": "...", "steps": 4 }`，使用 `Content-Type: application/json`。模型页有其 REST URL 示例；字段以 [原始 schema](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/schema-input.json) 为准。
- FLUX.2：HTTP multipart/form-data；即便纯文生图，也不能当普通 JSON 模型处理。参考图用文件 part，不是任意 URL，也不是把 data URI 塞进文件字段。来源：[dev 的 REST 说明](https://developers.cloudflare.com/changelog/post/2025-11-25-flux-2-dev-workers-ai/)。

```bash
# 仅展示请求格式；本调研未执行。
curl "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-2-klein-4b" \
  -H "Authorization: Bearer ${CF_WORKERS_AI_TOKEN}" \
  -F 'prompt=A clean product photograph on a white table' \
  -F 'width=1024' -F 'height=1024'
# 编辑候选：额外添加 -F 'input_image_0=@reference.png'
# 让 curl 自己生成 boundary，不手写一个缺少 boundary 的 Content-Type。
```

来源：[4B 官方 REST 示例](https://developers.cloudflare.com/changelog/post/2026-01-15-flux-2-klein-4b-workers-ai/)。

### 3.3 输出：Base64、REST envelope、二进制和可选 raw response

**本节限定 2.1 中四个 `@cf/` 托管模型，不覆盖 2.3 的第三方目录条目。**

| 层次 | 已核实的形状 | 不应混淆的内容 |
| --- | --- | --- |
| 默认 binding 模型结果 | `{ image: "<Base64>" }` | 不是 OpenAI `{created,data:[{b64_json}]}`；不是图片 URL。 |
| 默认 REST 的 JSON 路径 | 通用 API 使用 `{result: ..., success, errors, messages}`，图片字段对应模型结果里的 `image` | `result.image` 是依通用 envelope 与模型 schema 得出的适配预期；此次未实测每个模型的完整响应。 |
| 应用自行返回图片 | 应用可 Base64 解码，再构造 `Response(bytes,{headers:{'Content-Type':...}})` | 这是应用转换，不代表 AI.run 默认就返回图片字节流。 |
| binding 的 `returnRawResponse:true` | 官方 workerd 源码存在该选项：返回原始 HTTP `Response`，且在自动抛错／JSON 解析之前返回 | 不是 `response_format`，不会自动把 JSON/Base64 转成 PNG；调用方必须自行检查状态、Content-Type、大小和错误体。 |

来源：[schnell 两种应用返回示例](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/)、[9B 输出 schema](https://developers.cloudflare.com/workers-ai/models/flux-2-klein-9b/schema-output.json)、[通用 REST envelope](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)、[官方 workerd `ai-api.ts`](https://github.com/cloudflare/workerd/blob/main/src/cloudflare/internal/ai-api.ts)。源码是核验时的 `main`，**不代表本项目部署的运行时版本已验证支持**。

**【官方事实／边界】schnell 的官方应用示例以 `image/jpeg` 返回解码数据。FLUX.2 输出 schema 仅说 Base64，没有在该 schema 中保证 MIME。** 此次没有找到以上模型支持 `response_format=url/b64_json`、`output_format=png/jpeg/webp`、SSE 渐进图片、异步任务 ID／轮询的明确契约。通用 binding 文档的文本流式示例不能当作 FLUX 图片流式支持证明。来源：[schnell](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/)、[FLUX.2 输出 schema](https://developers.cloudflare.com/workers-ai/models/flux-2-klein-9b/schema-output.json)、[bindings](https://developers.cloudflare.com/workers-ai/configuration/bindings/)。

**【建议】当前 PNG-only 公共契约应保持不变，未来 FLUX 采用显式图片结果归一化模块，而不是修改 MIME 冒充 PNG：**

1. 区分 JSON `image` Base64 与真正二进制响应；分别做限量读取／严格 Base64 解码，校验真实 PNG／JPEG 魔数、尺寸及 MIME 一致性，拒绝未知格式和错误 JSON。
2. 已是有效 PNG，按现有 `created + data[0].b64_json` 形状返回；实际 JPEG 则先经**明确配置、带字节／像素／CPU／内存上限的解码及 PNG 重编码器**，验证得到真实 PNG 后再封装。Base64 重编码、改扩展名或改 Content-Type 都不是图片转码。
3. 优先考虑独立、可 mock 的本地 JS／WASM 转码模块，先验证 Workers 运行时兼容性与 128 MB isolate 内存；**本次未实现或验证该模块**。如后来改用远端图片处理服务，必须额外评审隐私、费用、调用计数和请求次数，不能仍宣称“整个流程零 HTTP”。
4. **未配置可靠的 PNG 产出／转换链时，不启用该 FLUX 图片 transport，并在提交前拒绝（HTTP=0、AI.run=0）。** 提交后才发现不支持或坏图则报去敏错误，保留实际提交计数，不自动重试、回退或再次花钱生成。
5. 如业务确需原生 JPEG／其他格式，应另开显式协商的版本／契约，不能静默改变当前 generations 和 edits 的 PNG Base64 承诺。

以上是设计决策建议，不是已经存在的格式转换能力。

## 4. 计费、子请求、额度与超时

### 4.1 推理账单不是本项目 token 计数

**【官方事实】Workers AI 后端按 Neurons 记账。公开标准价是每 1,000 Neurons USD 0.011，每天有 10,000 Neurons 免费分配；Free 超出需升级，Paid 的超额计费，00:00 UTC 重置（北京时间 08:00）。** 该通用规则不能证明具体账号／模型免费可用。官方也支持经配置的 AI Gateway prepaid credits 路径，不能把它与本项目直接 binding 配置混为一谈。来源：[当前 Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)。

| 模型 | 当前官方美元口径 | Neurons 口径 |
| --- | --- | --- |
| schnell | 每个 512×512 tile `$0.0000528`，另每 step `$0.0001056` | 每 tile `4.80`，每 step `9.60` |
| dev | 每个输入 512×512 tile **每 step** `$0.00021`；输出 tile **每 step** `$0.00041` | 输入 `18.75`；输出 `37.50`，均是每 tile 每 step |
| klein 4B | 输入 512×512 tile `$0.000059`；输出 tile `$0.000287` | 输入 `5.37`；输出 `26.05`；表中不是每 step 计价 |
| klein 9B | 首个 MP（表写 1024×1024）`$0.015`；后续每 MP `$0.002`；输入图片每 MP `$0.002` | 首个 MP `1363.64`；后续／输入每 MP `181.82` |

来源：[定价表 Image model pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/#image-model-pricing)。美元列与 Neurons 列可能有显示取整；不要自行“修正”官方数字，也不要将这些不同单位压成统一“每张多少钱”。**本调研不推算任意非整 tile／非整 MP 的计费舍入规则或可免费生成张数。**

**【官方事实】本地 Wrangler 调用 Workers AI 也会访问真实账号、计入用量和限额。** 因此模型探测不是免费的纯本地测试。来源：[Wrangler Workers AI 配置说明](https://developers.cloudflare.com/workers/wrangler/configuration/#workers-ai)、[Workers AI limits](https://developers.cloudflare.com/workers-ai/platform/limits/)。

### 4.2 三种计数必须分清

1. **【代码现状】本项目诊断计数**记录应用提交的上游 HTTP fetch 和 AI.run 次数，不是 Cloudflare 的平台计费计数，也不含所有 KV/D1 等调用。
2. **【官方事实】Workers 平台 subrequests**覆盖 Fetch API 与 Cloudflare 服务调用；当前 Free 的外部请求上限是 50／invocation、内部服务 1,000，Paid 默认 10,000，可配置至 1,000 万。不要继续引用旧的“Paid 固定 1,000”结论。来源：[Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests)。
3. **【证据边界】没有找到这四个模型逐次 AI.run 的独立 subrequest 折算保证。** 官方 workerd 源码显示 AI.run 通过内部 fetcher 发送请求；这不足以证明“零 subrequest”，也不足以保证所有 SDK／gateway 组合恰好等于一个平台 subrequest。外部 REST fetch 则明确进入 Fetch API 的 subrequest 范畴。来源：[workerd AI binding 源码](https://github.com/cloudflare/workerd/blob/main/src/cloudflare/internal/ai-api.ts)、[平台定义](https://developers.cloudflare.com/workers/platform/limits/#subrequests)。

**【建议】项目可以准确承诺“本次显式 FLUX binding 调用了 1 次 AI.run、应用级上游 HTTP 调用 0 次”；不能由此宣传“平台免计数／免计费”。**

### 4.3 速率、内存、会话与 deadline

- **【官方事实】当前 Workers AI limits 给 Text-to-Image 的默认速率为 720 requests/min。** 此次读取的当前页没有给这四个 FLUX 单列更低速率；不能拿旧文章中的特定模型数值当当前承诺，也不表示能达到该吞吐或没有容量错误。来源：[当前 limits](https://developers.cloudflare.com/workers-ai/platform/limits/)。
- **【官方事实】Workers 的 HTTP invocation 在客户端保持连接时没有固定 wall-clock 硬上限；CPU 限额与等待网络的时间不同，isolate 内存是 128 MB。** 这不是 FLUX 服务端永不超时的保证。来源：[Workers limits：Duration／Memory／CPU](https://developers.cloudflare.com/workers/platform/limits/)。
- **【官方事实】Workers AI 错误表列出 timeout `3007`、aborted `3008`、额度不足 `3036`、容量不足 `3040`。** 本次没有找到 FLUX 每次调用的统一 60／90／120 秒服务端 deadline、队列等待上限或取消退款保证。来源：[错误表](https://developers.cloudflare.com/workers-ai/platform/errors/)。
- **【证据边界】未发现本组 FLUX HTTP 生图所需的持久 session、闲置会话 TTL、续期协议、WebSocket 会话收费或轮询结果保留期。** 不要借用 Browser Run、实时语音或其他 Cloudflare 产品的 session 数值。workerd 的旧 `sessionOptions` 是已标注 deprecated 的 SDK 选项，不是 FLUX 编辑历史会话。来源：[workerd AI options](https://github.com/cloudflare/workerd/blob/main/src/cloudflare/internal/ai-api.ts)。
- **【建议】未来适配器必须自定整体 deadline，覆盖推理和结果读取，向上游传取消信号，并把“可能已生成／已计费，未自动重试”写入失败语义。** 现有 HTTP 生图的 90 秒是网关策略，不是官方 FLUX 服务 SLA。

## 5. 行为、安全与运行限制

### 官方资料直接支持的边界

- 四个模型页目前都标记 **Cloudflare-hosted、Zero data retention**，并链接 BFL 条款；FLUX.2 另标记 Partner。该标签不能自动扩展为客户端、网关日志、R2、第三方观察系统也零留存。来源：[schnell](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/)、[dev](https://developers.cloudflare.com/workers-ai/models/flux-2-dev/)、[4B](https://developers.cloudflare.com/workers-ai/models/flux-2-klein-4b/)、[9B](https://developers.cloudflare.com/workers-ai/models/flux-2-klein-9b/)。
- API token、账号权限、余额／限额和临时容量都会影响实际调用，不能由公开目录替代验证。来源：[REST 权限要求](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)、[Workers AI 错误表](https://developers.cloudflare.com/workers-ai/platform/errors/)。
- 核验时 workerd 的流请求路径检测到 `gateway.id` 会报 “AI Gateway does not support ReadableStreams yet.”。因此 **不能直接承诺 FLUX.2 multipart binding 与 `gateway` 选项的组合可用**；这是公开源码观察，需按目标版本再核验，不是宣称所有 REST Gateway 路径均不支持 FLUX.2。来源：[官方源码 `#generateStreamFetch`](https://github.com/cloudflare/workerd/blob/main/src/cloudflare/internal/ai-api.ts)。

### 未来 FLUX 适配器应继承的防护（建议，不代表 FLUX 已实现）

- 图片、prompt、token 都按敏感数据处理；不在错误、日志、统计行中保存完整 Base64、multipart 或原始上游报错；失败信息去敏。
- 未来 FLUX 参考图入口应继承本版 HTTP edits 已有的**总请求大小、文件数量、单文件字节数、MIME／魔数、像素尺寸**校验，再叠加具体 FLUX 模型限制；不要为“方便”自动抓取用户任意 URL，以免新增 SSRF、重定向和私网访问面。当前实现见 [image-edits.js](../src/lib/image-edits.js)。
- 请求和响应分别设置大小上限。Base64 约为原字节的 4/3；JSON、解码和重编码可能同时持有多份数据。不要因 Worker 平台没有强制响应体上限就取消网关上限；也不要把现有 64 KiB 生图 JSON 入站限制直接拿来接图片文件。
- 生产前完成 BFL／Cloudflare 条款、用户图片权利、人像隐私、商标及不当内容规则的单独审查。不把“模型能生成”当作合法或安全保证，也不声称本调研验证了内容审核器或商业授权细节。
- 不默认缓存私人参考图或生成结果；如以后引入对象存储 URL，另设计访问控制、有效期和清理，不暗中将 Base64 契约替换成公开 URL。
- 固定模型／seed 不应承诺跨版本像素一致；延迟、中文文字渲染、角色一致性和品牌可用性都需要获授权后的样例验收，不能照搬“实时”宣传为网关 SLA。

## 6. 与本版已实现 HTTP 生图／edits 的对照

### 6.1 本版实现快照

**【代码现状】`/v1/images/edits` 已在本版实现，不是后续预案。** 它接受总计 **8 MiB（8,388,608 字节）的 multipart 请求**，要求显式指定已配置的兼容 HTTP 图片模型，上传一张 PNG／JPEG／WebP 原图及可选的同尺寸 alpha PNG mask；校验后共用单次提交路径，最多发送一次兼容 HTTP 请求，结果归一到单张 PNG Base64 契约。这里的“归一”是检查并筛选上游返回的真实 PNG Base64、构造统一响应，**不是将任意 JPEG／WebP 输出自动转码为 PNG**。该路径没有调用 FLUX，也不使用 Workers AI 原生绑定。

| 文件（仓库内相对链接） | 本版已实现的行为 |
| --- | --- |
| [public-endpoints.js](../src/lib/public-endpoints.js)、[http.js](../src/lib/http.js) | 注册 POST `/v1/images/generations`／`/images/generations` 与 `/v1/images/edits`／`/images/edits`。generations JSON 上限为 64 KiB；edits 的整个 multipart 请求上限为 8 MiB，不是仅计算文件净大小。 |
| [routes/openai.js](../src/routes/openai.js) | 完成网关鉴权及限流；edits 走独立 multipart 读取，再进入共用的 `handleImageRequest`，不走聊天／视觉回退链。 |
| [image-edits.js](../src/lib/image-edits.js) | 接受一张 PNG／JPEG／WebP 原图、可选同尺寸 alpha PNG mask；校验总大小、分段、文件头／MIME、文件大小及尺寸。该 mask 契约属于显式配置的兼容 HTTP 上游，不证明 FLUX 支持 mask。 |
| [image-generation.js](../src/lib/image-generation.js) | generations／edits 共用 GPT Image 风格 HTTP 的单次提交路径，排除 Workers AI、Gemini native 及不兼容协议。edits 必须明确指定已配置模型，不能省略或用 auto；校验通过后只提交一次，不在失败时重试或回退。支持 `n=1`、同步、PNG、`b64_json` 等本版参数；响应必须是单张带 PNG 魔数的 Base64 图片；整体 deadline 默认 90 秒，响应上限 8 MiB。 |
| [providers.js](../src/lib/providers.js)、[workers-ai.js](../src/lib/workers-ai.js) | 已有的原生 Workers AI 接入用于 chat／embedding，包含 AI.run 计数与取消／deadline；不是图片 transport，不能据此宣称 FLUX 已接入。 |
| [caps.js](../src/lib/caps.js) | `flux` 等名字可启发式识别为 `kind=image`；这是元数据猜测，不是图片传输协议保证。 |
| [gateway-traffic.js](../src/lib/gateway-traffic.js) | 由网关生成 HTTP calls、AI runs、skipped candidates 诊断头，按实际提交位置记录；这些不是平台账单。 |
| [image-generation.mjs](../test/image-generation.mjs)、[image-edits.mjs](../test/image-edits.mjs)、[image-edits-runtime.mjs](../test/image-edits-runtime.mjs) | 分别覆盖 HTTP 图片生成、edits 参数／文件与单次提交行为、本地 workerd multipart 通路；不能当成 FLUX 测试通过的证据。 |

**【主任务报告的验证范围】主任务已用本地 workerd 对合成 HTTP 上游完成 multipart 通路测试；这里只记录其报告，不冒称本研究亲自运行。它验证的是本版 HTTP edits 传输，不是 FLUX 调用、实时模型可用性、真实账号权限、FLUX 输出编码或付费账单。** 测试来源见 [image-edits-runtime.mjs](../test/image-edits-runtime.mjs)。

### 6.2 现有边界与仅限未来 FLUX 的建议

| 工作项 | 当前状态／边界 |
| --- | --- |
| 本版 HTTP generations | 已实现 GPT Image 风格 HTTP 单次生成、PNG Base64 输出；不因未来 FLUX 而放宽现有上游检查。 |
| 本版独立 HTTP edits | 已实现 8 MiB multipart、一张 PNG／JPEG／WebP 原图＋可选同尺寸 alpha PNG mask、显式已配置兼容 HTTP 图片模型、一次提交、PNG Base64 输出；无 FLUX／原生 Workers AI。 |
| 未来显式 FLUX transport | **尚未实现。** 如以后获准接入，应单独建模任务和具体模型族；schnell JSON 与 FLUX.2 multipart 分开；显式 opt-in，不作为 auto 的隐式补位，不复用聊天 payload，不把现有 mask 无声丢弃后送给不支持 mask 的 FLUX。 |

**【仅针对未来 FLUX 的建议】最小 capability 不应只有 `kind=image`。** 至少区分 `text_to_image`／`image_edit`、binding／REST、接受的输入文件数、mask 支持、参数白名单和结果编码。未来 FLUX 的 JPEG／二进制输出若要进入现有 PNG-only 契约，应采用第 3.3 节的显式格式验证及真实 PNG 转码方案；没有可靠转换链就不启用，不能改 MIME 冒充 PNG或自动再次生成。可用现有配置扩展或独立适配器表达，但本调研不规定未经实现评审的字段名。

### 6.3 当前诊断计数与未来 FLUX 的验收口径

**【代码现状】本版 HTTP generations／edits 的成功提交计为 HTTP=1、AI.run=0；提交前本地拒绝为 HTTP=0、AI.run=0。** 下面仅 FLUX 行属于未来适配器建议，不代表 FLUX 已实现。现有依据为 [gateway-traffic.js](../src/lib/gateway-traffic.js) 与 [image-generation.js](../src/lib/image-generation.js)。

| 场景 | `X-Gateway-Upstream-HTTP-Calls` | `X-Gateway-Workers-AI-Runs` | 说明 |
| --- | ---: | ---: | --- |
| 本版 HTTP 生图或 edits 提交一次 | 1 | 0 | 即使后来上游超时、拒绝或返回坏图，已经提交的调用也不抹掉。 |
| 本版参数无效、图片／mask 不合规、模型不兼容或提交前取消 | 0 | 0 | 本地拒绝，不进行付费探测或换模型补位。 |
| 未来 FLUX binding 调用一次 | 0 | 1 | 在调用 AI.run 前记录；内部 fetcher 不再算一次本项目 HTTP 调用。 |
| 未来 FLUX REST fetch 一次 | 1 | 0 | 不能因远端服务名字叫 Workers AI 就把 REST fetch 记成 AI.run。 |
| 未来 FLUX 缺少绑定或所需 PNG 转换链，提交前拒绝 | 0 | 0 | 不先花钱生成，再发现当前契约不能返回。 |
| 提交后超时／取消 | 保留已发次数 | 保留已发次数 | 不自动重试；失败不等于未受理／未计费。 |

`X-Gateway-Skipped-Candidates` 只在真实候选被筛掉时按项目既有策略记，不能把“没发请求”统统算一个 skipped；不要由 attempts 数组反推真实提交次数。成功／失败都应让公共包装层写入这些头，忽略上游同名头；保留跨域 expose。`X-Gateway-Attempts` 也不能取代 HTTP／AI 两个独立计数。来源：[gateway-traffic.js](../src/lib/gateway-traffic.js)、[proxy.js](../src/lib/proxy.js)。

## 7. 具体用途、取舍与下一步

**【建议／推断】适合本项目的用途：**

- **schnell：**低成本的文章封面、聊天附件配图、功能原型占位图；适用于不需要输入参考图、允许人工选片的任务。依据是文生图 schema 和公开计价，不代表已测质量／延迟。
- **klein 4B：**需要快速迭代的营销构图草稿、风格预览和小尺寸参考图改图候选；官方定位为固定 4 步、速度导向。上线前仍需样例验证。
- **klein 9B：**更重视构图／参考图一致性的产品展示与内容素材候选；官方发布称相较 4B 提升质量，但不能转化为本项目已经测得的效果结论。
- **dev：**愿意接受较慢生成、按步数控制质量／成本的高细节候选图，以及多参考图组合实验。避免作为交互聊天失败时的隐藏补救。

上述依据分别见 [schnell schema](https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/schema-input.json)、[4B 发布](https://developers.cloudflare.com/changelog/post/2026-01-15-flux-2-klein-4b-workers-ai/)、[9B 发布](https://developers.cloudflare.com/changelog/post/2026-01-28-flux-2-klein-9b-workers-ai/)、[dev 发布](https://developers.cloudflare.com/changelog/post/2025-11-25-flux-2-dev-workers-ai/)。

**【建议】不适合承诺：**确定性制图／工程图、必须字字准确的中文海报、医疗／证件真实性、精确 mask 修补、跨轮次无状态自动记住人物、保证生成透明素材、零成本兜底或账号级实时可用性。

### 获授权后的接入前清单（本次均未执行）

1. 明确业务是否真的需要 FLUX，选择一个模型和一种 transport，显式开启；确认目标账号授权、条款、预算、容量，不因目录存在就启用。
2. 先用无网络 mock 完成 JSON／multipart 形状、boundary、错误去敏、返回 MIME、大小上限与计数测试；验证失败后零自动二次提交。
3. 单独核实 schnell 的 `seed` 示例冲突、FLUX.2 输入图 512 边界、各模型实际输出 MIME、raw Response 和 multipart+gateway 的目标运行时支持。
4. 若未来批准少量真实调用，记录实际 Content-Type／envelope、耗时、尺寸、Neurons／账单结果；不要在自动模型发现、健康检查或 CI 里悄悄生图。
5. 决定公共图片接口是否仍坚持 PNG；若是，必须显式解决编码兼容而不是伪造格式。把 HTTP edits 的验收与 FLUX 的验收分开。

**本次最终状态：仅形成上述资料与设计建议；没有证明在线可用，没有验证账号权限，没有运行付费推理，没有实现 FLUX 或修改其他文件。**
