# 模型接入与可选网关

[English](models.en.md) · [配置说明](configuration.md)

CanvasWeave 将**连接、模型档案、用途选择**分开管理。连接保存服务端凭据和地址；档案声明准确型号、API 形式和能力；用途选择使用公开的档案编号，已有运行保留提交时的模型快照。

## 在页面连接模型

打开导航或工作空间菜单中的「模型设置」→「添加模型连接」，填写服务类型、地址、密钥和账号已开通的对话或图片型号，点击「保存并使用此连接」。默认先展示对话与图片生成；独立看图、图片修改和接口选项在高级设置中。能力需要按实际型号声明，单次看图和参考图数量也应按供应商限制填写。

保存不会自动调用模型或付费测试。密钥仅在本次表单提交中传给本机服务端，成功后从表单清除，不写浏览器本地存储，不从 API 回显。连接保存到 Agent 检查点数据库旁的 `model-connections.local.json`，默认单进程使用。该文件及临时写入文件已被 Git 忽略；它是本地明文凭据文件，备份和机器访问权限应按凭据文件管理。

新增连接与管理员配置合并，不覆盖 `.env`、已有档案或历史快照。保存用途选择采用版本检查，冲突时先对照最新配置。管理员也可继续使用下面的环境变量和档案文件方式。

高级表单会按直连服务筛选接口；网关仍可选择全部现有适配器。开启图片理解或参考图时，需要填写实际型号允许的数量，表单的 20/100 上限是本地配置边界，不是供应商能力承诺。仅做单张底图修改、不传额外参考图时，底图数量固定为 1。未填写相应模型 ID 的字段不参与提交；图片网关还需要明确确认单次提交策略。保存之前的提示和选项调整不会发起模型测试。

保存图片连接前，会先用不含密钥的请求读取后端现有型号规则。已识别型号会提示更具体的参考图上限，超限时先修正再注册；未知企业端点和网关不根据名称猜测能力。这一步不调用供应商，也不修改模型用途选择。

## 选择接入方式

| 方式 | 配置 | 适用情况 |
| --- | --- | --- |
| 原有火山引擎 | 原来的四个环境字段 | 保持现有企业 Endpoint 可用 |
| OpenAI 直连 | `agent/model-profiles.openai.example.json`，一个 OpenAI Key | 同一连接分别配置对话、视觉和生图型号 |
| Gemini 直连 | `agent/model-profiles.gemini.example.json`，一个 Gemini Key | 原生对话、看图和 Interactions 图片请求 |
| 混合厂商 | `agent/model-profiles.example.json` | 对话、视觉、生图独立连接 |
| 可选模型网关 | `agent/model-profiles.gateway.example.json` | 外部管理、路由和用量记录 |

示例全部使用占位型号，**不代表账号已开通，也不代表真机验证过**。请按自己账号的实际模型修改能力、尺寸和参考图数量。示例数字是保守的示范值，不是自动探测结果。地址兼容 OpenAI，不代表图片修改、参考图、视觉和工具调用都兼容。

### 单密钥配置

1. `agent/.env` 不存在时，从 `agent/.env.example` 复制创建。
2. 新建 `agent/config/`，将选中的示例复制为 `agent/config/model-profiles.json`。
3. 替换所有 `YOUR_ENABLED_…_MODEL_ID`，按模型文档核对能力和限制。
4. 在 `agent/.env` 中设置：

```dotenv
MODEL_PROFILES_FILE=config/model-profiles.json
OPENAI_API_KEY=你自己的密钥
# 使用 Gemini 示例时，改填 GEMINI_API_KEY。
```

5. 重启 Agent，打开导航或工作空间菜单中的“模型设置”，分别选择用途并保存。

新视觉档案需要声明 `maxInputImages`。可用 `maxImageBytes`、`maxPixels` 设置更严格的输入预算；应用始终限制单张图片不超过 25 MiB 和 3000 万像素。这是本地传输上限，不代表厂商能力保证。缺少视觉数量策略时，会在传图前阻止调用。

`agent/config/` 和真实环境文件已被 Git 忽略。不要把密钥填进标签、编号、型号或 URL。URL 禁止密码、查询参数和片段。源码启动时相对档案路径以 `agent/` 为基准，容器内以 `/app/` 为基准。

Docker 启动前也要创建 `agent/.env`，仅使用本地功能时可保留空密钥。Compose 只读挂载该文件为 `/app/models.env`，配置目录为 `/app/config/`。Agent 只从模型文件读取白名单字段及档案引用的密钥变量，不导入其中的服务地址、内部令牌。固定白名单中的旧火山字段也保留 shell/Compose 值透传；没有定义的项不会注入空值覆盖挂载文件。Compose 的 `--env-file agent/.env` 单独用于 `INTERNAL_TOKEN` 等插值；API 和 Agent 的令牌必须一致。

