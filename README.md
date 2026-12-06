![CanvasWeave：用对话表达想法，在画布上继续创作](docs/images/hero.svg)

<p align="center">
  <strong>对话驱动的 AI 图片创作与可视化工作台</strong><br>
  本地存储 · 素材理解 · 图片生成与修改 · 版本与来源 · 可接续的创作流程
</p>

<p align="center">
  中文 · <a href="README.en.md">English</a> · <a href="#快速启动">快速启动</a> · <a href="docs/usage.md">操作入门</a> · <a href="COMMERCIAL_LICENSE.md">商业授权</a>
</p>

> **个人非商业自用、学习与交流免费；商业用途须事先取得书面授权。** 详见 [LICENSE](LICENSE)。本项目是非商业许可的源码公开项目，不是允许自由商用的 MIT/Apache 开源项目。目前仍在开发迭代中。

## 中英文使用

界面支持简体中文和 English。首次打开按浏览器语言选择，之后可在页面顶部手动切换并记住选择。界面、画布操作和任务状态会即时更新；后续助手请求以所选语言为默认，也可在对话中明确要求其他语言。已有对话、项目名、素材和用户编辑的提示词保持原文，切换不会重置画布、草稿或正在执行的任务。公开版默认资源和[英文操作指南](docs/usage.en.md)、[英文配置说明](docs/configuration.en.md)、[英文 Agent 指南](docs/agent-guide.en.md)均已提供。

## 它能帮你做什么

你可以从一句描述开始，也可以上传 PPTX、DOCX、PDF 或图片，和助手讨论要做什么，再把结果放进画布中继续处理。

CanvasWeave 将对话、图片、处理步骤和历史版本放在同一个项目里。想改一处时，可以直接选中那张图；想自己搭建时，可以在节点后添加下一步。界面当前使用 **AI Media** 作为工作台标识。

![工作台中的对话、参考素材、修改版本、排版和导出](docs/images/workbench.png)

*当前应用的真实界面。截图采用项目自制的「山海来信」演示素材，生图与改图响应来自本机测试替身，用于说明交互流程，不代表模型生成效果；未使用客户材料。*

| 你想做的事 | 可以怎样操作 |
| --- | --- |
| 描述一个画面，或参考已有图片创作 | 对话说明要求，或添加「生成图片」 |
| 用资料制作配图 | 上传文档，读取相关文字和图片，再指定要引用的材料 |
| 只调整一张图 | 选图 →「AI 修改」→ 对比版本 → 选用 |
| 换成自己上传的图 | 选图 →「替换图片」，直接使用原文件 |
| 组合几张图 | 多选后选择「多图融合」或本地「拼成一张」 |
| 加标题与说明 | 使用本地「添加文字与排版」 |
| 看清结果依据 | 「查看来源」查看可核实的实际输入和执行提示词 |
| 自己接续流程 | 节点底部「在后面添加一步」，自动绑定输入并连线 |
| 换图后更新关联作品 | 「更新后续结果」，检查并选择更新范围 |
| 整理与交付 | 「一键整理」排开卡片，导出文件或 ZIP |
| 选择或切换模型 | 左侧栏底部或右上角「…」→「模型设置」，按用途选择并保存，新任务生效 |

## 先学会这三个操作

### 1. 说清目标，也可以先放入素材

新建项目，上传资料或直接输入需求。例如：

> 参考我上传的图片，先做两个不同方向。我选定后，再调整其中一张并加上标题。保留原图和旧版本。

题材、数量、比例和审美由你决定。文档被读取过，不代表其中所有图片都会自动作为生成参考；要核对某张结果用了什么，请查看该图的「来源」。

### 2. 点选图片，直接处理这一张

点击图片后，使用图片操作栏进行替换、AI 修改、查看版本或查看来源。同一节点输出多张图时，操作对应你选中的图片位置。

![选择已有素材替换某个图片位置，预览后再确认](docs/images/replace-image.png)

**替换图片**直接使用上传文件，不调用生图模型。**AI 修改**生成新版本，供你比较和选用；旧图会保留。本地排版与拼接也不调用图片模型。

### 3. 在当前节点后添加一步

