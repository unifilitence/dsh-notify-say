/**
 * 「长任务进度提醒」与「卡住等人穿透」的行为测试 —— v0.6.2。
 *
 * ## 这个文件在防什么
 *
 * 用户 2026-11-29 提的两件事，本质都是**"该响的没响 / 不该响的乱响"**：
 *
 *   ① 进度提醒和后台复查原本焊在一起 → 嫌吵只能整块关掉空闲门，
 *      连"宿主漏发结束事件时补播完成"一起丢掉。
 *   ② 子代理弹审批 / 提问题时被 `subagents=false` 静默过滤 →
 *      子代理等人、主会话等子代理，两边互等，用户一点动静都没有。
 *
 * 两条都属于**行为级契约**：读源码正则看不出"到底响没响"，必须真跑一遍
 * apply() + 事件流，看插件最终传给 ps1 的 `-Kind`。
 *
 * ## 观测手段
 *
 * 与 `ptc-question.test.mjs` 同款：`--import` loader 把 `node:child_process`
 * 换成记录型假实现 → `spawn()` 只把参数记进 `globalThis.__SPAWN_CALLS`。
 * 断言的是**用户会不会听见**（`-Kind chime` / `-Kind done` / `-Kind approval`），
 * 不是日志措辞（改文案不该红，改行为该红）。
 *
 * ## 时间怎么不真等
 *
 * 空闲门超时用 `idleGateTimeoutSeconds: 0.03`（30ms，normalizeConfig 接受秒的小数）
 * 缩到可观测范围；静默期用 `idleGateQuietMs: 0` 让"变空闲"立刻兑现。
 * 「挂满 600 秒」不真等 —— 挂起后把 `Date.now` 往前拨 700 秒，
 * 判据读的是 `suspendedAt` 与当前时刻之差，拨表等价于真等。
 *
 * ⚠️ 运行方式：本文件需要 loader，**不能用默认 `node --test`**（否则用例全 skip）。
 *   npm run test:reminder
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ⚠️ 必须在 import lib/index.js **之前**把 DSH_HOME 指到空目录：
// 插件会读 `$DSH_HOME/storages/dsh-notify-say/config.json` 作为运行时覆盖层，
// 优先级高于 apply() 传入的 config —— 用真实 DSH_HOME 的话，用户只要在 GUI 里
// 动过这些开关，本文件的断言就会红。
const ISOLATED_HOME = mkdtempSync(join(tmpdir(), 'notify-reminder-home-'));
process.env.DSH_HOME = ISOLATED_HOME;
process.on('exit', () => {
  try { rmSync(ISOLATED_HOME, { recursive: true, force: true }); } catch { /* best effort */ }
});

// ⚠️ 显式关闭注册表访问（`test/protocol-ownership.test.mjs` 的 I7 会检查这一行）。
process.env.DSH_NOTIFY_NO_REGISTRY = '1';

const SKIP = !process.env.DSH_ROUTE_LOADER && '需 npm run test:reminder（带 --import loader）；默认 node --test 跳过';

/** 造最小 ctx 替身（与 wiring / ptc-question 同款，额外支持注入 services）。 */
function mkCtx(services = {}) {
  const handlers = new Map();
  return {
    handlers,
    services,
    on(name, fn) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); },
    get(name) { return services[name]; },
    effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d(); }; },
    emit(name, ...args) { for (const fn of handlers.get(name) || []) fn(...args); },
  };
}

/**
 * 假的 turnBoundary 投影。
 *
 * ⚠️ 不提供它会怎样：`turnBoundaryOf()` 返回 null → `gateHoldReason` 判
 * `turn-boundary-unavailable` → **挂起项永不放行**（这是刻意的保守保守设计：
 * 读不到状态不算完成）。所以凡是要走"变空闲后补播"的用例，都必须给这个桩，
 * 否则测到的是"读不到投影"，而不是被测的进度提醒逻辑。
 */
function mkProjections({ openTurnStartSeq = null, lastTurn = 1 } = {}) {
  return {
    stateOf: (session, key) => {
      if (key === 'turnBoundary') return { openTurnStartSeq, lastTurn };
      if (key === 'title') return session && session.header && session.header.title;
      return undefined;
    },
  };
}