旧配置可以保持 `MODEL_PROFILES_FILE` 为空，继续使用 `VOLCENGINE_API_KEY` / `ARK_API_KEY`、`DEMO_TEXT_MODEL`、`IMAGE_MODEL`、`ARK_BASE_URL`。企业 Endpoint 按原值调用，未知 Endpoint 不根据名字猜测能力上限。

## 四个用途

| 用途 | 要求 | 作用 |
| --- | --- | --- |
| 对话与规划 | 工具调用 | 理解需求并安排执行 |
| 看图与审阅 | 视觉 | 读取图片像素、记录观察并核对结果 |
| 图片生成 | 生图 | 按文字或参考图生成图片 |
| 图片修改 | 修改 | 根据明确选中的版本生成候选图 |

看图可以跟随对话，但该档案必须声明视觉能力；修改可以跟随生图，但必须声明修改能力。“暂不使用”是明确关闭该用途：需要它的任务会在发出模型请求前被拒绝。上传、直接替换、排版、网格合图和导出不需要模型。

主模型没有视觉能力时，可以单独配置视觉模型。主模型自身看图时，也在同一次调用中记录视觉证据，不增加一次模型调用；历史消息复用已保存观察，明确的新看图操作才重新检查。图片像素交给视觉模型，主模型接收持久保存的文字观察；记录包含任务快照、档案和图片指纹。观察缺失或失败仍显示未核验。已传图不代表模型采用了每个细节，也不证明结果准确。

### API 形式

| `apiFlavor` | 用途 |
| --- | --- |
| `chat_completions` | Chat Completions 对话、工具与视觉 |
| `responses` | Responses 对话与视觉 |
| `ark_images` | 原有火山图片生成和修改 |
| `openai_images` | JSON 文生图，multipart 参考/修改；传递原图字节 |
| `gemini_generate_content` | 原生 Gemini 对话、视觉，以及接受此 API 的图片模型 |
| `gemini_interactions` | 原生 Gemini 图片请求，设置 `store:false` |

目前 `gemini_interactions` 仅用于图片，不是 Interactions 对话客户端。本版没有开放蒙版局部重绘。Gemini 任意非正方形像素尺寸会明确拒绝，不会偷偷换算为近似尺寸。协议通过合成测试覆盖，实际账号仍需自行确认。

### 参考图格式与校验

预检和正式执行会读取选中图片的实际字节，使用同一套格式、大小、像素和模型档案限制校验。普通 PNG、JPEG 和 WebP 保留原字节；部分手机 JPG 含 MPO 多图数据，系统会取主帧、按 EXIF 转正并生成无损 PNG 兼容副本，原文件保留。不会自动缩图、删除引用或退回纯文生图来消除错误。

兼容副本在本地保存，`metadata.preparedFrom` 记录原资产、原始哈希和转换规则。生成结果的 `referenceAssets` 指向所选原图，`referencePreparations` 记录原图与实际提交副本的对应关系，`modelReceipt.referenceHashes` 则对应发送给服务商的实际图片字节。无法读取、解码或超限的图片会在提交前失败；未读到图片字节时不会宣称就绪。

## 能力检查

“检查配置”不调用模型，只验证注册配置、密钥是否存在和所需能力声明；不能证明网络、额度、图片质量或所有参数都可用。

“真实调用测试”会先说明潜在费用和上限，并使用合成素材：

| 检查 | 应用最多调用次数 | 通过依据 |
| --- | --- | --- |
| 工具调用 | 2 | 实际完成工具请求和结果往返 |
| 图片理解 | 1 | 实际传图并获得文字观察 |
| 图片生成 | 1 | 返回可解码的图片 |
| 参考图输入 | 1 | 传入两张合成参考图并收到图片 |
| 图片修改 | 1 | 传入合成原图并收到图片 |

检查通过不能证明语义质量；页面打开、保存、启动时都不会自动测试。测试记录先落本地，再发请求。响应丢失会显示待核实，系统不自动重放。刷新记录核对原请求后，再决定是否新测。次数是应用发出的次数，网关或厂商内部调用和计费要查看对应记录。

## 已有任务保留原模型

任务入队时由服务端捕获模型快照，子任务、重试和恢复继承原快照。修改默认只影响新任务，不会重生已接受的图，也不会把进行中的任务悄悄切到另一厂商。原连接变化或删除时明确报错。旧队列中没有快照的付费任务，需要明确创建新任务。

更新下游结果时会预览并再次核对模型选择；设置变化后需要重新读取范围。模型变化只影响相应用途的付费缓存，显式选中的旧版本仍可复用。

