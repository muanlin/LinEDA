# LinEDA 实机回归基准与渐进式提示词压缩路线

本目录用于存档可复现的实机硬件设计基准提示词，按**信息密度由高到低（L1 → L4）**逐级压缩提示词，验证 LinEDA 在减少人工约束后自主完成完整硬件设计的能力，最终达成**一句话完成全流程设计（L4）**。

## 提示词压缩等级规划

| 等级 | 文件 | 提示词特征 | 考察重点 |
| :--- | :--- | :--- | :--- |
| **L1（完整基线）** | [buckboost-L1-full.md](buckboost-L1-full.md) | 锁定电气参数、外围器件规格、板框工艺与 9 步工具闭环 | 工具链全流程稳定性、DRC/铺铜/导出正确率、Token 与耗时基线 |
| **L2（仅指标与工艺）** | [buckboost-L2-specs.md](buckboost-L2-specs.md) | 保留电气/机械指标，移除指定候选、外围做法及工具步骤 | 资料检索、器件取舍和自主编排 |
| **L3（拓扑+核心电参）** | `buckboost-L3-brief.md`（待建） | 仅给“3–12V 转 5V/2A 四开关同步升降压模块，2 层板，立创打样” | 自主选型、保护/去耦/指示电路补全与默认工艺决策 |
| **L4（一句话设计）** | `buckboost-L4-one-liner.md`（待建） | “设计一个 3–12V 转 5V 2A 的 Buck-Boost 升降压电源板并导出嘉立创打样文件” | 零追问端到端自主硬件设计最终目标 |

## 标准复现命令（Windows PowerShell）

```powershell
$runId = "buckboost-l2-$(Get-Date -Format yyyyMMdd-HHmmss)"
$env:EDA_PROJECTS_DIR = Join-Path $PWD "test-output/$runId"
New-Item -ItemType Directory -Path $env:EDA_PROJECTS_DIR | Out-Null
node --env-file=.env bin/lineda.ts --config configs/eda-benchmark.yaml --no-local-config --session $runId --json -p (Get-Content docs/benchmarks/buckboost-L2-specs.md -Raw -Encoding utf8) > "$env:EDA_PROJECTS_DIR/run-stdout.json" 2> "$env:EDA_PROJECTS_DIR/run-stderr.log"
```

`eda-benchmark.yaml` 面向独立运行目录，自动执行 EDA 写入和导出，模型会访问公开资料检索服务和嘉立创器件库。会话轨迹位于 `.lineda/benchmark-sessions`。对照基线可使用同一配置并改用 L1 输入。实机前需打开嘉立创EDA专业版并配置模型凭据。

> 建议每次回归前清理目标工程目录与 `.lineda/cache/lcsc-geometry-cache.json`，并在跑完后核对 `lceda-pro session list` 确认无头会话零泄漏、核对 `mfg/` 与 `renders/` 产物真实落盘。

记录选型证据、人工补充次数、检索与 EDA 调用次数、失败后首次修正动作，以及最终板框、关键器件距离、关键网最窄线宽和客户端复核结果。比较改动前后时使用同一模型版本、同一输入与同一客户端版本。

## 本地 DRC 与实机工作流回归

分别选用 [Type-C 5V→3.3V LDO 样板](../../examples/08-typec-ldo-benchmark/design.spec.json) 与 Buck-Boost L1 的固定 `.eprj3` 工程。比较优化前后时，使用相同的工程快照、Node.js 版本与规则参数，并保留完整的问题清单。

| 检查 | 固定设置 | 记录指标 |
| :--- | :--- | :--- |
| 本地 DRC | 分别以 `checkRouted=false` 和 `true` 执行 `eda_verify_drc`，每种模式预热一次后运行五次 | 中位耗时、焊盘/走线/过孔数、按规则码和对象比较问题清单 |
| 客户端复核与导出 | 同一客户端版本，分别记录冷启动和热启动，保持导出项一致 | 原理图及 PCB DRC 结果、CLI 调用次数、Gerber/BOM/CPL 缺项、剩余无头会话数 |

本地优化使用图元 AABB 缩小候选范围并按铜层、网络分组，实际耗时与结果一致性以固定快照的回归记录为准。D011 依据走线与过孔判断连通，铺铜实际连接、热焊盘和制造产物仍由嘉立创EDA客户端复核。