function mkAgent(id, { origin, parentSession, status = 'idle' } = {}) {
  return { id, status, session: { id, header: { id, origin, parentSession } } };
}

/** 从记录的 spawn 调用里取出所有传给 ps1 的 -Kind 值。 */
function kindsOf(calls) {
  const out = [];
  for (const c of calls || []) {
    const args = Array.isArray(c.args) ? c.args : [];
    const i = args.indexOf('-Kind');
    if (i >= 0 && i + 1 < args.length) out.push(String(args[i + 1]));
  }
  return out;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 起一次插件实例并跑 `body`，返回期间的 -Kind 列表。
 *
 * 默认配置刻意把时间压到毫秒级：
 *   · idleGateTimeoutSeconds: 0.03 → 30ms 后走超时复查
 *   · idleGateQuietMs: 0          → 变空闲立刻兑现，不真等 1.5 秒
 */
async function withPlugin(cfg, body, services = {}) {
  const { apply } = await import('../lib/index.js');
  const ctx = mkCtx(services);
  globalThis.__SPAWN_CALLS = [];
  apply(ctx, {
    voice: true, volume: 0, showToast: true,
    idleGateTimeoutSeconds: 0.03, idleGateQuietMs: 0,
    ...cfg,
  });
  const out = await body(ctx);
  return { kinds: kindsOf(globalThis.__SPAWN_CALLS), out };
}

/**
 * 把一个会话推进到「挂起等待子代理」状态。
 *
 * 顺序有讲究：先 turn/end completed（写 lastTurnEnd），再 running→idle 边沿
 * （这是主触发点）。反过来走的是另一条路径，测不到挂起。
 */
function suspend(ctx, main) {
  ctx.emit('session/event', main.session, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  });
  main.status = 'idle';
  ctx.emit('agent/status', { agent: main, status: 'running' });
  ctx.emit('agent/status', { agent: main, status: 'idle' });
}

test('R0: loader stub 生效（否则本文件的断言无意义）', { skip: SKIP }, () => {
  assert.equal(globalThis.__STUB_CHILD_PROCESS__, true, 'stub 未生效：必须用 npm run test:reminder 跑');
});

// ── ① =0：一句话都不发，但后台复查照跑、变空闲仍补播「完成」 ────────────────
test('R1: longRunningReminderSeconds=0 → 超时不发 chime；后续变空闲仍 flush 播 done', { skip: SKIP }, async () => {
  const main = mkAgent('main-r1', { status: 'running' });
  const child = mkAgent('child-r1', { origin: 'subagent', parentSession: 'main-r1', status: 'running' });
  const agents = { list: () => [main, child], get: (id) => (id === 'main-r1' ? main : undefined) };

  const { kinds } = await withPlugin({ longRunningReminderSeconds: 0 }, async (ctx) => {
    suspend(ctx, main);
    // 等过期：复查仍忙，但提醒已关 → 不能有任何声音
    await wait(120);

    // 子代理干完 → 重估 → 兑现「完成」
    child.status = 'idle';
    ctx.emit('agent/status', { agent: child, status: 'idle' });
    await wait(60);
  }, { agents, sessionProjections: mkProjections() });

  assert.equal(kinds.includes('chime'), false,
    `关掉进度提醒后不得发进度 chime，实际 ${JSON.stringify(kinds)}`);
  assert.deepEqual(kinds, ['done'],
    `后台复查必须照旧补播「完成」——这正是"解耦"的核心，实际 ${JSON.stringify(kinds)}`);
});

// ── ② >0 且挂满阈值：恰好一次 chime ────────────────────────────────────────
test('R2: longRunningReminderSeconds=600 + 挂满 600 秒 → 恰好一次 chime', { skip: SKIP }, async () => {
  const main = mkAgent('main-r2', { status: 'running' });
  const child = mkAgent('child-r2', { origin: 'subagent', parentSession: 'main-r2', status: 'running' });
  const agents = { list: () => [main, child], get: (id) => (id === 'main-r2' ? main : undefined) };

  const realNow = Date.now;
  const { kinds, out } = await withPlugin({ longRunningReminderSeconds: 600 }, async (ctx) => {
    suspend(ctx, main);
    // 拨表 = 真等 700 秒（判据读 suspendedAt 与当前时刻之差）
    Date.now = () => realNow() + 700_000;
    await wait(120);
    // 再等一轮，确认"最多一次"不会被第二轮复查放大
    await wait(120);
    Date.now = realNow;
    return { kinds: kindsOf(globalThis.__SPAWN_CALLS) };
  }, { agents, sessionProjections: mkProjections() });
  Date.now = realNow;

  const chimes = kinds.filter((k) => k === 'chime');
  assert.equal(chimes.length, 1,
    `挂满阈值应恰好发一次进度提醒，实际 ${JSON.stringify(out.kinds)}`);
  assert.equal(kinds.includes('done'), false,
    '还忙的时候绝不能播「完成」（那才是误播）');
});