点击节点底部的「在后面添加一步」，直接选择可接续操作，无需先学习高级流程或手动画线。

![从当前图片节点打开下一步操作目录，系统自动保留来源](docs/images/next-step.png)

只有一个适合的结果时自动关联；有多个输出、列表项或条件分支时，设置页会让你明确选择。先选中某张图片，再添加下一步，就使用那个图片位置。

- **只添加操作**：保存设置和连线，先把流程搭好。
- **添加并运行／生成**：前一步已有可复用结果时，执行新步骤。
- **更新后续结果**：换图后按确认的依赖范围更新，不自动重做全部作品。

完整说明见[画布操作入门](docs/usage.md)。

画布展示同一套完整工作流：素材解析、提示词、处理步骤和作品保留在一起，手动编排与对话使用相同项目状态。素材来源线用于解释输入，执行连线控制处理顺序；来源关系不会自动触发运行。

手动保存参数、修改输入或选用图片后，助手接续时会读取当前配置与相关变更。当前选用、历史执行和审阅状态分别记录；长内容及历史可按需读取。对话历史和上下文压缩继续使用原生 harness。

## 快速启动

### Docker Compose

安装 Docker 与 Compose 插件后，在仓库根目录运行：

```sh
# 首次启动先创建配置；已有文件不覆盖。PowerShell 对应命令见下文。
cp -n agent/.env.example agent/.env
docker compose -f api/deploy/compose.yaml up --build -d
```

