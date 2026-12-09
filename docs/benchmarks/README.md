# LinEDA 实机回归基准与渐进式提示词压缩路线

本目录用于存档可复现的实机硬件设计基准提示词，按**信息密度由高到低（L1 → L4）**逐级压缩提示词，验证 LinEDA 在减少人工约束后自主完成完整硬件设计的能力，最终达成**一句话完成全流程设计（L4）**。

## 提示词压缩等级规划

| 等级 | 文件 | 提示词特征 | 考察重点 |
| :--- | :--- | :--- | :--- |
| **L1（完整基线）** | [buckboost-L1-full.md](buckboost-L1-full.md) | 锁定电气参数、外围器件规格、板框工艺与 9 步工具闭环 | 工具链全流程稳定性、DRC/铺铜/导出正确率、Token 与耗时基线 |
| **L2（仅指标与工艺）** | `buckboost-L2-specs.md`（待建） | 移除工具步骤指令，仅保留电气/机械规格 | Agent 自主编排 `eda_*` 工具流与自检闭环能力 |
| **L3（拓扑+核心电参）** | `buckboost-L3-brief.md`（待建） | 仅给“3–12V 转 5V/2A 四开关同步升降压模块，2 层板，立创打样” | 自主选型、保护/去耦/指示电路补全与默认工艺决策 |
| **L4（一句话设计）** | `buckboost-L4-one-liner.md`（待建） | “设计一个 3–12V 转 5V 2A 的 Buck-Boost 升降压电源板并导出嘉立创打样文件” | 零追问端到端自主硬件设计最终目标 |

## 标准复现命令（Windows PowerShell）

```powershell
cmd.exe /c 'node --env-file=.env src/bootstrap.ts --config "<headless-build-config.yaml>" --session buckboost-l1-run -p --json < "docs\benchmarks\buckboost-L1-full.md" > "run-stdout.json" 2> "run-stderr.log"'
```

> 建议每次回归前清理目标工程目录与 `.lineda/cache/lcsc-geometry-cache.json`，并在跑完后核对 `lceda-pro session list` 确认无头会话零泄漏、核对 `mfg/` 与 `renders/` 产物真实落盘。