// ── ③ 未到阈值：不发 ───────────────────────────────────────────────────────
test('R3: longRunningReminderSeconds=600 但只挂了 30ms → 不发（阈值真的生效）', { skip: SKIP }, async () => {
  const main = mkAgent('main-r3', { status: 'running' });
  const child = mkAgent('child-r3', { origin: 'subagent', parentSession: 'main-r3', status: 'running' });
  const agents = { list: () => [main, child], get: (id) => (id === 'main-r3' ? main : undefined) };

  const { kinds } = await withPlugin({ longRunningReminderSeconds: 600 }, async (ctx) => {
    suspend(ctx, main);
    await wait(120);
  }, { agents, sessionProjections: mkProjections() });

  assert.deepEqual(kinds, [],
    `没到阈值就不该响，实际 ${JSON.stringify(kinds)}`);
});

// ── ④ 卡住等人的信号穿透 subagents=false；完成仍被过滤 ────────────────────
test('R4: subagents=false 时子代理的审批照样提醒（穿透），正文带会话标题', { skip: SKIP }, async () => {
  const child = mkAgent('child-r4', { origin: 'subagent', parentSession: 'main-r4', status: 'running' });
  const agents = { list: () => [child], get: () => undefined };
  const titles = { get: () => ({ title: '重构通知' }) };

  const { kinds } = await withPlugin({ subagents: false }, async (ctx) => {
    ctx.emit('session/event', child.session, {
      type: 'approval/asked',
      data: { id: 'ap-r4-1', toolName: 'bash', reason: 'rm -rf build' },
    });
    await wait(30);
  }, { agents, sessionTitle: titles });

  assert.deepEqual(kinds, ['approval'],
    `子代理的审批必须穿透 subagents=false（否则人不在就永远解不开），实际 ${JSON.stringify(kinds)}`);
});

test('R5: subagents=false 时子代理的「完成」仍被过滤（穿透只针对等人信号）', { skip: SKIP }, async () => {
  const child = mkAgent('child-r5', { origin: 'subagent', parentSession: 'main-r5', status: 'running' });
  const agents = { list: () => [child], get: () => undefined };

  const { kinds } = await withPlugin({ subagents: false, notifyOnSubagentError: false }, async (ctx) => {
    ctx.emit('session/event', child.session, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    });
    child.status = 'idle';
    ctx.emit('agent/status', { agent: child, status: 'running' });
    ctx.emit('agent/status', { agent: child, status: 'idle' });
    await wait(60);
  }, { agents, sessionProjections: mkProjections() });

  assert.deepEqual(kinds, [],
    `子代理的完成仍应被 subagents=false 过滤（完成可合并），实际 ${JSON.stringify(kinds)}`);
});

test('R6: notifyOnApproval=false 时子代理审批也不播（穿透不等于无视开关）', { skip: SKIP }, async () => {
  const child = mkAgent('child-r6', { origin: 'subagent', parentSession: 'main-r6', status: 'running' });
  const agents = { list: () => [child], get: () => undefined };

  const { kinds } = await withPlugin({ subagents: false, notifyOnApproval: false }, async (ctx) => {
    ctx.emit('session/event', child.session, {
      type: 'approval/asked',
      data: { id: 'ap-r6-1', toolName: 'bash' },
    });
    await wait(30);
  }, { agents, sessionTitle: { get: () => ({ title: '重构通知' }) } });

  assert.deepEqual(kinds, [], `关掉审批提醒后不得播，实际 ${JSON.stringify(kinds)}`);
});