图片来源详情区分请求厂商/型号、响应报告型号、按发送顺序排列的图片字节指纹、原始提示词和实际提示词。响应未报告的型号保持未知。网关记录只能证明发给网关，后续路由需要网关日志。应用回执是运行记录，不是对厂商内部实现的独立密码学证明。

## 可选 Bifrost 网关

外部服务固定为 [Bifrost HTTP v2.8.0](https://github.com/maximhq/bifrost/releases/tag/transports%2Fv2.8.0)，提交 `310ffd6e4a27231083399c5f206b5ef8265f95e4`。默认仍是三个应用服务，本地 SQLite 和文件；此示例不要求 PostgreSQL 或 Redis。Bifrost 自有 Apache-2.0 许可，本项目非商业许可保持不变。

1. 将 `api/deploy/bifrost.example.json` 复制为已忽略的 `api/deploy/bifrost.local.json`，替换供应商和虚拟密钥白名单中的两处型号占位值。
2. 创建已忽略的 `api/deploy/bifrost.env.local`：

```dotenv
OPENAI_API_KEY=上游供应商密钥
CANVASWEAVE_GATEWAY_KEY=自己生成的受限应用密钥
BIFROST_ADMIN_PASSWORD=高强度管理密码
BIFROST_ENCRYPTION_KEY=持久保存的随机加密口令
```

3. 将加密口令与备份一起妥善保存。示例启用推理鉴权，应用虚拟密钥与管理登录分开；应用不能使用管理密码。上游密钥由网关保管。
4. 将网关档案示例复制为 `agent/config/model-profiles.json`，在 `agent/.env` 配置相同的应用虚拟密钥 `GATEWAY_API_KEY` 和 `MODEL_MANAGER_URL=http://127.0.0.1:8088`。Compose 内请求地址为 `http://model-gateway:8080/openai`；源码启动的 Agent 改为 `http://127.0.0.1:8088/openai`。示例路由型号为 `openai/YOUR_ENABLED_…_MODEL_ID`。
5. 显式启动：

```sh
docker compose --env-file agent/.env -f api/deploy/compose.yaml -f api/deploy/compose.models.yaml --profile models up --build -d
```

示例上游超时为 600 秒，覆盖图片适配器的 480 秒请求期限，应用代理允许 1800 秒。

管理端口只绑定本机 8088，配置和用量元数据用独立本地卷。示例关闭内容日志和原始请求存储。配置文件在启动时具有优先权，管理页面的修改可能在下次启动时被文件覆盖。

### 单次提交要求

付费图片调用应保持**单个上游、单个密钥、零重试、无后备路由、无语义缓存、无自动换模型**。[Bifrost 即使重试为零也可能轮换密钥](https://docs.getbifrost.ai/features/retries-and-fallbacks)，所以多密钥池仅设零重试仍不够。改动网关后要重新核对。

档案示例默认 `gateway.singleSubmission:false`，会阻止付费图片任务。请先在自己的部署验证固定版本网关的生图、multipart 参考/修改字节、型号路由和单次请求行为，再改为 `true` 并重启 Agent。该标记是**管理员声明，不是自动审计结论**。示例 JSON 已按固定版本上游 Schema 静态校验；本次 Windows 实施环境没有 Docker，不声称完成真实 Bifrost 容器联调。

[LiteLLM](https://docs.litellm.ai/docs/) 和 [New API](https://github.com/QuantumNous/new-api) 也可作为外部替代，但必须提供选定的准确 API 形式并满足上述约束；各自的数据库、鉴权、密钥和许可义务需独立配置。它们没有被自动安装，也不能仅通过修改 base URL 就认定图片兼容。

## 常见问题

- **目录为空或连接不可用：**检查档案路径、编号和所引用密钥变量；修改文件后重启 Agent。
- **保存冲突：**当前选择会保留。刷新后对照最新值，明确确认再保存。
- **结果待核实：**先查原请求和厂商/网关日志，再决定是否新增调用。
- **旧任务拒绝切模型：**恢复原连接，或明确创建新任务。
- **参考数/尺寸被拒绝：**只在模型确实支持时调整管理员声明，对话能力不代表图片能力。

厂商资料：[OpenAI 图片 API](https://developers.openai.com/api/docs/guides/image-generation)、[Gemini 图片](https://aistudio.google.com/docs/image-generation)、[Gemini Interactions](https://aistudio.google.com/docs/interactions-overview)、[固定版本 Bifrost Schema](https://github.com/maximhq/bifrost/blob/310ffd6e4a27231083399c5f206b5ef8265f95e4/transports/config.schema.json)。
