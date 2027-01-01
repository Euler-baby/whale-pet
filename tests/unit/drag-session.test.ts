/**
 * 拖拽会话状态机单测 · Agent-Main（0.4.3 A1）
 *
 * 覆盖 docs/45 §2–§4：偏移公式、4 DIP 阈值、绝对光标/钳制、序号、心跳续租、
 * 物理 helper fail closed、结束顺序（封闭会话→解命中锁→落盘一次）、tombstone/幂等、
 * 旧 move-by 互斥。
 */
import { describe, expect, it } from 'vitest'

import type { Rect } from '@shared/types'

import type {
  NativeMouseProbe,
  NativeMouseSample,
} from '../../src/main/platform/native-mouse-helper'
import type { Point } from '../../src/main/platform/display'
import type { DragSessionDeps } from '../../src/main/services/drag-session'
import { createDragSession } from '../../src/main/services/drag-session'

function makeProbe(initial: NativeMouseSample | null): {
  probe: NativeMouseProbe
  setSample: (sample: NativeMouseSample | null) => void
  setFailed: (failed: boolean) => void
} {
  let sample = initial
  let failed = false
  const probe: NativeMouseProbe = {
    read: () => sample,
    failed: () => failed,
    refresh: () => Promise.resolve(sample),
    stop: () => undefined,
  }
  return {
    probe,
    setSample: (next) => {
      sample = next
    },
    setFailed: (next) => {
      failed = next
    },
  }
}

interface HarnessOptions {
  sample?: NativeMouseSample | null
  cursor?: Point
  bounds?: Rect
  clamp?: (position: Point) => Point
  heartbeatTimeoutMs?: number
}

function harness(options: HarnessOptions = {}) {
  let now = 1000
  let cursor = options.cursor ?? { x: 100, y: 100 }
  let bounds = options.bounds ?? { x: 0, y: 0, width: 320, height: 400 }
  let hitLocked = false
  const events: string[] = []
  const moves: Point[] = []
  let saves = 0
  const { probe, setSample, setFailed } = makeProbe(
    options.sample === undefined ? { down: true, at: now } : options.sample,
  )
  const deps: DragSessionDeps = {
    now: () => now,
    cursor: () => cursor,
    windowBounds: () => bounds,
    windowSize: () => ({ width: bounds.width, height: bounds.height }),
    clamp:
      options.clamp ??
      ((position) => ({
        x: Math.max(0, Math.min(1920 - bounds.width, position.x)),
        y: Math.max(0, Math.min(1080 - bounds.height, position.y)),
      })),
    move: (position) => {
      moves.push(position)
      bounds = { ...bounds, x: position.x, y: position.y }
    },
    savePlacement: () => {
      saves += 1
      events.push('save')
    },
    setHitLock: (locked) => {
      hitLocked = locked
      events.push(`hit:${String(locked)}`)
    },
    probe,
    ...(options.heartbeatTimeoutMs === undefined
      ? {}
      : { heartbeatTimeoutMs: options.heartbeatTimeoutMs }),
  }
  const session = createDragSession(deps)
  return {
    session,
    setNow: (value: number) => {
      now = value
    },
    now: () => now,
    setCursor: (value: Point) => {
      cursor = value
    },
    setBounds: (value: Rect) => {
      bounds = value
    },
    setSample,
    setFailed,
    hitLocked: () => hitLocked,
    moves,
    events,
    saves: () => saves,
  }
}

describe('begin', () => {
  it('物理按下且样本新鲜时接受，保存光标/窗口偏移并上命中锁', () => {
    const h = harness({ cursor: { x: 140, y: 160 } })
    const result = h.session.begin('gesture-1')
    expect(result).toMatchObject({ accepted: true, phase: 'pressed' })
    expect(result.sessionId).toBe('1')
    expect(h.hitLocked()).toBe(true)
    expect(h.session.isActive()).toBe(true)
    expect(h.session.isLegacyMoveAllowed()).toBe(false)
  })

  it('helper 不可用/失败/样本未知/过期/释放 → fail closed', () => {
    const unavailable = harness()
    unavailable.setFailed(true)
    expect(unavailable.session.begin('g').reason).toBe('helper-unavailable')

    const unknown = harness({ sample: null })
    expect(unknown.session.begin('g').reason).toBe('physical-unknown')

    const released = harness({ sample: { down: false, at: 1000 } })
    expect(released.session.begin('g').reason).toBe('physical-released')

    const stale = harness({ sample: { down: true, at: 0 } })
    expect(stale.session.begin('g').reason).toBe('physical-stale')
    expect(stale.session.isActive()).toBe(false)
  })

  it('同一 gesture 幂等返回同一 session；不同 gesture 在有会话时拒绝', () => {
    const h = harness()
    const first = h.session.begin('g1')
    const again = h.session.begin('g1')
    expect(again).toMatchObject({ accepted: true, sessionId: first.sessionId })
    expect(h.session.begin('g2').accepted).toBe(false)
  })
})

