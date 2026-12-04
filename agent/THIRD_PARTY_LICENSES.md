# 第三方组件与许可证

完整依赖及准确版本见 `requirements.lock`。本次 Agent 改造安装并检查了 Deep Agents 0.7.15、LangChain 1.4.1，继续使用 Python 3.11。以下根据实际安装 wheel 的许可证元数据记录：

| 组件 | 许可证 |
|---|---|
| FastAPI | MIT |
| Uvicorn | BSD-3-Clause |
| HTTPX | BSD-3-Clause |
| LangChain, LangChain OpenAI, LangGraph, LangGraph checkpoint SQLite | MIT |
| Deep Agents 0.7.15 | MIT |
| LangChain Anthropic、LangChain Google GenAI、Anthropic SDK | MIT |
| Google GenAI SDK | Apache-2.0 |
| cryptography | Apache-2.0 OR BSD-3-Clause |
| wcmatch | MIT |
| Pillow | MIT-CMU |
| python-docx | MIT |
| pypdf | BSD-3-Clause |
| pypdfium2 | BSD-3-Clause / Apache-2.0 and bundled dependency licenses |

Deep Agents 的依赖会安装其他供应商适配包；本项目仍显式使用平台配置的模型。安装适配包不会自动调用相应供应商。

再分发镜像时保留安装包的 `.dist-info`、LICENSE 和适用的 NOTICE，尤其保留 pypdfium2 附带的 PDFium 第三方声明。此表是组件清单，不能替代各包随附的完整许可文本；模型服务的使用条款与 SDK 代码许可证分别处理。

本项目通过开源 Python SDK 在自己的服务中运行 Agent，没有采用商业版 LangSmith Agent Server 部署产品。未引入 PyMuPDF/AGPL 包。
