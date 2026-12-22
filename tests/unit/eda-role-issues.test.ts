import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewIssues, issueSignature, schematicFacts } from '../../src/eda/workflow/role-issues.ts';

test('reviewIssues blocks legacy electrical and unrelated PRE009 issues', () => {
  const result = reviewIssues([
    'Type-C 输入保护：USB_5V 网络缺少 VBUS TVS。',
    'PRE009: J2 缺少板边约束。',
    'PRE009: J1 缺少板边约束。',
  ], true);
  assert.equal(result.blockers.length, 3);
  assert.deepEqual(result.deferred, []);
});

test('明确的板边机械项按位号移交，非 USB 接口仍需拦截电气故障', () => {
  const edge = 'PRE009 CN7 侧插排线座尚未设置 pcb.edgeAccess';
  assert.equal(reviewIssues([edge], true).deferred.length, 1);
  assert.equal(reviewIssues([edge + ' 且引脚错误'], true).blockers.length, 1);
  assert.equal(reviewIssues([edge], false).blockers.length, 1);
});

test('reviewIssues defers explicit schematic USB-C edge access intent', () => {
  const result = reviewIssues([
    'PRE009: J1 USB-C 插口缺少板边约束；需求要求充电口在板边可插拔，需补充 pcb.edgeAccess 后由 PCB 验证。',
  ], true);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.deferred.length, 1);
});

test('reviewIssues separates structured severities and returns suggestions', () => {
  const result = reviewIssues([
    { severity: 'blocker', code: 'ELECTRICAL', ref: 'U1', message: 'missing connection' },
    { severity: 'deferred', code: 'PRE009', ref: 'J1', message: 'USB-C 缺少板边约束 pcb.edgeAccess' },
    { severity: 'suggestion', code: 'STYLE', ref: 'R1', message: 'align parts' },
  ], true);
  assert.equal(result.blockers.length, 1);
  assert.equal(result.deferred.length, 1);
  assert.equal(result.suggestions.length, 1);
});

test('issueSignature ignores issue ordering', () => {
  assert.equal(issueSignature(['PRE009 J1 edge', 'TVS missing']), issueSignature(['TVS missing', 'PRE009 J1 edge']));
});

test('已批准的 USB-C 尚未锁定意见转 PCB，混合故障、明确阻断和布局阶段仍拦截', () => {
  const edge = 'USB-C 受电插口 J1 尚未锁定板边约束/edgeAccess。原理图阶段可接受，PCB 阶段需核验插口面中心。';
  const item = { severity: 'deferred', code: 'PRE009', ref: 'J1', message: edge };
  assert.equal(reviewIssues([item], true).deferred.length, 1);
  assert.equal(reviewIssues([item], false).blockers.length, 1);
  assert.equal(reviewIssues([{ ...item, severity: 'blocker' }, 'PRE009 ' + edge + ' CC1 漏接'], true).blockers.length, 2);
});

test('原理图审核仅延期明确的板边机械约束', () => {
  const edge = 'PRE009 J1 已核对 VBUS/GND/CC1/CC2 连接及 ESD 保护；但插口面中心、板边距、出线方向和插拔净空尚未在本阶段锁定。按 PRE009 转 PCB 阶段补齐 pcb.edgeAccess 并核验，不阻断原理图。';
  assert.equal(reviewIssues([edge], true).deferred.length, 1);
  assert.equal(reviewIssues([edge], false).blockers.length, 1);
  assert.equal(reviewIssues([edge + ' CC1 漏接'], true).blockers.length, 1);
  assert.equal(reviewIssues(['PRE009 J1 USB-C VBUS 短路，板边约束尚未锁定'], true).blockers.length, 1);
});

test('同页标签事实可解除端口样式误报，真实跨页端口与电气故障仍阻断', () => {
  const facts = {
    sheetCount: 1,
    sameSheetNetLabels: ['CHRG_N', 'OUT555'].map(net => ({ net, sheet: 'P1' })),
    crossSheetNetPorts: []
  };
  const issue = 'SCH_NETPORT P1 实际 design.sch.flags 中仍保留 kind="port" 的跨页端口（CHRG_N、OUT555），请改为同页 NetLabel。';
  assert.equal(reviewIssues([issue], true, facts).blockers.length, 0);
  assert.equal(reviewIssues([issue], true).blockers.length, 1);
  assert.equal(reviewIssues([issue], true, { ...facts, crossSheetNetPorts: [{ net: 'OUT555', sheet: 'P1' }] }).blockers.length, 1);
  assert.equal(reviewIssues([issue + ' OUT555 漏接'], true, facts).blockers.length, 1);
  assert.equal(reviewIssues(['ELECTRICAL U1 VBUS 短路'], true, facts).blockers.length, 1);
});

test('原理图事实从实际数据提取并区分同页与跨页', () => {
  const facts = schematicFacts({
    sheets: ['P1', 'P2'],
    sch: { flags: [
      { kind: 'port', net: 'LINK', sheet: 'P1', x: 0, y: 0 },
      { kind: 'port', net: 'LINK', sheet: 'P2', x: 0, y: 0 }
    ] }
  });
  assert.equal(facts.sheetCount, 2);
  assert.equal(facts.crossSheetNetPorts.length, 2);
});
