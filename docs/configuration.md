# 配置与排查

## 先区分三件事

前端负责界面，API 保存任务和文件，Agent 执行工具并调用模型。配置密钥只需在后端完成。模型相关设置改变后重启 Agent；API 地址等设置改变后重启相应服务。

源码启动默认读取各服务自己的 `.env`。`.env.local`、`.env.prod` 等名字不会被 API/Agent 自动加载；使用它们时须通过 `PLATFORM_ENV_FILE` 明确指定。进程环境变量优先于文件。`MODELS_ENV_FILE` 可为 Agent 指定额外模型配置文件，其中只读取模型字段。不要把个人配置提交到仓库。

## 模型配置

多厂商接入请看[模型指南](models.md)：设置 `MODEL_PROFILES_FILE=config/model-profiles.json`，填写档案引用的密钥变量，页面分别选择四个用途。支持火山、OpenAI、Gemini 的明确协议及可选 Bifrost 网关；下方原有火山配置仍然兼容。


复制 `agent/.env.example` 为 `agent/.env` 后填写：

| 字段 | 用途 |
| --- | --- |
| `VOLCENGINE_API_KEY` | 自己账号的火山方舟访问密钥，也兼容 `ARK_API_KEY` |
| `DEMO_TEXT_MODEL` | 已开通的文字／视觉模型或 Endpoint ID，用于对话与编排 |
| `IMAGE_MODEL` | 已开通的生图模型或 Endpoint ID，用于生成与 AI 修改 |
| `ARK_BASE_URL` | 模型 API 地址，默认 `https://ark.cn-beijing.volces.com/api/v3` |
| `MODEL_CONTEXT_PROFILES_FILE` | 可选的模型上下文能力登记，格式参见 `agent/agent/model_contexts.json` |

账号能看到某型号，不代表已经开通调用；文字模型与图片模型也是两项配置。遇到关闭端点、模型不存在或权限不足，应核实账号与模型 ID，不要反复重复提交生成。


## 地址与存储

| 服务 | 字段 | 默认值／说明 |
| --- | --- | --- |
| API | `API_HOST` / `API_PORT` | `127.0.0.1` / `8000` |
| API | `AGENT_URL` | `http://127.0.0.1:8001` |
| API | `SQLITE_PATH` / `STORAGE_PATH` | `data/development.sqlite` / `data/files` |
| Agent | `BUSINESS_API_URL` | `http://127.0.0.1:8000` |
| Agent | `AGENT_CHECKPOINT_PATH` | `data/checkpoints.sqlite` |
| API + Agent | `INTERNAL_TOKEN` | 两端必须一致；本地开发有内置默认值，服务器环境必须另行配置 |
| Agent | `AGENT_FONT_PATH` | 本机已安装的中文字体路径，用于本地排版 |
| 两个后端 | `LOG_DIR` | 各服务自己的 `logs` 目录 |
| Compose | `WEB_PORT` | `8080`，映射到本机回环地址 |

相对存储路径以各服务目录为基准。容器使用 Compose 定义的内部地址和 `/app/data`，不要把源码运行时的本机地址写死进容器。

前端开发代理默认访问 API 8000。改端口时，向前端启动进程设置 `API_PROXY_TARGET`。PowerShell 例子：

```powershell
$env:API_PROXY_TARGET = "http://127.0.0.1:8032"
npm run dev
```

macOS/Linux 可以使用 `API_PROXY_TARGET=http://127.0.0.1:8032 npm run dev`。这个配置由 Vite 配置中的进程变量读取。

## 中文字体

Docker 镜像已安装 Noto CJK。Windows 可指定系统已安装的 `C:/Windows/Fonts/msyh.ttc`。macOS/Linux 请安装有适当许可的中文字体，并把其真实路径传给 `AGENT_FONT_PATH`。不要把 Windows 系统字体复制到发布包中。

## 常见问题

| 现象 | 先检查什么 |
| --- | --- |
| 页面打开但请求失败 | 前端代理地址、API 是否在线、端口是否被占用 |
| 任务排队或处理没有结束 | API/Agent 就绪情况、任务记录中的具体步骤、是否需要用户选择或核实原请求 |
| 上传后画布没有图片 | 是否已读取文档或运行对应步骤；上传只保存文件，不会自动开始生图 |
| 下一步只能保存、不能立即运行 | 前一步尚未完成，或者结果已失效；先完成或更新前一步 |
| 生成失败／端点关闭 | 模型 ID、开通状态、余额、区域、尺寸与参考图限制 |
| 中文缺字／排版失败 | `AGENT_FONT_PATH` 是否是有效且包含中文字形的字体 |
| 不确定用了哪些图 | 选中结果 →「查看来源」；“读取资料”与“传给图片模型”是两种记录 |
| 原请求结果待核实 | 先查看运行记录或核实原请求，不要直接重复生成 |

API 和 Agent 都提供 `/health` 与 `/ready`。源码默认地址分别为 `http://127.0.0.1:8000/ready`、`http://127.0.0.1:8001/ready`。就绪检查不调用模型。

## 备份

停服后备份 `api/data/` 与 `agent/data/`，保留业务数据库、文件目录、断点及 Agent 资源。Docker 数据位于两个本机命名卷；常规 `down` 保留它们，`down -v` 会删除。

项目面向本地单实例使用。内部令牌不等于前端用户认证；请勿将默认配置直接暴露到公网。
