/**
 * v0.4.63：前台长轮询（/wait）、单条确认（/ack）与客户端环境判据。
 *
 * ## 为什么这些断言值得写
 *
 * 这轮改动踩到两个**只有跑起来才会暴露**的坑，都必须锁住：
 *
 *   ① `/wait` 的 25 秒兜底定时器没有 unref → 一个挂着的请求会吊住
 *      整个 Node 进程不退出（`npm test` 跑了 10 分钟不止）。
 *   ② 客户端在挂载时无条件启动轮询 → `client-bundle.test.mjs` 真实执行
 *      factory 时发出了真 fetch + 无限 setTimeout → 同样卡死。
 *
 * 这两条都不是"逻辑写错"，而是**生命周期没管住**，静态读代码很难发现。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = readFileSync(join(ROOT, 'lib/session-bridge.js'), 'utf8');
const CLIENT = readFileSync(join(ROOT, 'lib/client.js'), 'utf8');
const INDEX = readFileSync(join(ROOT, 'lib/index.js'), 'utf8');

// ══ W1-W3：/wait 的生命周期 ═════════════════════════════════════════════
test('W1: /wait 的兜底定时器必须 unref（否则吊住进程）', () => {
  assert.match(BRIDGE, /WAIT_TIMEOUT_MS/, '必须有超时常量');
  // 从**使用处**（setTimeout 那一行）切片，不能从常量定义处切 ——
  // 常量在文件上方，切片会落空。
  const i = BRIDGE.indexOf('setTimeout(() => settleWaiter(w, 204), WAIT_TIMEOUT_MS)');
  assert.ok(i > 0, '应能找到挂起定时器');
  const seg = BRIDGE.slice(i, i + 500);
  assert.match(seg, /typeof t\.unref === 'function'/, '必须显式 unref');
});

test('W2: 客户端断开时要摘掉挂起项（防死引用堆积）', () => {
  assert.match(BRIDGE, /res\.once\('close', \(\) => settleWaiter\(w, 204\)\)/,
    '必须监听 close 并结算 waiter —— 否则刷新/关页面会留下永远不结束的响应');
});

test('W3: 插件卸载时结束所有挂起响应', () => {
  assert.match(BRIDGE, /function disposeAllWaiters\(\)/, 'bridge 要提供 disposeAllWaiters');
  assert.match(BRIDGE, /disposeAllWaiters \};|disposeAllWaiters\b.*return/, '必须导出');
  assert.match(INDEX, /bridge\.disposeAllWaiters\(\)/,
    'index.js 的卸载清理里必须调用 —— 否则热重载后旧连接永远等不到响应');
});

// ══ W4-W5：/ack 只摘一条 ════════════════════════════════════════════════
test('W4: /ack 只移除指定会话，不清空队列', () => {
  const seg = BRIDGE.slice(BRIDGE.indexOf("if (isAck)"), BRIDGE.indexOf("if (isWait)"));
  assert.match(seg, /pending\.filter\(\(e\) => e\.sessionId !== sid\)/,
    '必须只过滤掉那一条；像 /consume 那样整体清空会让你切回来时丢掉其余的');
  assert.doesNotMatch(seg, /pending = \[\];/, 'ack 不得清空整个队列');
});

test('W5: /ack 是写操作（要进 isWriteRoute，否则绕过 Origin 检查）', () => {
  assert.match(INDEX, /\|\| head === 'ack'/, '/ack 会改队列，必须按写操作做来源检查');
});

// ══ W6-W10：旧前台长轮询与 5 秒轮询已退役，改为 SSE 实时精准跳转 ══════════
test('W6: 客户端已退役旧前台长轮询（无 foregroundPollLoop / 无 5 秒探活）', () => {
  assert.doesNotMatch(CLIENT, /function foregroundPollLoop/, 'foregroundPollLoop 应已退役');
  assert.doesNotMatch(CLIENT, /IDLE_RECHECK_MS/, '5 秒探活轮询应已退役');
  assert.doesNotMatch(CLIENT, /function startForegroundPoll/, 'startForegroundPoll 应已退役');
});

test('W7: 客户端通过现成 SSE 通道接收 jump 实时推送', () => {
  assert.match(CLIENT, /if \(msg\.type === 'jump' && msg\.sessionId\)/, 'SSE 应处理 jump 消息');
  assert.match(CLIENT, /startAudioChannel\(ctx, jumpApi && jumpApi\.onSseJump\)/, 'applyInner 应把 onSseJump 接入 SSE 通道');
});

test('W8: SSE 跳转与兜底跳转之间有去重保护（防连跳两次）', () => {
  assert.match(CLIENT, /function jumpOnce\(sid, via\)/, '应有 jumpOnce 统一去重');
  assert.match(CLIENT, /sid === lastJumpSid && now - lastJumpAt < 1500/, '1.5s 内同会话不重复跳');
});

test('W9: 跳转后自动清理服务端 pending-jump，避免聚焦时再跳一次', () => {
  const seg = CLIENT.slice(CLIENT.indexOf('function onSseJump(sid)'), CLIENT.indexOf('function tryTopJump()'));
  assert.match(seg, /fetchPendingJump\(\)/, 'SSE 跳转后应顺手消费服务端 pendingJump');
});

test('W10: 客户端上报窗口聚焦与当前会话 ID，供前台免打扰使用', () => {
  assert.match(CLIENT, /function getActiveSessionId\(ctx\)/, '应有当前会话 ID 读取逻辑');
  assert.match(CLIENT, /focused: isFocused/, 'audio/visible 应上报 focused 状态');
  assert.match(CLIENT, /activeSessionId: getActiveSessionId\(ctx\)/, 'audio/visible 应上报 activeSessionId');
});
