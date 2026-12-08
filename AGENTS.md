# 项目代理规则

- **工作树与 Git 边界**：修改代码前先运行 `git status --short` 检查未提交修改，不覆盖归属不明或可能冲突的改动；未经用户明确授权，绝不执行 `git add`、`git commit`、`git push` 等提交操作。
- **按需加载上下文**：阅读 [GEMINI.md](GEMINI.md) 并按任务范围加载对应主文档（可用 `git log -1 --pretty=%B` 了解最近提交背景，但实现判断以当前代码和工作树为准）；通用开发与多 Agent 协作规则统一维护于 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **验证分工**：遵循用户级与任务级验证约定；真实 API 密钥联调、嘉立创EDA专业版客户端实机操作与人工交互验收交由用户确认，未运行的检查不得描述为已通过。
- **改动与风格**：严格遵守 `tsconfig.json` 零 `any` 约束与插件隔离边界，遵循目标文件及周围代码的风格、命名与注释密度，只改当前任务所需范围，并只同步受影响文档（[src/version.ts](src/version.ts) 自动读取 [package.json](package.json)）。
- **EDA 验证红线**：严格区分原理图（`10 mil`）与 PCB（`mil`）坐标单位；任何验证报告必须明确区分「本地离线已证明」与「嘉立创EDA客户端必须复核」的边界。
- **按需技能**：生成提交信息仅在用户明确要求时使用 `commit-message` skill（并在未获提交授权前仅输出文本块）。