describe('update / 阈值 / 钳制 / 序号', () => {
  it('4 DIP 内只 pressed 不移动；超过阈值后按绝对光标 − 偏移移动并 clamp', () => {
    const h = harness({
      cursor: { x: 100, y: 100 },
      bounds: { x: 80, y: 70, width: 320, height: 400 },
    })
    h.session.begin('g')
    // 偏移 O=(20,30)；光标移动 3 DIP 内不拖
    h.setCursor({ x: 102, y: 102 })
    const pressed = h.session.update({
      sessionId: '1',
      clientGestureId: 'g',
      moveSeq: 1,
      buttons: 1,
    })
    expect(pressed).toMatchObject({ accepted: true, phase: 'pressed', dragging: false })
    expect(h.moves).toEqual([])

    h.setCursor({ x: 200, y: 220 })
    const dragging = h.session.update({
      sessionId: '1',
      clientGestureId: 'g',
      moveSeq: 2,
      buttons: 1,
    })
    expect(dragging).toMatchObject({ accepted: true, phase: 'dragging', dragging: true })
    expect(h.moves.at(-1)).toEqual({ x: 180, y: 190 })

    // 目标超屏 → clamp 到 display 范围
    h.setCursor({ x: 5000, y: 5000 })
    h.session.update({ sessionId: '1', clientGestureId: 'g', moveSeq: 3, buttons: 1 })
    expect(h.moves.at(-1)).toEqual({ x: 1920 - 320, y: 1080 - 400 })
  })

  it('重复/过期 moveSeq 不移动，返回当前序号', () => {
    const h = harness()
    h.session.begin('g')
    h.setCursor({ x: 200, y: 200 })
    h.session.update({ sessionId: '1', clientGestureId: 'g', moveSeq: 1, buttons: 1 })
    const movesAfterFirst = h.moves.length
    const stale = h.session.update({
      sessionId: '1',
      clientGestureId: 'g',
      moveSeq: 1,
      buttons: 1,
    })
    expect(stale.accepted).toBe(false)
    expect(stale.moveSeq).toBe(1)
    expect(h.moves.length).toBe(movesAfterFirst)
  })

  it('未知/已结束 session 的 update 被拒绝且不移动', () => {
    const h = harness()
    expect(
      h.session.update({ sessionId: '9', clientGestureId: 'g', moveSeq: 1, buttons: 1 }).reason,
    ).toBeNull()
  })
})

