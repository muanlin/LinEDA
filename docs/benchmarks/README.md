# 回归基准

[L1](buckboost-L1-full.md) 指定选型和工具步骤，[L2](buckboost-L2-specs.md) 只给电气、机械与工艺指标。对照时保持模型版本、输入和客户端版本一致。

## 实机验证

```powershell
$runId = "buckboost-l2-$(Get-Date -Format yyyyMMdd-HHmmss)"
$env:EDA_PROJECTS_DIR = Join-Path $PWD "test-output/$runId"
New-Item -ItemType Directory -Path $env:EDA_PROJECTS_DIR | Out-Null
node --conditions=lineda-source --env-file=.env bin/lineda.ts --config configs/eda-benchmark.yaml --no-local-config --session $runId --json -p (Get-Content docs/benchmarks/buckboost-L2-specs.md -Raw -Encoding utf8) > "$env:EDA_PROJECTS_DIR/run-stdout.json" 2> "$env:EDA_PROJECTS_DIR/run-stderr.log"
```

`eda-benchmark.yaml` 面向独立运行目录，自动执行 EDA 写入和导出，模型会访问公开资料检索服务和嘉立创器件库。会话轨迹位于 `.lineda/benchmark-sessions`。对照基线可使用同一配置并改用 L1 输入。实机前需打开嘉立创EDA专业版并配置模型凭据。

记录选型证据、人工补充次数、检索与 EDA 调用次数、失败后首次修正动作，以及最终板框、关键器件距离、关键网最窄线宽和客户端复核结果。比较改动前后时使用同一模型版本、同一输入与同一客户端版本。

## 本地 DRC 与实机工作流回归

分别选用 [Type-C 5V→3.3V LDO 样板](../../examples/08-typec-ldo-benchmark/design.spec.json) 与 Buck-Boost L1 的固定 `.eprj3` 工程。比较优化前后时，使用相同的工程快照、Node.js 版本与规则参数，并保留完整的问题清单。

| 检查 | 固定设置 | 记录指标 |
| :--- | :--- | :--- |
| 本地 DRC | 分别以 `checkRouted=false` 和 `true` 执行 `eda_verify_drc`，每种模式预热一次后运行五次 | 中位耗时、焊盘/走线/过孔数、按规则码和对象比较问题清单 |
| 客户端复核与导出 | 同一客户端版本，分别记录冷启动和热启动，保持导出项一致 | 原理图及 PCB DRC 结果、CLI 调用次数、Gerber/BOM/CPL 缺项、剩余无头会话数 |

本地优化使用图元 AABB 缩小候选范围并按铜层、网络分组，实际耗时与结果一致性以固定快照的回归记录为准。D011 依据走线与过孔判断连通，铺铜实际连接、热焊盘和制造产物仍由嘉立创EDA客户端复核。

## 隔离复测已有工程

源工作区需有设计快照和封装几何缓存。以下命令依次进行离线试算、客户端建板布线和复查。后两步需连接嘉立创EDA客户端，只对第一步创建的隔离目录操作。

```powershell
node scripts/replay-555-client-validation.ts prepare <源工作区> <相对工程路径> [ring|row]
node scripts/replay-555-client-validation.ts client <隔离目录>
node scripts/replay-555-client-validation.ts inspect <隔离目录>
```
