import type { EdaConvergenceStatus } from "../contracts/eda.ts";

export function evaluateRepairConvergence(
  errorHistory: readonly number[],
  maxIterations = 5
): EdaConvergenceStatus {
  const iteration = errorHistory.length;
  if (iteration === 0) {
    return { iteration: 0, maxIterations, errorHistory, shouldStop: false };
  }
  const latest = errorHistory[iteration - 1]!;
  if (latest === 0) {
    return {
      iteration,
      maxIterations,
      errorHistory,
      shouldStop: true,
      reason: "全部离线规则错误已清零（收敛成功）"
    };
  }
  if (iteration >= maxIterations) {
    return {
      iteration,
      maxIterations,
      errorHistory,
      shouldStop: true,
      reason: `已达到最大修复迭代上限 (${maxIterations})，仍余 ${latest} 项错误，请人工介入排查阻塞项`
    };
  }
  if (iteration >= 3) {
    const prev = errorHistory[iteration - 2]!;
    const prev2 = errorHistory[iteration - 3]!;
    if (latest >= prev && prev >= prev2) {
      return {
        iteration,
        maxIterations,
        errorHistory,
        shouldStop: true,
        reason: `检测到修复停滞/震荡（近三轮错误数: ${prev2} -> ${prev} -> ${latest}），已中止自动重试以防死循环`
      };
    }
  }
  return { iteration, maxIterations, errorHistory, shouldStop: false };
}

export function trackRepeatedSignature(
  history: string[],
  signature: string,
  limit: number
): { readonly attempt: number; readonly stop: boolean } {
  history.push(signature);
  const last = history.slice(-limit);
  const stop = last.length >= limit && last.every((item) => item === signature);
  return { attempt: history.length, stop };
}