describe('物理释放 / buttons / 心跳 / 超时', () => {
  it('update/heartbeat/tick 发现物理释放立即结束并解命中锁，落盘一次', () => {
    const h = harness()
    h.session.begin('g')
    h.setCursor({ x: 200, y: 200 })
    h.session.update({ sessionId: '1', clientGestureId: 'g', moveSeq: 1, buttons: 1 })
    expect(h.session.getState()?.moved).toBe(true)
    h.setSample({ down: false, at: h.now() })
    const result = h.session.tick()
    expect(h.session.isActive()).toBe(false)
    expect(h.hitLocked()).toBe(false)
    expect(h.saves()).toBe(1)
    expect(h.events.slice(-2)).toEqual(['hit:false', 'save'])
    expect(result).toBeUndefined()
  })

  it('update 返回 physical-released 原因并结束；旧心跳返回 already-ended', () => {
    const h = harness()
    h.session.begin('g')
    h.setSample({ down: false, at: h.now() })
    const result = h.session.update({
      sessionId: '1',
      clientGestureId: 'g',
      moveSeq: 1,
      buttons: 1,
    })
    expect(result).toMatchObject({ accepted: false, phase: 'ended', reason: 'physical-released' })
    const heartbeat = h.session.heartbeat({
      sessionId: '1',
      clientGestureId: 'g',
      heartbeatSeq: 1,
      buttons: 1,
    })
    expect(heartbeat).toMatchObject({ accepted: false, phase: 'ended' })
  })

  it('buttons 不含左键立即结束（buttons-released）', () => {
    const h = harness()
    h.session.begin('g')
    const result = h.session.update({
      sessionId: '1',
      clientGestureId: 'g',
      moveSeq: 1,
      buttons: 0,
    })
    expect(result.reason).toBe('buttons-released')
    expect(h.session.isActive()).toBe(false)
  })

  it('心跳只续租不移动；超过 1s 无心跳结束 timeout', () => {
    const h = harness()
    h.session.begin('g')
    const movesBefore = h.moves.length
    h.setNow(1100)
    h.setSample({ down: true, at: 1100 })
    const beat = h.session.heartbeat({
      sessionId: '1',
      clientGestureId: 'g',
      heartbeatSeq: 1,
      buttons: 1,
    })
    expect(beat.accepted).toBe(true)
    expect(h.moves.length).toBe(movesBefore)
    h.setNow(2099)
    h.setSample({ down: true, at: 2099 })
    h.session.tick()
    expect(h.session.isActive()).toBe(true)
    h.setNow(2100)
    h.setSample({ down: true, at: 2100 })
    h.session.tick()
    expect(h.session.isActive()).toBe(false)
  })

  it('样本过期（>250ms）按 physical-stale fail closed', () => {
    const h = harness()
    h.session.begin('g')
    h.setNow(h.now() + 300)
    h.session.tick()
    expect(h.session.isActive()).toBe(false)
    expect(h.hitLocked()).toBe(false)
  })
})

describe('end / 幂等 / tombstone / 回退互斥', () => {
  it('end 幂等；迟到 update/heartbeat 不能复活或移动', () => {
    const h = harness()
    h.session.begin('g')
    h.setCursor({ x: 300, y: 300 })
    h.session.update({ sessionId: '1', clientGestureId: 'g', moveSeq: 1, buttons: 1 })
    const movesAfter = h.moves.length
    const first = h.session.end({ clientGestureId: 'g', sessionId: '1', reason: 'release' })
    expect(first).toMatchObject({ ended: true, alreadyEnded: false })
    const again = h.session.end({ clientGestureId: 'g', sessionId: '1', reason: 'release' })
    expect(again).toMatchObject({ ended: false, alreadyEnded: true })
    expect(h.session.isActive()).toBe(false)
    const lateUpdate = h.session.update({
      sessionId: '1',
      clientGestureId: 'g',
      moveSeq: 2,
      buttons: 1,
    })
    expect(lateUpdate.accepted).toBe(false)
    expect(h.moves.length).toBe(movesAfter)
    expect(h.saves()).toBe(1)
    expect(h.hitLocked()).toBe(false)
  })

  it('end 先于 begin 到达：记住 gesture，晚到 begin 被拒绝', () => {
    const h = harness()
    const early = h.session.end({ clientGestureId: 'late-g', reason: 'release' })
    expect(early).toMatchObject({ ended: false, alreadyEnded: false })
    const lateBegin = h.session.begin('late-g')
    expect(lateBegin.accepted).toBe(false)
    expect(lateBegin.reason).toBeNull()
  })

  it('sessionId 不匹配的 end 不结束会话（防跨会话误杀）', () => {
    const h = harness()
    h.session.begin('g')
    const result = h.session.end({ clientGestureId: 'g', sessionId: '999', reason: 'release' })
    expect(result.reason).toBeNull()
    expect(h.session.isActive()).toBe(true)
  })

  it('无 session 时旧 move-by 允许；session 存活期间拒绝', () => {
    const h = harness()
    expect(h.session.isLegacyMoveAllowed()).toBe(true)
    h.session.begin('g')
    expect(h.session.isLegacyMoveAllowed()).toBe(false)
    h.session.end({ clientGestureId: 'g', reason: 'release' })
    expect(h.session.isLegacyMoveAllowed()).toBe(true)
  })

  it('未移动的会话结束时不解锁后落盘（不写无意义位置）', () => {
    const h = harness()
    h.session.begin('g')
    h.session.end({ clientGestureId: 'g', reason: 'cancel' })
    expect(h.saves()).toBe(0)
    expect(h.hitLocked()).toBe(false)
  })
})
