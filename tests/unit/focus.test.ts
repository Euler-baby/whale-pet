import { describe, it, expect, vi } from 'vitest'
import { rmSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { targetOf, newerFocus, focusFileSchema, durationsSchema } from '@shared/focus'
import type { FocusAction, FocusFile, FocusSnapshot } from '@shared/focus'
import { createFocusTimer } from '../../src/main/services/focus-timer'
import { createFocusStore } from '../../src/main/services/focus-store'
import { createFocusNotice } from '../../src/main/services/focus-notice'

function fixture() {
  let now = 0
  let disk: FocusFile | null = null
  let fail = false
  const completed: FocusSnapshot[] = []
  const store = {
    read: () => disk,
    write: (s: FocusFile) => {
      if (fail) throw Error('disk')
      disk = s
    },
  }
  const timer = createFocusTimer(
    store,
    (s, done) => {
      if (done) completed.push(s)
    },
    () => now,
  )
  return {
    timer,
    store,
    completed,
    advance: (ms: number) => {
      now += ms
    },
    fault: (value: boolean) => {
      fail = value
    },
    act: (op: FocusAction) => timer.command(op, targetOf(timer.snapshot())),
    config: (focusMinutes: number, breakMinutes: number) =>
      timer.command('configure', targetOf(timer.snapshot()), { focusMinutes, breakMinutes }),
  }
}
describe('专注单一时钟', () => {
  it('重复旧命令和跨阶段请求不会改变新会话，暂停和配置互不影响', () => {
    const { timer, advance, act, config, completed } = fixture()
    expect(timer.snapshot().durations).toEqual({ focusMinutes: 25, breakMinutes: 5 })
    const idle = targetOf(timer.snapshot())
    for (let i = 0; i < 100; i++) timer.command('start', idle)
    expect(timer.snapshot().revision).toBe(1)
    advance(2000)
    expect(act('pause').remainingMs).toBe(1498000)
    advance(300000)
    expect(config(180, 60).remainingMs).toBe(1498000)
    expect(act('resume').durationMs).toBe(1500000)
    advance(1498000)
    expect(act('pause').phase).toBe('awaiting-break')
    const task = timer.snapshot()
    expect(act('start-break').remainingMs).toBe(3600000)
    expect(timer.command('stop', targetOf(task)).phase).toBe('resting')
    advance(200)
    expect(act('pause').phase).toBe('paused-break')
    advance(30000)
    expect(act('resume').remainingMs).toBe(3599800)
    advance(9000000)
    for (let i = 0; i < 100; i++) timer.tick()
    expect(completed.map((s) => s.phase)).toEqual(['awaiting-break', 'finished'])
    expect(act('start').durationMs).toBe(10800000)
    expect(act('stop').result).toBe('stopped')
    expect(completed).toHaveLength(2)
  })
  it('早停休息保留专注结果；下一轮需显式开始', () => {
    const { timer, advance, act, config } = fixture()
    config(1, 1)
    act('start')
    advance(60001)
    const done = timer.tick()
    expect(done.phase).toBe('awaiting-break')
    expect(act('start').sessionId).not.toBe(done.sessionId)
    advance(60001)
    timer.tick()
    act('start-break')
    expect(act('stop')).toMatchObject({ focusDone: true, result: 'stopped' })
  })
  it('墙钟跳跃与单调时间独立', () => {
    const { timer, act, advance } = fixture()
    const wall = vi.spyOn(Date, 'now')
    try {
      act('start')
      for (const delta of [3600000, -3600000]) {
        wall.mockReturnValue(100000000 + delta)
        advance(1000)
        const left = timer.tick().remainingMs
        expect(act('pause').remainingMs).toBe(left)
        advance(30000)
        wall.mockReturnValue(100000000 - delta)
        expect(act('resume').remainingMs).toBe(left)
      }
      expect(timer.snapshot().remainingMs).toBe(1498000)
    } finally {
      wall.mockRestore()
    }
  })
  it('运行中异常重启只读最近成功的恢复点，正常退出保存最后一刻', () => {
    const { timer, store, act, advance } = fixture()
    act('start')
    advance(30000)
    timer.tick()
    advance(16000)
    const restart = () => createFocusTimer(store, vi.fn())
    expect(restart().snapshot()).toMatchObject({
      phase: 'paused-focus',
      interrupted: true,
      remainingMs: 1470000,
    })
    const second = restart()
    expect(second.snapshot().interrupted).toBe(true)
    expect(second.command('resume', targetOf(timer.snapshot())).phase).toBe('paused-focus')
    const normal = fixture()
    normal.act('start')
    normal.advance(12345)
    normal.timer.interrupt()
    expect(createFocusTimer(normal.store, vi.fn()).snapshot().remainingMs).toBe(1487655)
  })
  it('读写失败保护原文件，到期失败停零，重试只提交一次', () => {
    const { timer, store, advance, act, fault, completed } = fixture()
    fault(true)
    expect(act('start').phase).toBe('idle')
    fault(false)
    act('start')
    fault(true)
    expect(createFocusTimer(store, vi.fn()).snapshot().error).toBeTruthy()
    advance(30100)
    expect(timer.tick().error).toBeTruthy()
    expect(act('pause').phase).toBe('focusing')
    advance(1500000)
    expect(timer.tick().remainingMs).toBe(0)
    expect(completed).toHaveLength(0)
    fault(false)
    expect(timer.tick(true).phase).toBe('awaiting-break')
    expect(timer.tick(true).error).toBeNull()
    expect(completed).toHaveLength(1)
  })
  it('挂起时保存失败也冻结，避免后台追赶', () => {
    const f = fixture()
    f.act('start')
    f.advance(2000)
    f.fault(true)
    f.timer.interrupt()
    f.advance(9999999)
    f.fault(false)
    expect(f.timer.tick()).toMatchObject({ phase: 'paused-focus', remainingMs: 1498000 })
  })
  it('新旧快照乱序、丢事件重拉与重载', () => {
    const { timer, act, advance, store } = fixture()
    const bootstrap = timer.snapshot()
    const active = act('start')
    advance(1000)
    const sync = timer.snapshot()
    expect(newerFocus(bootstrap, active)).toBe(true)
    expect(newerFocus(sync, active)).toBe(false)
    expect(newerFocus(active, bootstrap)).toBe(false)
    expect(newerFocus(active, sync)).toBe(true)
    expect(newerFocus(active, createFocusTimer(store, vi.fn()).snapshot())).toBe(false)
  })
  it('空文件、未知版本、阶段非法原样保护', () => {
    const parent = resolve('spike-output')
    mkdirSync(parent, { recursive: true })
    const root = mkdtempSync(join(parent, 'focus-test-'))
    const store = createFocusStore(root)
    try {
      const path = join(root, 'focus.json')
      expect(store.read()).toBeNull()
      const fresh = createFocusTimer(store, vi.fn())
      fresh.command('start', targetOf(fresh.snapshot()))
      expect(store.read()?.phase).toBe('focusing')
      for (const raw of [
        '',
        '{',
        '{"version":2}',
        JSON.stringify({ ...store.read(), remainingMs: 99999999 }),
      ]) {
        writeFileSync(path, raw)
        const protectedTimer = createFocusTimer(store, vi.fn())
        expect(
          protectedTimer.command('start', targetOf(protectedTimer.snapshot())).error,
        ).toBeTruthy()
        expect(readFileSync(path, 'utf8')).toBe(raw)
      }
      expect(focusFileSchema.safeParse({}).success).toBe(false)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
  it('时长边界及非法输入', () => {
    for (const [minutes, rest, ok] of [
      [1, 1, true],
      [180, 60, true],
      [0, 5, false],
      [181, 5, false],
      [5, 61, false],
      [-1, 1, false],
      [1.5, 1, false],
      [1, 0, false],
    ] as const)
      expect(durationsSchema.safeParse({ focusMinutes: minutes, breakMinutes: rest }).success).toBe(
        ok,
      )
  })
})

describe('专注故障边界', () => {
  it('快速重复操作、跨进程和过期命令覆盖全部指令', () => {
    const f = fixture()
    for (const op of ['start', 'pause', 'resume', 'stop'] as const) {
      const target = targetOf(f.timer.snapshot())
      const success = f.timer.command(op, target)
      for (let i = 0; i < 100; i++)
        expect(f.timer.command(op, target).revision).toBe(success.revision)
      expect(success.revision).toBe(target.revision + 1)
    }
  })
  it('命令跨到期先完成，退回的旧消息不覆盖完成结果', () => {
    const f = fixture()
    const start = f.act('start')
    f.advance(1500000)
    const done = f.act('stop')
    expect(done.phase).toBe('awaiting-break')
    expect(newerFocus(done, start)).toBe(false)
    expect(f.timer.tick().revision).toBe(done.revision)
    expect(f.completed).toHaveLength(1)
    expect(createFocusTimer(f.store, vi.fn()).snapshot().phase).toBe('awaiting-break')
  })
  it('早停、休息、暂停和结束退出安静状态', () => {
    const f = fixture()
    expect(f.act('start').quietActive).toBe(true)
    expect(f.act('pause').quietActive).toBe(false)
    expect(f.act('resume').quietActive).toBe(true)
    f.advance(1500000)
    expect(f.timer.tick().quietActive).toBe(false)
    expect(f.act('start-break').quietActive).toBe(false)
    expect(f.act('stop').quietActive).toBe(false)
  })
  it('在每一个恢复点之前崩溃保留上一个已提交值', () => {
    const f = fixture()
    f.act('start')
    for (let i = 0; i < 3; i++) {
      f.advance(29999)
      const disk = f.store.read()
      const restore = createFocusTimer({ read: () => disk, write: vi.fn() }, vi.fn())
      expect(restore.snapshot().remainingMs).toBe(1500000 - 30000 * i)
      f.advance(1)
      f.timer.tick()
      expect(f.store.read()?.remainingMs).toBe(1500000 - 30000 * (i + 1))
    }
  })
})
describe('桌宠完成提示', () => {
  const day = new Date(2026, 9, 1, 12).getTime()
  const night = new Date(2026, 9, 1, 23).getTime()
  function ready() {
    const f = fixture()
    f.act('start')
    f.advance(1500000)
    const send = vi.fn(() => true)
    const deps = { visible: () => true, priorityBusy: () => false, send }
    const notice = createFocusNotice(deps)
    notice.change(f.timer.tick(), true, 0)
    return { notice, deps, send, f }
  }
  it('保留任务气泡12秒、HUD和汇总优先，空闲后只显示6秒一次', () => {
    const { notice, deps, send } = ready()
    for (const at of [0, 11999, 12000, 24000]) {
      deps.priorityBusy = () => true
      notice.tick(at, day)
    }
    expect(send).not.toHaveBeenCalled()
    deps.priorityBusy = () => false
    notice.tick(24001, day)
    notice.tick(24002, day)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(expect.any(String), 6000)
  })
  it('隐藏、DND、超时、换阶段均丢弃，发送失败最多三次', () => {
    for (const reason of ['hidden', 'night', 'expiry', 'start', 'cancel', 'error']) {
      const { notice, deps, send, f } = ready()
      if (reason === 'hidden') deps.visible = () => false
      if (reason === 'start') notice.change(f.act('start'), false, 1)
      if (reason === 'cancel') notice.cancel()
      if (reason === 'error') send.mockReturnValue(false)
      notice.tick(reason === 'expiry' ? 60000 : 0, reason === 'night' ? night : day)
      deps.visible = () => true
      for (let i = 1; i < 6; i++) notice.tick(60000 + i, day)
      expect(send).toHaveBeenCalledTimes(reason === 'error' ? 1 : 0)
      if (reason === 'error') {
        const another = ready()
        another.send.mockReturnValue(false)
        for (let i = 0; i < 10; i++) another.notice.tick(100 * i, day)
        expect(another.send).toHaveBeenCalledTimes(3)
      }
    }
  })
})
