# 第三方组件与素材声明

CanvasWeave 原创部分按根目录的[非商业源码许可](LICENSE)提供。下面提到的第三方组件保持各自许可证，**不会因为本项目的非商业限制而改变其上游授权**。本文件是索引，不能替代各包随附的完整 LICENSE/NOTICE。

## 前端与 API

- 前端依赖与精确版本以 `frontend/package-lock.json` 为准，API 以 `api/package-lock.json` 为准。
- FlowGram 及复用 effects 的来源和修改说明见 [frontend/THIRD_PARTY.md](frontend/THIRD_PARTY.md)。其 MIT 许可原文保存在 [frontend/docs/licenses/flowgram-MIT.txt](frontend/docs/licenses/flowgram-MIT.txt)。
- 随静态应用分发的第三方声明见 [frontend/public/third-party-notices.txt](frontend/public/third-party-notices.txt)。
- React、Vite、Fastify、图标及其他 npm 包应按各自随包许可证使用和再分发；安装和构建不替代许可义务。
- API 的直接本地 ZIP 下载使用 [fflate](https://github.com/101arrowz/fflate)（MIT）；精确版本以 API 锁文件为准，随分发保留该依赖的 LICENSE。

## Agent 与文档处理

- 完整 Python 依赖及精确版本见 `agent/requirements.lock`。
- 已记录的组件和再分发注意事项见 [agent/THIRD_PARTY_LICENSES.md](agent/THIRD_PARTY_LICENSES.md)。包括 FastAPI、LangChain、LangGraph、Deep Agents、Pillow、python-docx、pypdf 与 pypdfium2 等。
- 再分发环境或镜像时保留包中的许可文件、`.dist-info` 和适用 NOTICE，尤其是 pypdfium2 附带的 PDFium 第三方声明。

## 字体与演示素材

- Docker 通过发行版安装 Noto CJK，不包含从个人电脑复制的字体文件。使用系统字体时按该字体的许可处理，不随软件任意复制。
- `docs/images/hero.svg`、`architecture.svg` 及 README 截图中的山海插图为本次发布专门绘制的示例。截图中的应用使用隔离演示数据，图片模型响应为本机替身；不作为真实模型画质展示。
- 发布包中的四条入门提示词和通用海报 Skill 为本项目新编写的示例。未包含个人导入的提示词原件、客户专用 Skill、客户文件或真实生成成果。

模型服务的使用条款、素材权利和输出使用条件与 SDK 的代码许可证是不同事项，均应分别确认。
