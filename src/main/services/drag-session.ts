/**
 * 拖拽会话状态机 · Agent-Main（0.4.3 A1）
 *
 * 口径（docs/45 §2/§3/§4）：
 * - main 维护唯一 session；begin 保存光标 C0/窗口外框 W0，偏移 O=C0−W0；update 不带坐标，
 *   main 自己读 `screen.getCursorScreenPoint()` 并算 W=C−O；
 * - pressed 阶段保留点击/长按；超过阈值（默认 4 DIP）才 dragging；
 * - update/heartbeat 使用独立序号；心跳只续租，不移动窗口、不刷新物理样本时间；
 * - 物理 helper 样本未知/过期/释放即结束会话（fail closed）；旧 renderer 心跳不能续命；
 * - 结束顺序：先封闭会话（拒绝迟到更新）→ 解除命中锁并立即重算穿透 → 最后保存一次位置；
 * - 结束后 tombstone 防晚到消息复活（TTL + 上限，超限 fail closed）；
 * - 无 session 时旧 move-by 保持原行为；session 存活期间由调用方拒绝 move-by。
 *
 * 纯状态机：不 import Electron、不直接读文件；时间/光标/窗口/移动/落盘能力全部注入。
 */
import type {
  DragBeginResult,
  DragEndResult,
  DragHeartbeatResult,
  DragReason,
  DragUpdateResult,
  Rect,
} from '@shared/types'

import type { NativeMouseProbe } from '../platform/native-mouse-helper'
import type { Point, Size } from '../platform/display'

export type { DragBeginResult, DragEndResult, DragHeartbeatResult, DragUpdateResult }

export interface DragSessionDeps {
  now(): number
  /** main 的 DIP 光标位置（screen.getCursorScreenPoint） */
  cursor(): Point
  /** 窗口外框 bounds（不是内容区） */
  windowBounds(): Rect
  /** 窗口外框尺寸（clamp 用） */
  windowSize(): Size
  /** 按 display.bounds 钳制目标原点 */
  clamp(position: Point): Point
  /** 实际移动窗口原点；不落盘、不加急 */
  move(position: Point): void
  /** 结束会话时立即保存最后一帧位置（应取消旧防抖写入） */
  savePlacement(): void
  /** pressed/dragging 期间持有命中锁；结束后释放并重算穿透 */
  setHitLock(locked: boolean): void
  /** 物理按键探针；null = 不可用（begin fail closed） */
  probe: NativeMouseProbe | null
  moveThresholdDip?: number
  heartbeatTimeoutMs?: number
  maxEndedGestures?: number
  endedTtlMs?: number
  maxSampleAgeMs?: number
}

export interface DragSessionState {
  sessionId: string
  clientGestureId: string
  phase: 'pressed' | 'dragging'
  moveSeq: number
  heartbeatSeq: number
  moved: boolean
}

export interface DragSession {
  begin(clientGestureId: string): DragBeginResult
  update(input: {
    sessionId: string
    clientGestureId: string
    moveSeq: number
    buttons: number
  }): DragUpdateResult
  heartbeat(input: {
    sessionId: string
    clientGestureId: string
    heartbeatSeq: number
    buttons: number
  }): DragHeartbeatResult
  end(input: { clientGestureId: string; sessionId?: string; reason: DragReason }): DragEndResult
  cancel(reason: DragReason): DragEndResult
  tick(): void
  isActive(): boolean
  /** 旧 window:move-by 是否允许（session 存活期间必须拒绝） */
  isLegacyMoveAllowed(): boolean
  getState(): DragSessionState | null
}

const DEFAULT_MOVE_THRESHOLD_DIP = 4
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 1000
const DEFAULT_MAX_ENDED_GESTURES = 1024
const DEFAULT_ENDED_TTL_MS = 60_000
const DEFAULT_MAX_SAMPLE_AGE_MS = 250

interface ActiveSession {
  sessionId: string
  clientGestureId: string
  start: Point
  offset: Point
  position: Point
  moved: boolean
  moveSeq: number
  heartbeatSeq: number
  lastHeartbeat: number
}

