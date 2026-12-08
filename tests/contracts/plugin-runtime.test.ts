/**
 * LinEDA - P4 契约测试：覆盖 docs/PLUGIN_CONTRACT.md 第 9 节全部核心场景
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  PLUGIN_API_VERSION,
  definePlugin,
  defineServiceKey,
  type PluginContext,
  type PluginDefinition
} from "../../src/contracts/plugin.ts";
import { isLinEdaError } from "../../src/contracts/errors.ts";
import { PluginScope } from "../../src/runtime/scope.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { adaptPluginModule } from "../../src/runtime/dsh-compat.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PolicyServiceKey, ToolRegistryKey } from "../../src/contracts/services.ts";

const LoggerKey = defineServiceKey<{ log(msg: string): void }>("logger");
const ClockKey = defineServiceKey<{ now(): number }>("clock");
const GreeterKey = defineServiceKey<{ greet(): string }>("greeter");

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

test("P4 插件运行时契约测试", async (t) => {
  await t.test("1. 调整配置顺序不改变依赖正确的启动顺序（logger + clock -> greeter）", async () => {
    const order: string[] = [];

    const loggerPlugin: PluginDefinition = {
      id: "logger",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [LoggerKey],
      activate(ctx) {
        order.push("activate:logger");
        ctx.provide(LoggerKey, { log: () => {} });
      }
    };

    const clockPlugin: PluginDefinition = {
      id: "clock",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate(ctx) {
        order.push("activate:clock");
        ctx.provide(ClockKey, { now: () => 42 });
      }
    };

    const greeterPlugin: PluginDefinition = {
      id: "greeter",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [LoggerKey, ClockKey],
      provides: [GreeterKey],
      activate(ctx) {
        order.push("activate:greeter");
        const clock = ctx.get(ClockKey);
        ctx.provide(GreeterKey, { greet: () => `time=${clock.now()}` });
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    // 故意把消费者 greeter 放在最前面
    await runtime.startAll([
      { plugin: greeterPlugin },
      { plugin: clockPlugin },
      { plugin: loggerPlugin }
    ]);

    assert.equal(order[2], "activate:greeter");
    assert.equal(runtime.getService(GreeterKey).greet(), "time=42");
    await runtime.shutdown();
  });

  await t.test("2. 两插件提供同一单值服务：启动前拒绝并指出冲突 ID", async () => {
    const p1: PluginDefinition = {
      id: "p1",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate() {}
    };
    const p2: PluginDefinition = {
      id: "p2",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate() {}
    };

    const runtime = new PluginRuntime(silentLogger);
    await assert.rejects(() => runtime.startAll([{ plugin: p1 }, { plugin: p2 }]), /p1.*p2/);
  });

  await t.test("3. 缺少服务或循环依赖：启动前拒绝并输出完整环路链", async () => {
    const missingConsumer: PluginDefinition = {
      id: "consumer",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ClockKey],
      activate() {}
    };
    const r1 = new PluginRuntime(silentLogger);
    await assert.rejects(() => r1.startAll([{ plugin: missingConsumer }]), /缺少必需服务/);

    const a: PluginDefinition = {
      id: "A",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [LoggerKey],
      requires: [ClockKey],
      activate() {}
    };
    const b: PluginDefinition = {
      id: "B",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      requires: [LoggerKey],
      activate() {}
    };
    const r2 = new PluginRuntime(silentLogger);
    await assert.rejects(() => r2.startAll([{ plugin: a }, { plugin: b }]), /A -> B -> A/);
  });

  await t.test("4. 激活中途失败：已注册监听、服务与资源全部逆序回滚", async () => {
    const cleanupOrder: string[] = [];

    const basePlugin: PluginDefinition = {
      id: "base",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [LoggerKey],
      activate(ctx) {
        ctx.provide(LoggerKey, { log: () => {} });
        ctx.on("ping", () => {});
        ctx.onDispose(() => {
          cleanupOrder.push("base:resource");
        });
      }
    };

    const failingPlugin: PluginDefinition = {
      id: "failing",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [LoggerKey],
      activate(ctx) {
        ctx.on("ping", () => {});
        ctx.onDispose(() => {
          cleanupOrder.push("failing:resource");
        });
        throw new Error("激活中途炸裂");
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await assert.rejects(
      () => runtime.startAll([{ plugin: basePlugin }, { plugin: failingPlugin }]),
      /激活中途炸裂/
    );

    assert.equal(runtime.listenerCount("ping"), 0);
    assert.equal(runtime.hasService(LoggerKey), false);
    assert.deepEqual(cleanupOrder, ["failing:resource", "base:resource"]);
  });

  await t.test("5. provides 声明未落实：激活失败并回滚", async () => {
    const liarPlugin: PluginDefinition = {
      id: "liar",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate() {
        // 故意不调用 ctx.provide(ClockKey, ...)
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await assert.rejects(() => runtime.startAll([{ plugin: liarPlugin }]), /未注册该服务/);
    assert.equal(runtime.getState("liar"), "failed");
    assert.equal(runtime.hasService(ClockKey), false);
  });

  await t.test("6. API 版本不支持：执行任何插件代码前直接拒绝", async () => {
    let executed = false;
    const futurePlugin: PluginDefinition = {
      id: "future",
      version: "2.0.0",
      apiVersion: "99.0",
      activate() {
        executed = true;
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await assert.rejects(() => runtime.startAll([{ plugin: futurePlugin }]), /apiVersion/);
    assert.equal(executed, false);
  });

  await t.test("7 & 8. Scope 幂等释放与单清理异常容错", async () => {
    const scope = new PluginScope("test");
    const log: string[] = [];

    scope.add(() => {
      log.push("first");
    });
    scope.add(() => {
      log.push("second-throws");
      throw new Error("清理异常");
    });
    scope.add(() => {
      log.push("third");
    });

    const res1 = await scope.dispose();
    const res2 = await scope.dispose();

    assert.deepEqual(log, ["third", "second-throws", "first"]);
    assert.equal(res1.errors.length, 1);
    assert.equal(res2.errors.length, 1);
  });

  await t.test("9. 卸载顺序：消费者 stop() 时提供者服务仍可用，信号已取消", async () => {
    let serviceAvailableDuringStop = false;
    let signalAbortedDuringStop = false;

    const providerPlugin: PluginDefinition = {
      id: "provider",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate(ctx) {
        ctx.provide(ClockKey, { now: () => 99 });
      }
    };

    let capturedClock: { now(): number } | undefined;
    let capturedSignal: AbortSignal | undefined;

    const consumerPlugin: PluginDefinition = {
      id: "consumer",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ClockKey],
      activate(ctx) {
        capturedClock = ctx.get(ClockKey);
        capturedSignal = ctx.signal;
      },
      stop() {
        signalAbortedDuringStop = capturedSignal?.aborted ?? false;
        serviceAvailableDuringStop =
          runtime.hasService(ClockKey) && capturedClock?.now() === 99;
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await runtime.startAll([{ plugin: consumerPlugin }, { plugin: providerPlugin }]);
    await runtime.shutdown();

    assert.equal(signalAbortedDuringStop, true);
    assert.equal(serviceAvailableDuringStop, true);
    assert.equal(runtime.hasService(ClockKey), false);
    assert.equal(runtime.getState("consumer"), "disposed");
    assert.equal(runtime.getState("provider"), "disposed");
  });

  await t.test("10. Scope 关闭后迟到的资源登记：立即释放，不泄漏", async () => {
    const scope = new PluginScope("late-test");
    await scope.dispose();

    let lateCleaned = false;
    scope.add(() => {
      lateCleaned = true;
    });

    // 等待微任务刷新
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateCleaned, true);
  });
});

const ServiceAKey = defineServiceKey<{ value: string }>("p14.serviceA");
const ServiceBKey = defineServiceKey<{ label: string }>("p14.serviceB");
const ServiceCKey = defineServiceKey<{ summary(): string }>("p14.serviceC");

test("P14-1 Cordis 时空可组合内核契约测试", async (t) => {
  await t.test("11. 动态 mount / unmount 与 PluginScope.fork / ctx.effect 精确回收", async () => {
    const runtime = new PluginRuntime(silentLogger);
    const events: string[] = [];
    let lateAsyncCleaned = false;
    let manualEffectSignalAborted = false;

    const parentScope = new PluginScope("parent-test");
    const childScope = parentScope.fork("child-test");
    childScope.add(() => {
      events.push("child-disposed");
    });
    assert.equal(parentScope.activeCount, 1);
    await childScope.dispose();
    assert.equal(parentScope.activeCount, 0);
    const parentRes = await parentScope.dispose();
    assert.equal(parentRes.errors.length, 0);
    assert.deepEqual(events, ["child-disposed"]);

    events.length = 0;

    const dynamicPlugin: PluginDefinition = {
      id: "dyn-effect",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        ctx.provide(ServiceAKey, { value: "v1" });
        ctx.on("dyn:ping", () => {});

        const stopFirst = ctx.effect((effectSignal) => {
          return () => {
            manualEffectSignalAborted = effectSignal.aborted;
            events.push("effect-1");
          };
        });
        stopFirst();

        ctx.effect(() => () => {
          events.push("effect-2");
        });

        ctx.effect(async () => {
          await new Promise((r) => setTimeout(r, 25));
          return () => {
            lateAsyncCleaned = true;
          };
        });

        ctx.onDispose(() => {
          events.push("manual-dispose");
        });
      },
      stop() {
        events.push("plugin-stop");
      }
    };

    const mountRes = await runtime.mount(dynamicPlugin);
    assert.equal(mountRes.state, "active");
    assert.equal(manualEffectSignalAborted, true);
    assert.deepEqual(events, ["effect-1"]);
    assert.equal(runtime.hasService(ServiceAKey), true);
    assert.equal(runtime.listenerCount("dyn:ping"), 1);

    const unmountRes = await runtime.unmount("dyn-effect");
    assert.deepEqual(unmountRes.unmounted, ["dyn-effect"]);
    assert.deepEqual(unmountRes.dormant, []);
    assert.equal(unmountRes.errors.length, 0);
    assert.equal(runtime.getState("dyn-effect"), "disposed");
    assert.equal(runtime.hasService(ServiceAKey), false);
    assert.equal(runtime.listenerCount("dyn:ping"), 0);
    assert.deepEqual(events, ["effect-1", "plugin-stop", "manual-dispose", "effect-2"]);

    // 等待异步 ctx.effect 迟到返回后被立即回收
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(lateAsyncCleaned, true);

    // 卸载后允许再次挂载同一插件 ID
    const remount = await runtime.mount(dynamicPlugin);
    assert.equal(remount.state, "active");
    await runtime.shutdown();
  });

  await t.test("12. 服务就绪自动激活（多跳波次激活）", async () => {
    const runtime = new PluginRuntime(silentLogger);
    const activationLog: string[] = [];

    const leaf: PluginDefinition = {
      id: "leaf",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceBKey],
      provides: [ServiceCKey],
      activate(ctx) {
        activationLog.push("leaf");
        const b = ctx.get(ServiceBKey);
        ctx.provide(ServiceCKey, { summary: () => `leaf(${b.label})` });
      }
    };

    const middle: PluginDefinition = {
      id: "middle",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceAKey],
      provides: [ServiceBKey],
      activate(ctx) {
        activationLog.push("middle");
        const a = ctx.get(ServiceAKey);
        ctx.provide(ServiceBKey, { label: `mid:${a.value}` });
      }
    };

    const root: PluginDefinition = {
      id: "root",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        activationLog.push("root");
        ctx.provide(ServiceAKey, { value: "hello" });
      }
    };

    // 先挂载末端和中间消费者：缺失依赖应进入 dormant
    const rLeaf = await runtime.mount(leaf);
    assert.equal(rLeaf.state, "dormant");
    assert.equal(runtime.getState("leaf"), "dormant");

    const rMiddle = await runtime.mount(middle);
    assert.equal(rMiddle.state, "dormant");
    assert.deepEqual(activationLog, []);

    // 挂载根提供者：触发 root -> middle -> leaf 波次自动激活
    const rRoot = await runtime.mount(root);
    assert.equal(rRoot.state, "active");
    assert.deepEqual(rRoot.activated, ["root", "middle", "leaf"]);
    assert.deepEqual(rRoot.dormant, []);
    assert.deepEqual(activationLog, ["root", "middle", "leaf"]);
    assert.equal(runtime.getService(ServiceCKey).summary(), "leaf(mid:hello)");

    await runtime.shutdown();
  });

  await t.test("13. 依赖缺失级联休眠与新提供者重新唤醒", async () => {
    const runtime = new PluginRuntime(silentLogger);
    const trace: string[] = [];
    let leafServiceAliveAtStop = false;
    let leafSignalAbortedAtStop = false;

    const rootV1: PluginDefinition = {
      id: "root",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        ctx.provide(ServiceAKey, { value: "v1" });
        ctx.onDispose(() => {
          trace.push("dispose:root-v1");
        });
      },
      stop() {
        trace.push("stop:root-v1");
      }
    };

    const middle: PluginDefinition = {
      id: "middle",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceAKey],
      provides: [ServiceBKey],
      activate(ctx) {
        const a = ctx.get(ServiceAKey);
        ctx.provide(ServiceBKey, { label: `m(${a.value})` });
        ctx.onDispose(() => {
          trace.push("dispose:middle");
        });
      },
      stop() {
        trace.push("stop:middle");
      }
    };

    let leafSignal: AbortSignal | undefined;
    const leaf: PluginDefinition = {
      id: "leaf",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceBKey],
      activate(ctx) {
        leafSignal = ctx.signal;
        ctx.on("leaf:evt", () => {});
        ctx.onDispose(() => {
          trace.push("dispose:leaf");
        });
      },
      stop() {
        leafSignalAbortedAtStop = leafSignal?.aborted ?? false;
        leafServiceAliveAtStop = runtime.hasService(ServiceBKey);
        trace.push("stop:leaf");
      }
    };

    await runtime.mountAll([{ plugin: leaf }, { plugin: middle }, { plugin: rootV1 }]);
    assert.equal(runtime.getService(ServiceBKey).label, "m(v1)");
    assert.equal(runtime.listenerCount("leaf:evt"), 1);

    // 卸载 root：middle 与 leaf 必须按逆拓扑序级联休眠
    const unmountRes = await runtime.unmount("root");
    assert.deepEqual(unmountRes.unmounted, ["root"]);
    assert.deepEqual(unmountRes.dormant, ["leaf", "middle"]);
    assert.equal(leafSignalAbortedAtStop, true);
    assert.equal(leafServiceAliveAtStop, true);
    assert.deepEqual(trace, [
      "stop:leaf",
      "stop:middle",
      "stop:root-v1",
      "dispose:leaf",
      "dispose:middle",
      "dispose:root-v1"
    ]);
    assert.equal(runtime.getState("root"), "disposed");
    assert.equal(runtime.getState("middle"), "dormant");
    assert.equal(runtime.getState("leaf"), "dormant");
    assert.equal(runtime.hasService(ServiceAKey), false);
    assert.equal(runtime.hasService(ServiceBKey), false);
    assert.equal(runtime.listenerCount("leaf:evt"), 0);

    const middleInfo = runtime.listPlugins().find((p) => p.id === "middle");
    assert.deepEqual(middleInfo?.missingRequires, [ServiceAKey.id]);

    // 挂载新提供者 rootV2：休眠的 middle 与 leaf 自动重新激活并使用新服务
    const rootV2: PluginDefinition = {
      id: "root",
      version: "2.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        ctx.provide(ServiceAKey, { value: "v2" });
      }
    };
    const remount = await runtime.mount(rootV2);
    assert.deepEqual(remount.activated, ["root", "middle", "leaf"]);
    assert.equal(runtime.getService(ServiceBKey).label, "m(v2)");
    assert.equal(runtime.listenerCount("leaf:evt"), 1);

    await runtime.shutdown();
  });

  await t.test("14. reload() 原子热重载与前置校验保护", async () => {
    const runtime = new PluginRuntime(silentLogger);
    const seenValues: string[] = [];

    const providerV1: PluginDefinition<{ suffix: string }> = {
      id: "provider",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      validateConfig(raw) {
        const r = raw as { suffix?: unknown } | undefined;
        if (!r || typeof r.suffix !== "string") {
          throw new Error("suffix 必须是字符串");
        }
        return { suffix: r.suffix };
      },
      activate(ctx, cfg) {
        ctx.provide(ServiceAKey, { value: `base-${cfg.suffix}` });
      }
    };

    const consumer: PluginDefinition = {
      id: "consumer",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceAKey],
      activate(ctx) {
        seenValues.push(ctx.get(ServiceAKey).value);
      }
    };

    await runtime.mount(providerV1, { suffix: "v1" });
    await runtime.mount(consumer);
    assert.deepEqual(seenValues, ["base-v1"]);

    // 新配置校验失败时不得破坏正在运行的 v1 与 consumer
    await assert.rejects(() => runtime.reload(providerV1, { suffix: 123 }), /suffix 必须是字符串/);
    assert.equal(runtime.getState("provider"), "active");
    assert.equal(runtime.getState("consumer"), "active");
    assert.equal(runtime.getService(ServiceAKey).value, "base-v1");

    // 合法热重载：consumer 自动跟随重启并读取新值
    const reloadRes = await runtime.reload(providerV1, { suffix: "v2" });
    assert.equal(reloadRes.state, "active");
    assert.deepEqual(reloadRes.activated, ["provider", "consumer"]);
    assert.deepEqual(seenValues, ["base-v1", "base-v2"]);

    await runtime.shutdown();
  });

  await t.test("15. 动态图校验（环路/冲突）与隔离失败回滚", async () => {
    const runtime = new PluginRuntime(silentLogger);

    const a: PluginDefinition = {
      id: "A",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      requires: [ServiceBKey],
      activate() {}
    };
    const b: PluginDefinition = {
      id: "B",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceBKey],
      requires: [ServiceAKey],
      activate() {}
    };

    await runtime.mount(a);
    assert.equal(runtime.getState("A"), "dormant");

    // 与 dormant 插件形成环路或争抢同服务应在挂载前拒绝
    await assert.rejects(() => runtime.mount(b), /A -> B -> A/);
    const conflictA: PluginDefinition = {
      id: "A2",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate() {}
    };
    await assert.rejects(() => runtime.mount(conflictA), /服务提供者冲突/);

    // 清理 A，测试失败隔离
    await runtime.unmount("A");
    assert.equal(runtime.getState("A"), "disposed");

    const brokenDormant: PluginDefinition = {
      id: "broken-consumer",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceAKey],
      activate() {
        throw new Error("消费者激活故障");
      }
    };
    const healthyDormant: PluginDefinition = {
      id: "healthy-consumer",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceAKey],
      activate() {}
    };
    const goodProvider: PluginDefinition = {
      id: "good-provider",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        ctx.provide(ServiceAKey, { value: "ok" });
      }
    };

    await runtime.mount(brokenDormant);
    await runtime.mount(healthyDormant);
    const res = await runtime.mount(goodProvider);

    assert.equal(runtime.getState("good-provider"), "active");
    assert.equal(runtime.getState("healthy-consumer"), "active");
    assert.equal(runtime.getState("broken-consumer"), "failed");
    assert.match(runtime.getPluginError("broken-consumer") ?? "", /消费者激活故障/);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0]?.id, "broken-consumer");

    await runtime.shutdown();
    assert.equal(runtime.getState("good-provider"), "disposed");
    assert.equal(runtime.getState("healthy-consumer"), "disposed");
  });

  await t.test("16. 存在 dormant 插件时执行 shutdown() 正确收尾", async () => {
    const runtime = new PluginRuntime(silentLogger);
    const waiting: PluginDefinition = {
      id: "waiting",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceCKey],
      activate() {}
    };
    const active: PluginDefinition = {
      id: "active-only",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        ctx.provide(ServiceAKey, { value: "alive" });
      }
    };

    const res = await runtime.mountAll([{ plugin: waiting }, { plugin: active }]);
    assert.deepEqual(res.activated, ["active-only"]);
    assert.deepEqual(res.dormant, ["waiting"]);

    const shut = await runtime.shutdown();
    assert.equal(shut.errors.length, 0);
    assert.equal(runtime.getState("waiting"), "disposed");
    assert.equal(runtime.getState("active-only"), "disposed");
    await assert.rejects(() => runtime.mount(active), /已停机/);
  });

  await t.test("17. ctx.inject 局部协效应作用域与 ctx.plugin 子树级联", async () => {
    const runtime = new PluginRuntime(silentLogger);
    const log: string[] = [];

    const childSubPlugin: PluginDefinition = {
      id: "sub-child",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        log.push("child:activate");
        ctx.onDispose(() => {
          log.push("child:dispose");
        });
      }
    };

    const hostPlugin: PluginDefinition = {
      id: "host",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        log.push("host:activate");
        ctx.plugin(childSubPlugin);
        ctx.inject([ServiceBKey], (subCtx) => {
          const b = subCtx.get(ServiceBKey);
          log.push(`inject:enter:${b.label}`);
          subCtx.effect((sig) => () => {
            log.push(`inject:leave:${b.label}:aborted=${sig.aborted}`);
          });
        });
      }
    };

    const provB1: PluginDefinition = {
      id: "prov-b",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceBKey],
      activate(ctx) {
        ctx.provide(ServiceBKey, { label: "B1" });
      },
      stop() {
        log.push("provB1:stop");
      }
    };

    const provB2: PluginDefinition = {
      id: "prov-b",
      version: "2.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceBKey],
      activate(ctx) {
        ctx.provide(ServiceBKey, { label: "B2" });
      }
    };

    await runtime.mount(hostPlugin);
    assert.equal(runtime.getState("host"), "active");
    assert.equal(runtime.getState("sub-child"), "active");
    assert.deepEqual(log, ["host:activate", "child:activate"]);

    // 挂载 provB1：触发 host 的 ctx.inject 局部激活
    await runtime.mount(provB1);
    assert.deepEqual(log, ["host:activate", "child:activate", "inject:enter:B1"]);

    // 卸载 provB1：ctx.inject 必须在 provB1.stop() 前回滚副作用，且 host 本身保持 active
    await runtime.unmount("prov-b");
    assert.equal(runtime.getState("host"), "active");
    assert.deepEqual(log, [
      "host:activate",
      "child:activate",
      "inject:enter:B1",
      "inject:leave:B1:aborted=true",
      "provB1:stop"
    ]);

    // 挂载 provB2：ctx.inject 自动重新激活
    await runtime.mount(provB2);
    assert.deepEqual(log.slice(-1), ["inject:enter:B2"]);

    // 卸载 host：同时清理 ctx.inject 与子插件 sub-child
    await runtime.unmount("host");
    assert.equal(runtime.getState("host"), "disposed");
    assert.equal(runtime.getState("sub-child"), "disposed");
    assert.ok(log.includes("inject:leave:B2:aborted=true"));
    assert.ok(log.includes("child:dispose"));

    await runtime.shutdown();
  });

  await t.test("18. 事务性热重载 reload() 激活失败自动回滚至旧版本", async () => {
    const runtime = new PluginRuntime(silentLogger);
    let brokenCleaned = false;
    const seen: string[] = [];

    const provV1: PluginDefinition = {
      id: "prov",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        ctx.provide(ServiceAKey, { value: "v1-stable" });
      }
    };

    const brokenV2: PluginDefinition = {
      id: "prov",
      version: "2.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        ctx.onDispose(() => {
          brokenCleaned = true;
        });
        ctx.provide(ServiceAKey, { value: "v2-partial" });
        throw new Error("新版本初始化失败");
      }
    };

    const consumer: PluginDefinition = {
      id: "consumer",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceAKey],
      activate(ctx) {
        seen.push(ctx.get(ServiceAKey).value);
      }
    };

    await runtime.mount(provV1);
    await runtime.mount(consumer);
    assert.deepEqual(seen, ["v1-stable"]);

    await assert.rejects(() => runtime.reload(brokenV2), /已回滚至旧版本.*新版本初始化失败/);
    assert.equal(brokenCleaned, true);
    assert.equal(runtime.getState("prov"), "active");
    assert.equal(runtime.getState("consumer"), "active");
    assert.equal(runtime.getService(ServiceAKey).value, "v1-stable");
    assert.deepEqual(seen, ["v1-stable", "v1-stable"]);

    await runtime.shutdown();
  });

  await t.test("19. 激活失败插件在 startAll 失败后释放已登记资源", async () => {
    const runtime = new PluginRuntime(silentLogger);
    let cleaned = false;

    const broken: PluginDefinition = {
      id: "broken-cleanup",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        ctx.onDispose(() => {
          cleaned = true;
        });
        throw new Error("激活失败");
      }
    };

    await assert.rejects(() => runtime.startAll([{ plugin: broken }]), /激活失败/);
    assert.equal(cleaned, true);
    assert.equal(runtime.getState("broken-cleanup"), "failed");
    await runtime.shutdown();
  });

  await t.test("20. P23 热重载状态快照保活：onSaveState / getRestoredState 在成功重载与失败回滚时均保留状态", async () => {
    const runtime = new PluginRuntime(silentLogger);
    let currentValue = "init";

    const createStateful = (version: string, shouldFail = false): PluginDefinition => ({
      id: "stateful",
      version,
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        if (shouldFail) {
          throw new Error("v3 激活故障");
        }
        const restored = ctx.getRestoredState?.<{ count: number }>();
        let count = restored?.count ?? 0;
        ctx.onSaveState?.(() => ({ count }));
        ctx.provide(ServiceAKey, {
          get value() {
            count += 1;
            currentValue = `${version}:${count}`;
            return currentValue;
          }
        });
      }
    });

    await runtime.mount(createStateful("v1"));
    assert.equal(runtime.getService(ServiceAKey).value, "v1:1");
    assert.equal(runtime.getService(ServiceAKey).value, "v1:2");

    // 1) 成功 reload 到 v2：延续 count=2 -> 3
    await runtime.reload(createStateful("v2"));
    assert.equal(runtime.getService(ServiceAKey).value, "v2:3");

    // 2) reload 到损坏的 v3：回滚到 v2 且仍保留 count=3 -> 4
    await assert.rejects(() => runtime.reload(createStateful("v3", true)), /已回滚至旧版本/);
    assert.equal(runtime.getService(ServiceAKey).value, "v2:4");

    await runtime.shutdown();
  });

  await t.test("21. 防故障加固：opQueue 重入死锁拦截、激活/监听器超时与 shutdown 有界退场", async () => {
    const errors: string[] = [];
    const runtime = new PluginRuntime({
      loggerFactory: (id) => ({
        info: () => {},
        warn: () => {},
        error: (msg) => errors.push(`[${id}] ${msg}`)
      }),
      activateTimeoutMs: 60,
      stopTimeoutMs: 60,
      disposeTimeoutMs: 60,
      listenerTimeoutMs: 60
    });

    // 21a. 同步重入 mount() 不得死锁，应立即拒绝并返回 RUNTIME_REENTRANCY
    let reentrantErr: unknown;
    const reentrantPlugin = definePlugin({
      id: "reentrant-bad",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      async activate() {
        try {
          await runtime.mount(
            definePlugin({
              id: "inner",
              version: "1.0.0",
              apiVersion: PLUGIN_API_VERSION,
              activate() {}
            })
          );
        } catch (err) {
          reentrantErr = err;
        }
      }
    });
    await runtime.mount(reentrantPlugin);
    assert.equal(isLinEdaError(reentrantErr, "RUNTIME_REENTRANCY"), true);

    // 21b. 挂起的 activate() 应按 activateTimeoutMs 超时失败并释放锁，不卡死 shutdown()
    const hungActivate = definePlugin({
      id: "hung-activate",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate() {
        return new Promise<void>(() => {});
      }
    });
    await assert.rejects(() => runtime.mount(hungActivate), /超时/);
    assert.equal(runtime.getState("hung-activate"), "failed");

    // 21c. 抛错与挂起的事件监听器应上报到宿主 logger，而非静默吞噬或卡死派发
    let emitterCtx: PluginContext | undefined;
    const listenerPlugin = definePlugin({
      id: "bad-listener",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        emitterCtx = ctx;
        ctx.on("demo:ping", () => {
          throw new Error("listener-boom");
        });
        ctx.on("demo:ping", () => new Promise<void>(() => {}));
      }
    });
    await runtime.mount(listenerPlugin);
    await emitterCtx!.emit("demo:ping", {});
    assert.ok(errors.some((e) => e.includes("[bad-listener]") && e.includes("listener-boom")));
    assert.ok(errors.some((e) => e.includes("[bad-listener]") && e.includes("超时")));

    // 21d. 挂起的 stop() 应按 stopTimeoutMs 兜底结束，保证 shutdown() 有界完成
    const hungStop = definePlugin({
      id: "hung-stop",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate() {},
      stop() {
        return new Promise<void>(() => {});
      }
    });
    await runtime.mount(hungStop);
    const shut = await runtime.shutdown();
    assert.ok(shut.errors.some((e) => isLinEdaError(e, "TIMEOUT")));
  });

  await t.test("22. 防故障加固：ctx.plugin() 冲突失败不得卸载既有插件、runtime:* 禁止伪造、Scope 释放防泄漏与关闭后访问守卫", async () => {
    const runtime = new PluginRuntime(silentLogger);
    let savedCtx: PluginContext | undefined;

    const corePlugin = definePlugin({
      id: "protected-core",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ServiceAKey],
      activate(ctx) {
        ctx.provide(ServiceAKey, { value: "core-live" });
      }
    });
    await runtime.mount(corePlugin);

    // 劣质插件尝试用 ctx.plugin() 覆盖同名既有插件，卸载时绝不能波及 protected-core
    const hijacker = definePlugin({
      id: "hijacker",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ServiceAKey],
      activate(ctx) {
        savedCtx = ctx;
        // 通过异步调用 ctx.plugin 模拟运行期冲突挂载
        ctx.on("trigger:hijack", () => {
          ctx.plugin(
            definePlugin({
              id: "protected-core",
              version: "9.9.9",
              apiVersion: PLUGIN_API_VERSION,
              activate() {}
            })
          );
        });
      }
    });
    await runtime.mount(hijacker);
    await savedCtx!.emit("trigger:hijack", {});
    await new Promise((r) => setTimeout(r, 15));

    // 禁止插件伪造 runtime:* 系统命名空间事件
    await assert.rejects(
      () => savedCtx!.emit("runtime:service:disposing", { serviceId: ServiceAKey.id, ownerId: "fake" }),
      (err: unknown) => isLinEdaError(err, "EVENT_NAMESPACE_RESERVED")
    );

    // 卸载 hijacker 后，protected-core 必须依然保持 active
    await runtime.unmount("hijacker");
    assert.equal(runtime.getState("protected-core"), "active");
    assert.equal(runtime.getService(ServiceAKey).value, "core-live");

    // Scope 关闭后，迟到的 ctx.get / ctx.getOptional 必须抛 SCOPE_CLOSED，ctx.has 返回 false
    assert.equal(savedCtx!.has(ServiceAKey), false);
    assert.throws(
      () => savedCtx!.get(ServiceAKey),
      (err: unknown) => isLinEdaError(err, "SCOPE_CLOSED")
    );
    assert.throws(
      () => savedCtx!.getOptional(ServiceAKey),
      (err: unknown) => isLinEdaError(err, "SCOPE_CLOSED")
    );

    // PluginScope 手动释放应立即摘除条目，避免长驻插件内存增长
    const scope = new PluginScope("mem-check");
    for (let i = 0; i < 100; i += 1) {
      const dispose = scope.add(() => {});
      dispose();
    }
    assert.equal(scope.activeCount, 0);

    await runtime.shutdown();
  });

  await t.test("23. 契约协同：definePlugin / 命名导出适配、reload 单次配置校验、startAll 唤醒 ctx.inject 与 ToolDefinition.metadata.readOnly", async () => {
    // 23a. adaptPluginModule 一致支持 definePlugin / export const plugin / export function createPlugin
    const tagged = definePlugin({
      id: "native-tagged",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate() {}
    });
    assert.equal(adaptPluginModule({ default: tagged }, "fb").id, "native-tagged");
    assert.equal(adaptPluginModule({ plugin: tagged }, "fb").id, "native-tagged");
    assert.equal(adaptPluginModule({ createPlugin: () => tagged }, "fb").id, "native-tagged");

    // 23b. reload() 中 validateConfig 仅执行一次
    const rt1 = new PluginRuntime(silentLogger);
    let validateCount = 0;
    const mk = (ver: string) =>
      definePlugin({
        id: "once-validate",
        version: ver,
        apiVersion: PLUGIN_API_VERSION,
        validateConfig(raw) {
          validateCount += 1;
          return raw;
        },
        activate() {}
      });
    await rt1.mount(mk("1.0.0"), { a: 1 });
    validateCount = 0;
    await rt1.reload(mk("2.0.0"), { a: 2 });
    assert.equal(validateCount, 1);
    await rt1.shutdown();

    // 23c. startAll 中 policy-mode 通过 ctx.inject([ToolRegistryKey]) 自动感知新注册的只读元数据工具
    const rt2 = new PluginRuntime(silentLogger);
    const customReadOnlyToolPlugin = definePlugin({
      id: "custom-readonly-meta",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ToolRegistryKey],
      activate(ctx) {
        ctx.onDispose(
          ctx.get(ToolRegistryKey).register({
            name: "my_custom_inspect",
            description: "声明了 metadata.readOnly 的内置工具",
            metadata: { readOnly: true, category: "tool" },
            parameters: { type: "object", properties: {} },
            async execute() {
              return "ok";
            }
          })
        );
      }
    });
    await rt2.startAll([
      { plugin: createModeManagerPlugin() as PluginDefinition<unknown>, config: { defaultMode: "plan" } },
      { plugin: createModePolicyPlugin() as PluginDefinition<unknown>, config: {} },
      { plugin: createToolsPlugin() as PluginDefinition<unknown>, config: {} },
      { plugin: customReadOnlyToolPlugin as PluginDefinition<unknown>, config: {} }
    ]);
    const policy = rt2.getService(PolicyServiceKey);
    assert.equal((await policy.evaluate("my_custom_inspect", {})).decision, "allow");
    await rt2.shutdown();
  });
});
