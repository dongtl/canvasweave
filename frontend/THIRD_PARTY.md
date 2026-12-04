# 第三方源码复用

## FlowGram

- 上游：https://github.com/bytedance/flowgram.ai
- 本地参考仓库提交：`ba1a9630f80263a196d31993cd85fd1c873d9ddd`。
- 实际整合基准：官方自由布局示例 1.0.4，本地 `flowgram-preview` 已固定 FlowGram 同族 npm 依赖为 1.0.15。
- 授权：MIT。版权为 `Copyright (c) 2025 Bytedance Ltd. and/or its affiliates`。完整许可见 [docs/licenses/flowgram-MIT.txt](docs/licenses/flowgram-MIT.txt)，随静态产品分发的文本见 [public/third-party-notices.txt](public/third-party-notices.txt)。
- `src/vendor/flowgram-effects.ts` 改编自 `@flowgram.ai/form-materials@1.0.15/src/effects/provide-json-schema-outputs/index.ts` 与 `effects/sync-variable-title/index.ts`：变量标题字段由 title 调整为 label，输出 schema 改由产品节点目录传入。
- `src/FlowCanvas.tsx` 的 FormMeta / Field、useNodeRender、动态 data-port-id 端口整合参照自由布局示例的 `nodes/default-form-meta.tsx`、`components/base-node/index.tsx` 与 `nodes/condition/condition-inputs/index.tsx`。
- `src/NodeRuns.tsx` 根据本产品 NodeRun 协议实现，运行快照展示布局参考自由布局示例 `components/testrun/node-status-bar`。

未复制 Dify 产品源码。未将 FlowGram 浏览器 runtime 或示例模型密钥配置用于正式运行。

新增依赖使用正式 npm registry 和精确版本锁文件，可独立 npm ci；不依赖评估目录 node_modules。现有第三方声明脚本按实际锁定依赖生成许可文本；第三方图标、框架及相关包保持各自许可证。