export function createDragSession(deps: DragSessionDeps): DragSession {
  const threshold = deps.moveThresholdDip ?? DEFAULT_MOVE_THRESHOLD_DIP
  const heartbeatTimeout = deps.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
  const maxEnded = deps.maxEndedGestures ?? DEFAULT_MAX_ENDED_GESTURES
  const endedTtl = deps.endedTtlMs ?? DEFAULT_ENDED_TTL_MS
  const maxSampleAge = deps.maxSampleAgeMs ?? DEFAULT_MAX_SAMPLE_AGE_MS

  let active: ActiveSession | null = null
  let sessionSequence = 0
  /** gestureId → 结束时间；用 Map 插入顺序做容量淘汰/TTL 清理 */
  const ended = new Map<string, number>()
  let endedExhausted = false

  const pruneEnded = (now: number): void => {
    for (const [gesture, at] of ended) {
      if (now - at <= endedTtl) break
      ended.delete(gesture)
    }
    // 容量耗尽后不永久锁死拖拽：TTL 清理出空间后重新允许新会话。
    if (endedExhausted && ended.size < maxEnded) endedExhausted = false
  }

  const rememberEnded = (gesture: string, now: number): void => {
    pruneEnded(now)
    if (ended.size >= maxEnded) {
      // 不清空历史 tombstone（会复活旧消息）：停止接受新会话，fail closed。
      endedExhausted = true
      console.error('[drag-session] 结束手势记录达到上限，拖拽会话 fail closed（重启恢复）')
      return
    }
    ended.set(gesture, now)
  }

  /** 物理样本问题；null = 可按按下状态继续 */
  const physicalIssue = (): DragReason | null => {
    const probe = deps.probe
    if (probe === null) return 'helper-unavailable'
    if (probe.failed()) return 'helper-unavailable'
    const sample = probe.read()
    if (sample === null) return 'physical-unknown'
    const age = deps.now() - sample.at
    if (age < 0 || age > maxSampleAge) return 'physical-stale'
    if (!sample.down) return 'physical-released'
    return null
  }

  const finish = (reason: DragReason): DragEndResult => {
    if (active === null) return { ended: false, alreadyEnded: false, reason: null }
    const previous = active
    // 先封闭会话：迟到 update/heartbeat 只会得到 ended，不会再次移动窗口。
    active = null
    rememberEnded(previous.clientGestureId, deps.now())
    // 命中锁释放后由调用方立即重算穿透；之后才落盘最后一帧位置（docs/45 §4）。
    deps.setHitLock(false)
    if (previous.moved) deps.savePlacement()
    return { ended: true, alreadyEnded: false, reason }
  }

  const matchActive = (sessionId: string, clientGestureId: string): ActiveSession | null => {
    if (active === null) return null
    if (active.sessionId !== sessionId || active.clientGestureId !== clientGestureId) return null
    return active
  }

  return {
    begin(clientGestureId: string): DragBeginResult {
      if (typeof clientGestureId !== 'string' || clientGestureId.length === 0) {
        return { accepted: false, sessionId: null, phase: 'ended', reason: null }
      }
      if (endedExhausted) {
        return { accepted: false, sessionId: null, phase: 'ended', reason: null }
      }
      const now = deps.now()
      pruneEnded(now)
      if (endedExhausted) {
        return { accepted: false, sessionId: null, phase: 'ended', reason: null }
      }
      if (ended.has(clientGestureId)) {
        return { accepted: false, sessionId: null, phase: 'ended', reason: null }
      }
      if (active !== null) {
        if (active.clientGestureId === clientGestureId) {
          return {
            accepted: true,
            sessionId: active.sessionId,
            phase: active.moved ? 'dragging' : 'pressed',
            reason: null,
          }
        }
        return { accepted: false, sessionId: null, phase: 'pressed', reason: null }
      }
      const issue = physicalIssue()
      if (issue !== null) {
        return { accepted: false, sessionId: null, phase: 'ended', reason: issue }
      }
      const start = deps.cursor()
      const bounds = deps.windowBounds()
      sessionSequence += 1
      active = {
        sessionId: String(sessionSequence),
        clientGestureId,
        start,
        offset: { x: start.x - bounds.x, y: start.y - bounds.y },
        position: { x: bounds.x, y: bounds.y },
        moved: false,
        moveSeq: 0,
        heartbeatSeq: 0,
        lastHeartbeat: now,
      }
      deps.setHitLock(true)
      return { accepted: true, sessionId: active.sessionId, phase: 'pressed', reason: null }
    },

    update(input): DragUpdateResult {
      const session = matchActive(input.sessionId, input.clientGestureId)
      if (session === null) {
        if (ended.has(input.clientGestureId)) {
          return {
            accepted: false,
            phase: 'ended',
            dragging: false,
            moveSeq: 0,
            reason: null,
          }
        }
        return {
          accepted: false,
          phase: 'ended',
          dragging: false,
          moveSeq: 0,
          reason: null,
        }
      }
      const issue = physicalIssue()
      if (issue !== null) {
        const result = finish(issue)
        return {
          accepted: false,
          phase: 'ended',
          dragging: false,
          moveSeq: 0,
          reason: result.reason,
        }
      }
      if ((input.buttons & 1) === 0) {
        const result = finish('buttons-released')
        return {
          accepted: false,
          phase: 'ended',
          dragging: false,
          moveSeq: 0,
          reason: result.reason,
        }
      }
      if (!Number.isSafeInteger(input.moveSeq) || input.moveSeq <= session.moveSeq) {
        return {
          accepted: false,
          phase: session.moved ? 'dragging' : 'pressed',
          dragging: session.moved,
          moveSeq: session.moveSeq,
          reason: null,
        }
      }
      session.moveSeq = input.moveSeq
      const point = deps.cursor()
      if (!session.moved) {
        const distance = Math.hypot(point.x - session.start.x, point.y - session.start.y)
        if (distance <= threshold) {
          return {
            accepted: true,
            phase: 'pressed',
            dragging: false,
            moveSeq: session.moveSeq,
            reason: null,
          }
        }
        session.moved = true
      }
      const target = deps.clamp({
        x: point.x - session.offset.x,
        y: point.y - session.offset.y,
      })
      session.position = target
      deps.move(target)
      return {
        accepted: true,
        phase: 'dragging',
        dragging: true,
        moveSeq: session.moveSeq,
        reason: null,
      }
    },

    heartbeat(input): DragHeartbeatResult {
      const session = matchActive(input.sessionId, input.clientGestureId)
      if (session === null) {
        if (ended.has(input.clientGestureId)) {
          return { accepted: false, phase: 'ended', reason: null }
        }
        return { accepted: false, phase: 'ended', reason: null }
      }
      const issue = physicalIssue()
      if (issue !== null) {
        const result = finish(issue)
        return { accepted: false, phase: 'ended', reason: result.reason }
      }
      if ((input.buttons & 1) === 0) {
        const result = finish('buttons-released')
        return { accepted: false, phase: 'ended', reason: result.reason }
      }
      if (!Number.isSafeInteger(input.heartbeatSeq) || input.heartbeatSeq <= session.heartbeatSeq) {
        return {
          accepted: false,
          phase: session.moved ? 'dragging' : 'pressed',
          reason: null,
        }
      }
      session.heartbeatSeq = input.heartbeatSeq
      session.lastHeartbeat = deps.now()
      return {
        accepted: true,
        phase: session.moved ? 'dragging' : 'pressed',
        reason: null,
      }
    },

    end(input): DragEndResult {
      const session = active
      if (
        session !== null &&
        session.clientGestureId === input.clientGestureId &&
        (input.sessionId === undefined || input.sessionId === session.sessionId)
      ) {
        return finish(input.reason)
      }
      if (active !== null && active.clientGestureId === input.clientGestureId) {
        return { ended: false, alreadyEnded: false, reason: null }
      }
      if (ended.has(input.clientGestureId)) {
        return { ended: false, alreadyEnded: true, reason: null }
      }
      // end 可能先于 begin 到达：记 tombstone，晚到 begin 必须被拒绝。
      rememberEnded(input.clientGestureId, deps.now())
      return { ended: false, alreadyEnded: false, reason: null }
    },

    cancel(reason: DragReason): DragEndResult {
      return finish(reason)
    },

    tick(): void {
      if (active === null) return
      const issue = physicalIssue()
      if (issue !== null) {
        finish(issue)
        return
      }
      if (deps.now() - active.lastHeartbeat >= heartbeatTimeout) {
        finish('timeout')
      }
    },

    isActive: () => active !== null,
    isLegacyMoveAllowed: () => active === null,
    getState: () =>
      active === null
        ? null
        : {
            sessionId: active.sessionId,
            clientGestureId: active.clientGestureId,
            phase: active.moved ? 'dragging' : 'pressed',
            moveSeq: active.moveSeq,
            heartbeatSeq: active.heartbeatSeq,
            moved: active.moved,
          },
  }
}