打开 **[http://127.0.0.1:8080](http://127.0.0.1:8080)**。首次构建需要联网下载依赖。不配置模型也可以浏览工作台、上传资料、手动搭建，以及使用具备输入的本地处理操作。

要启用对话编排、生图和 AI 修改：

1. 复制 `agent/.env.example` 为 `agent/.env`，填写自己的密钥和已开通的模型／Endpoint ID。
2. 使用这份配置重新启动：

```sh
docker compose --env-file agent/.env -f api/deploy/compose.yaml up --build -d
```

PowerShell 可使用以下命令，仅在配置不存在时创建：

```powershell
if (-not (Test-Path -LiteralPath agent/.env)) {
    Copy-Item -LiteralPath agent/.env.example -Destination agent/.env -ErrorAction Stop
}
```

macOS/Linux 使用 `cp -n agent/.env.example agent/.env`；已有配置会保留。

```dotenv
VOLCENGINE_API_KEY=你的火山方舟密钥
DEMO_TEXT_MODEL=你已开通的文字模型或端点ID
IMAGE_MODEL=你已开通的图片模型或端点ID
ARK_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
```

已接入火山方舟／豆包、OpenAI 与 Gemini 的明确 API 形式，并可配置独立模型网关。SDK 接口相似不代表所有型号都具备相同能力；账号权限、模型能力、调用费用和可用区域以供应商为准。配置文件中的示例占位值必须替换。

公开发布包使用独立 Compose 项目名 `canvasweave`，与历史开发栈的数据卷隔离。同机已有服务占用 8080 时，设置 `WEB_PORT=8088` 等空闲端口；同时运行多份本项目时请用 `-p` 指定不同项目名。

停止服务：`docker compose -f api/deploy/compose.yaml down`。数据保存在本机 Docker 卷中；不要使用 `down -v`，除非你确实要删除这些数据。

### 从源码运行

需要 **Node.js 24+、Python 3.11+**。三个终端均从仓库根目录开始。

**终端一：API**

```sh
cd api
npm ci
npm run dev
```

**终端二：Agent（Windows PowerShell）**

```powershell
cd agent
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.lock
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env -ErrorAction Stop }
# 编辑 .env，填写自己的模型配置。
$env:AGENT_FONT_PATH = "C:/Windows/Fonts/msyh.ttc"
.\.venv\Scripts\python.exe -m uvicorn agent.main:app --host 127.0.0.1 --port 8001
```

macOS/Linux 使用 `.venv/bin/python`，配置复制命令换为 `cp -n .env.example .env`。中文排版需要可用的中文字体，通过 `AGENT_FONT_PATH` 指定；Docker 镜像已安装 Noto CJK。

**终端三：前端**

```sh
cd frontend
npm ci
npm run dev
```

打开 **[http://127.0.0.1:5173](http://127.0.0.1:5173)**。API 默认端口为 `8000`，Agent 为 `8001`。配置说明、字体、端口和模型排查见[配置指南](docs/configuration.md)。

## 数据与架构

![浏览器、API、Agent、模型服务和本地数据之间的关系](docs/images/architecture.svg)

| 目录 | 职责 | 技术 |
| --- | --- | --- |
| `frontend/` | 对话、画布、图片操作与运行记录 | React、TypeScript、Vite、FlowGram |
| `api/` | 任务、素材、画布版本、执行调度与资源 | Fastify、Node.js、SQLite、本地文件 |
| `agent/` | 资料解析、对话编排、工具执行与模型适配 | FastAPI、Deep Agents、LangGraph、Python |

无需外部数据库或对象存储。源码运行时，业务数据位于 `api/data/`，上传与生成文件位于 `api/data/files/`；对话断点和可编辑 Agent 资源位于 `agent/data/`。需要迁移或备份时，两边都要保存。

**本地存储不等于离线推理。** 使用模型功能时，相关文本和被选中的图片可能发送给配置的模型服务。模型密钥保留在后端，不应放入前端代码或提交到仓库。

## 当前范围与限制

- 项目仍在开发，主要面向个人和本地单实例使用。当前没有完整的多租户、账户权限及公网运营体系，不应直接当作公开 SaaS 部署。
- 画布管理图片与处理步骤，不是完整的矢量设计或任意图层编辑器。AI 修改会重绘，是否保持细节需要对照实际结果判断。
- PPTX、DOCX、PDF 的文字、内嵌图和页图提取受文件结构影响；扫描件不能保证直接得到可搜索正文，进一步理解可能需要视觉模型。
- 来源面板展示可核实的输入关系，不保证模型忠实复现。无法确认的历史来源会明确提示；无参考图的创作不强制填写出处。
- 当前只执行已注册的节点和工具；未提供通用任意代码沙箱、任意供应商即插即用或完整循环子画布。

## 开发与贡献

```sh
# 分别在 api/ 与 frontend/ 目录中运行
npm test
npm run build
```

在 Agent 虚拟环境中运行：

```sh
python -m unittest discover -s tests
```

API 的 `npm run test:business` 使用独立数据库、临时文件和本机模型替身验证流程，不需要真实模型密钥。相关说明见 [api/test/integration/README.md](api/test/integration/README.md)。发布包仅包含受控的本地验证脚本。真实模型效果与账号可用性需另行验证，可能产生费用。

[画布与 harness 联调](tests/integration/README.md) 使用真实本机 API、临时数据库、原生检查点和离线模型，验证手动画布修改后的多步对话及重启续接，不调用外部模型。

欢迎提交可复现的问题、交互改进和代码贡献。请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全与敏感信息处理见 [SECURITY.md](SECURITY.md)。

## 许可与致谢

本项目按 [CanvasWeave 非商业源码许可 1.0](LICENSE) 提供。个人非商业自用、学习和交流可免费进行；商业经营中的内部使用、对外服务、产品集成、商业内容生产等须先取得书面授权。申请方式见[商业授权说明](COMMERCIAL_LICENSE.md)。

非商业限制意味着本项目不属于 [OSI 定义](https://opensource.org/osd)中的开源许可项目。第三方组件继续适用各自许可证，不受本项目许可额外限制，见[第三方声明](THIRD_PARTY_NOTICES.md)。感谢 FlowGram、Deep Agents、LangGraph、React、Fastify、FastAPI 及相关项目。

## 模型选择与调用溯源

支持原有火山引擎、OpenAI 直连、Gemini 直连、混合厂商和可选外部网关。打开“模型设置”，分别选择对话规划、看图审阅、生图和修改；密钥保留在后端。免费检查不调用模型，真实测试先明确确认。任务入队时捕获模型选择，后续修改默认不会切换已有任务。图片来源可查看请求/响应型号、参考图字节指纹和实际提示词。[模型配置指南](docs/models.md) 提供单密钥示例与可选 Bifrost 部署，默认仍为三个应用服务。
