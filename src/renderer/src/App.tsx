/**
 * 桌宠主界面（v1：窗口壳 + 3 态 + 本地台词）
 *
 * 口径（docs/05 §2）：
 * - 启动 `await window.pet.bootstrap()`：成功渲染精灵 + 一句基础态台词；失败显示错误条
 * - 点击精灵：本地选一句 happy 台词 + 3s 后回基础态（不经过 IPC，v1 无互动数值）
 * - 右键 → main 弹菜单（显示/隐藏、重置位置、退出）
 * - 拖拽/命中切换在阶段 1 接入（见 docs/05 §6）
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'

import type {
  Bootstrap,
  DragReason,
  HudScope,
  PetAction,
  PetEvent,
  SpriteState,
  UrgentTasksState,
} from '@shared/types'

import { newerFocus } from '@shared/focus'
import Bubble from './bubble/Bubble'
import HudCard from './hud/HudCard'
import { assertCompatibleBootstrap } from './ipc-compat'
import ControlledPetSprite from './pet/ControlledPetSprite'
import { ACTION_DURATION_MS, hasNewUrgent, selectAction } from './pet/actions'
import { pickLine, slotForHour } from './pet/lines'

type LoadState =
  | { phase: 'loading' }
  | { phase: 'ready'; bootstrap: Bootstrap }
  | { phase: 'error'; message: string }

/** 旧增量拖拽（IPC 2.0 回退路径；有新 preload 的 dragBegin 时不使用） */
interface LegacyDragState {
  pointerId: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  dragging: boolean
}

/**
 * 0.4.3 显式拖拽会话（main 持有位置/阈值/物理按键；renderer 只发信号与序号）。
 * - 坐标完全由 main 读取（screen.getCursorScreenPoint），renderer 不参与定位；
 * - update 每动画帧最多一次、最多一个在途；心跳独立计时，静止按住也能续租；
 * - 结束（pointerup/cancel/lost-capture/blur/hidden/buttons 释放）立即发 end，不等待 ACK。
 */
interface NativeDragState {
  pointerId: number
  gestureId: string
  sessionId: string | null
  began: boolean
  finished: boolean
  dragging: boolean
  /** 本地观测到的位移超过阈值：用于拖拽结束后抑制 click（即使 main 的 dragging ack 未到） */
  movedLocally: boolean
  moveSeq: number
  heartbeatSeq: number
  lastButtons: number
  startX: number
  startY: number
  updateInFlight: boolean
  updatePending: boolean
  heartbeatInFlight: boolean
  frame: number | null
  heartbeatTimer: ReturnType<typeof setInterval> | null
}

/** 心跳周期：远小于 main 1s 失联超时，鼠标静止时也续租 */
const DRAG_HEARTBEAT_MS = 200
/** 仅用于取消长按摸头/点击抑制的本地位移判断；拖拽阈值由 main 决定 */
const PAT_MOVE_SUPPRESS_DIP = 4

let gestureSequence = 0
function nextGestureId(): string {
  gestureSequence += 1
  return `g-${Date.now().toString(36)}-${String(gestureSequence)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`
}

/** 深夜→sleepy，其余→idle（v1 只做时段基础态，不做 30min 空闲判定） */
function baseStateForHour(hour: number): SpriteState {
  return hour >= 23 || hour < 7 ? 'sleepy' : 'idle'
}

/**
 * bootstrap 单例：StrictMode 开发模式会把 effect 跑两次，
 * 用模块级 promise 去重，避免握手两次。
 */
let bootstrapOnce: Promise<Bootstrap> | null = null

function loadBootstrap(): Promise<Bootstrap> {
  const pet = window.pet
  if (!pet) {
    return Promise.reject(new Error('window.pet 未注入（preload 尚未就绪）'))
  }
  bootstrapOnce ??= pet.bootstrap().then(assertCompatibleBootstrap)
  return bootstrapOnce
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** HUD 空态（契约 1.9：bootstrap.urgentTasks 恒存在；这里只作渲染兜底） */
const EMPTY_URGENT_TASKS: UrgentTasksState = { tasks: [], total: 0, queued: 0 }

/** 普通台词/本地提示气泡默认 8s；任务提醒缺省兜底 12s（0.4.2，main 通过 durationMs 下发） */
const NORMAL_BUBBLE_DURATION_MS = 8_000
const REMINDER_BUBBLE_DURATION_MS = 12_000

/**
 * 气泡自动消失时长（毫秒；null = 直到用户关闭）。
 * - main 下发的正数 durationMs 优先（0.4.2 任务提醒为 12s）
 * - 契约 null 表示不自动消失
 * - 缺失/非法值按气泡类型兜底（提醒 12s、普通 8s）
 */
function resolveBubbleDuration(
  durationMs: number | null | undefined,
  isReminder: boolean,
): number | null {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.round(durationMs)
  }
  if (durationMs === null) return null
  return isReminder ? REMINDER_BUBBLE_DURATION_MS : NORMAL_BUBBLE_DURATION_MS
}

export default function App() {
  const [load, setLoad] = useState<LoadState>({ phase: 'loading' })
  const [spriteState, setSpriteState] = useState<SpriteState>('idle')
  const [petAction, setPetAction] = useState<PetAction | null>(null)
  const [bubbleText, setBubbleText] = useState<string | null>(null)
  const [bubbleAction, setBubbleAction] = useState<'open-tasks' | undefined>()
  /** 当前气泡自动消失时长；由 main 事件的 durationMs 决定（提醒 12s / 普通 8s） */
  const [bubbleDurationMs, setBubbleDurationMs] = useState<number | null>(NORMAL_BUBBLE_DURATION_MS)
  const [bubbleRevision, setBubbleRevision] = useState(0)
  // 0.3.2 HUD：main 计算紧急任务集合/总数/排队角标，renderer 只展示
  const [urgentTasks, setUrgentTasks] = useState<UrgentTasksState>(EMPTY_URGENT_TASKS)
  const [hudScope, setHudScope] = useState<HudScope>('urgent')
  const [now, setNow] = useState(() => Date.now())
  const hudActive = urgentTasks.tasks.length > 0
  // 交互卡片优先级：带 action 的任务提醒/汇总气泡 > HUD > 普通气泡
  // HUD 活跃时只抑制无 action 的普通气泡/问候；任务汇总（action='open-tasks'）必须显示
  const actionBubbleVisible = bubbleText !== null && bubbleAction === 'open-tasks'
  const cardKind: 'hud' | 'bubble' | null = actionBubbleVisible
    ? 'bubble'
    : hudActive
      ? 'hud'
      : bubbleText !== null
        ? 'bubble'
        : null
  const latestFocus = useRef<import('@shared/focus').FocusSnapshot | null>(null)
  const bubbleIdRef = useRef<string | null>(null)
  const hudActiveRef = useRef(false)
  hudActiveRef.current = hudActive
  const bubbleActionRef = useRef<'open-tasks' | undefined>(undefined)
  bubbleActionRef.current = bubbleAction
  const previousHudActive = useRef(false)
  const recentLines = useRef<string[]>([])
  const happyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const actionTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const actionRef = useRef<PetAction | null>(null)
  const patTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const urgentRef = useRef<UrgentTasksState>(EMPTY_URGENT_TASKS)
  const nativeVisibleRef = useRef(true)
  const legacyDrag = useRef<LegacyDragState | null>(null)
  const nativeDrag = useRef<NativeDragState | null>(null)
  const flushNativeUpdateRef = useRef<() => void>(() => undefined)
  const scheduleNativeUpdateRef = useRef<() => void>(() => undefined)
  const suppressClick = useRef(false)

  const clearNativeTimers = useCallback((state: NativeDragState): void => {
    if (state.frame !== null) cancelAnimationFrame(state.frame)
    state.frame = null
    if (state.heartbeatTimer !== null) clearInterval(state.heartbeatTimer)
    state.heartbeatTimer = null
  }, [])

  /** 终止会话并尽力通知 main（幂等；主进程已结束时 invoke 失败可忽略） */
  const sendNativeEnd = useCallback(
    (state: NativeDragState, reason: DragReason): void => {
      if (state.finished) return
      state.finished = true
      if (state.dragging || state.movedLocally) suppressClick.current = true
      clearNativeTimers(state)
      // A real release must not leave a delayed long-press action behind.
      if (patTimer.current !== null) {
        clearTimeout(patTimer.current)
        patTimer.current = null
      }
      const pet = window.pet
      if (!pet?.dragEnd) return
      const input = {
        clientGestureId: state.gestureId,
        ...(state.sessionId === null ? {} : { sessionId: state.sessionId }),
        reason,
      }
      void pet.dragEnd(input).catch(() => undefined)
    },
    [clearNativeTimers],
  )

  /** main 已终止会话（心跳/update 返回 ended）：只清理本地计时器，不再发 end */
  const abortNativeDrag = useCallback(
    (state: NativeDragState): void => {
      if (state.finished) return
      state.finished = true
      if (state.dragging || state.movedLocally) suppressClick.current = true
      clearNativeTimers(state)
    },
    [clearNativeTimers],
  )

  const flushNativeUpdate = useCallback((): void => {
    const state = nativeDrag.current
    if (state === null || state.finished || !state.began || state.sessionId === null) return
    if (state.updateInFlight || !state.updatePending) return
    state.updatePending = false
    state.updateInFlight = true
    state.moveSeq += 1
    const pet = window.pet
    if (!pet?.dragUpdate) {
      state.updateInFlight = false
      abortNativeDrag(state)
      return
    }
    void pet
      .dragUpdate({
        sessionId: state.sessionId,
        clientGestureId: state.gestureId,
        moveSeq: state.moveSeq,
        buttons: state.lastButtons,
      })
      .then((result) => {
        state.updateInFlight = false
        if (state.finished) return
        if (!result.accepted) {
          // 只有 main 明确 ended 才终止本地会话；序号类拒绝（phase 仍为 pressed/dragging）保持。
          if (result.phase === 'ended') abortNativeDrag(state)
          return
        }
        if (result.dragging && !state.dragging) {
          state.dragging = true
          suppressClick.current = true
          if (patTimer.current !== null) {
            clearTimeout(patTimer.current)
            patTimer.current = null
          }
        }
        if (state.updatePending) scheduleNativeUpdateRef.current()
      })
      .catch(() => {
        state.updateInFlight = false
        abortNativeDrag(state)
      })
  }, [abortNativeDrag])
  flushNativeUpdateRef.current = flushNativeUpdate

  const scheduleNativeUpdate = useCallback((): void => {
    const state = nativeDrag.current
    if (state === null || state.finished) return
    state.updatePending = true
    if (state.frame !== null) return
    state.frame = requestAnimationFrame(() => {
      state.frame = null
      flushNativeUpdateRef.current()
    })
  }, [])
  scheduleNativeUpdateRef.current = scheduleNativeUpdate

  const startNativeHeartbeat = useCallback(
    (state: NativeDragState): void => {
      if (state.heartbeatTimer !== null) return
      state.heartbeatTimer = setInterval(() => {
        if (nativeDrag.current !== state || state.finished || !state.began) return
        if (state.sessionId === null || state.heartbeatInFlight) return
        const pet = window.pet
        if (!pet?.dragHeartbeat) {
          abortNativeDrag(state)
          return
        }
        state.heartbeatInFlight = true
        state.heartbeatSeq += 1
        void pet
          .dragHeartbeat({
            sessionId: state.sessionId,
            clientGestureId: state.gestureId,
            heartbeatSeq: state.heartbeatSeq,
            buttons: state.lastButtons,
          })
          .then((result) => {
            state.heartbeatInFlight = false
            if (state.finished) return
            if (!result.accepted && result.phase === 'ended') abortNativeDrag(state)
          })
          .catch(() => {
            state.heartbeatInFlight = false
            abortNativeDrag(state)
          })
      }, DRAG_HEARTBEAT_MS)
    },
    [abortNativeDrag],
  )

  // 原生 PointerEvent 兜底：pointerup/cancel/lostpointercapture 丢失、窗口失焦/隐藏时也必须结束会话。
  // 这些监听在 document capture 阶段执行；与 React 的 onPointerUp 重复触发时由 finished 幂等保护。
  useEffect(() => {
    const finish = (reason: DragReason): void => {
      const state = nativeDrag.current
      if (state !== null) sendNativeEnd(state, reason)
    }
    const onPointerUp = (event: PointerEvent): void => {
      const state = nativeDrag.current
      if (state !== null && event.pointerId === state.pointerId) finish('release')
    }
    const onPointerCancel = (event: PointerEvent): void => {
      const state = nativeDrag.current
      if (state !== null && event.pointerId === state.pointerId) finish('cancel')
    }
    const onLostCapture = (event: PointerEvent): void => {
      const state = nativeDrag.current
      if (state !== null && event.pointerId === state.pointerId) finish('lost-capture')
    }
    const onBlur = (): void => {
      finish('blur')
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') finish('hidden')
    }
    document.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('pointercancel', onPointerCancel, true)
    document.addEventListener('lostpointercapture', onLostCapture, true)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('pointerup', onPointerUp, true)
      document.removeEventListener('pointercancel', onPointerCancel, true)
      document.removeEventListener('lostpointercapture', onLostCapture, true)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      const state = nativeDrag.current
      if (state !== null) sendNativeEnd(state, 'renderer-gone')
    }
  }, [sendNativeEnd])

  // 启动握手：成功 → 精灵 + 一句基础态台词；失败 → 错误条（不阻塞点击精灵）
  useEffect(() => {
    let cancelled = false
    loadBootstrap()
      .then((bootstrap) => {
        if (cancelled) return
        if (newerFocus(latestFocus.current, bootstrap.focus)) latestFocus.current = bootstrap.focus
        setLoad({ phase: 'ready', bootstrap })
        const urgent = bootstrap.urgentTasks ?? EMPTY_URGENT_TASKS
        urgentRef.current = urgent
        nativeVisibleRef.current = bootstrap.windowVisible
        setUrgentTasks(urgent)
        setHudScope(bootstrap.settings.hudScope ?? 'urgent')
        const hour = new Date().getHours()
        const base = baseStateForHour(hour)
        setSpriteState(base)
        // HUD 活跃时抑制启动问候（普通气泡也在 handleEvent 里抑制）
        if (!latestFocus.current?.quietActive && urgent.tasks.length === 0) {
          const line = pickLine(base, slotForHour(hour), recentLines.current)
          recentLines.current = [line.id, ...recentLines.current].slice(0, 2)
          setBubbleText(line.zh)
          setBubbleDurationMs(NORMAL_BUBBLE_DURATION_MS)
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setLoad({ phase: 'error', message: describeError(error) })
      })
    return () => {
      cancelled = true
    }
  }, [])

  // 清理点击后的回落定时器
  useEffect(
    () => () => {
      if (happyTimer.current !== null) clearTimeout(happyTimer.current)
      if (actionTimer.current !== null) clearTimeout(actionTimer.current)
      if (patTimer.current !== null) clearTimeout(patTimer.current)
    },
    [],
  )

  // HUD 倒计时每 30s 刷新（与任务面板轮询同粒度）
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  // HUD 活跃时只清理遗留的普通气泡；任务提醒/汇总（action='open-tasks'）保留并照常显示
  useEffect(() => {
    if (!hudActive) return
    if (bubbleActionRef.current === 'open-tasks') return
    setBubbleText(null)
    setBubbleAction(undefined)
  }, [hudActive])

  // HUD 清空后恢复普通问候（若已显示任务汇总气泡则不覆盖，等它自然消失/关闭）
  useEffect(() => {
    if (
      !latestFocus.current?.quietActive &&
      previousHudActive.current &&
      !hudActive &&
      bubbleActionRef.current !== 'open-tasks'
    ) {
      const hour = new Date().getHours()
      const base = baseStateForHour(hour)
      const line = pickLine(base, slotForHour(hour), recentLines.current)
      recentLines.current = [line.id, ...recentLines.current].slice(0, 2)
      setBubbleText(line.zh)
      setBubbleAction(undefined)
      setBubbleDurationMs(NORMAL_BUBBLE_DURATION_MS)
      setBubbleRevision((revision) => revision + 1)
    }
    previousHudActive.current = hudActive
  }, [hudActive])

  const showHappy = useCallback(() => {
    setSpriteState('happy')
    if (happyTimer.current !== null) clearTimeout(happyTimer.current)
    happyTimer.current = setTimeout(() => {
      happyTimer.current = null
      setSpriteState(baseStateForHour(new Date().getHours()))
    }, 3000)
  }, [])

  const playAction = useCallback((incoming: PetAction) => {
    const selected = selectAction(actionRef.current, incoming)
    if (selected === null || selected === actionRef.current) return
    actionRef.current = selected
    setPetAction(selected)
    if (happyTimer.current !== null) clearTimeout(happyTimer.current)
    happyTimer.current = null
    if (actionTimer.current !== null) clearTimeout(actionTimer.current)
    actionTimer.current = setTimeout(() => {
      actionRef.current = null
      setPetAction(null)
      setSpriteState(baseStateForHour(new Date().getHours()))
      actionTimer.current = null
    }, ACTION_DURATION_MS[selected])
  }, [])

  // A quiet occasional glance while visible and truly idle.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (
        latestFocus.current?.quietActive ||
        document.hidden ||
        !nativeVisibleRef.current ||
        actionRef.current !== null
      )
        return
      if (baseStateForHour(new Date().getHours()) !== 'idle') return
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
      if (Math.random() < 0.3) playAction('idle-look')
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [playAction])

  // 常驻跨时段或从隐藏恢复时，按当前时刻更新基础态，不打断短暂开心反馈。
  useEffect(() => {
    const refresh = (): void => {
      if (happyTimer.current === null) setSpriteState(baseStateForHour(new Date().getHours()))
    }
    const timer = setInterval(refresh, 30_000)
    window.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  // 交互卡片（带 action 气泡优先，其次 HUD，最后普通气泡）实际矩形 → main 命中区域（docs/13 时序）
  useEffect(() => {
    const pet = window.pet
    if (!pet) return
    const selector = cardKind === 'hud' ? '.hud' : cardKind === 'bubble' ? '.bubble' : null
    if (selector === null) {
      void pet.setBubbleRegion(null)
      return
    }
    // 气泡按事件 durationMs 自动消失（提醒 12s / 普通 8s；null = 直到用户关闭）；
    // HUD 常驻不自动消失（排队由 main 负责）
    const dismissTimer =
      cardKind === 'bubble' && bubbleDurationMs !== null
        ? window.setTimeout(() => {
            setBubbleText(null)
            setBubbleAction(undefined)
          }, bubbleDurationMs)
        : null
    let detach = (): void => undefined
    // 等 React 提交后的下一帧再量：卡片从无到有/内容变化时节点刚更新
    const frame = requestAnimationFrame(() => {
      const element = document.querySelector<HTMLElement>(selector)
      if (element === null) {
        void pet.setBubbleRegion(null)
        return
      }
      const send = (): void => {
        const rect = element.getBoundingClientRect()
        void pet
          .setBubbleRegion({ x: rect.left, y: rect.top, width: rect.width, height: rect.height })
          .catch((error: unknown) => console.warn('[hud-region] 上报失败:', error))
      }
      send()
      // 出现/脉冲动画用 transform 缩放，ResizeObserver 不触发；animationend + 延时各补一次最终矩形
      const onAnimationEnd = (): void => send()
      element.addEventListener('animationend', onAnimationEnd)
      const settleTimers = [window.setTimeout(send, 200), window.setTimeout(send, 600)]
      const observer = new ResizeObserver(send)
      observer.observe(element)
      detach = (): void => {
        element.removeEventListener('animationend', onAnimationEnd)
        for (const timer of settleTimers) window.clearTimeout(timer)
        observer.disconnect()
      }
    })
    return () => {
      cancelAnimationFrame(frame)
      detach()
      if (dismissTimer !== null) window.clearTimeout(dismissTimer)
      void pet.setBubbleRegion(null)
    }
  }, [cardKind, urgentTasks, bubbleText, bubbleAction, bubbleDurationMs, bubbleRevision])

  // main → renderer 唯一事件通道（v1 无调度器，事件目前只可能来自后续阶段）
  const handleEvent = useCallback(
    (event: PetEvent) => {
      switch (event.type) {
        case 'focus':
          if (!newerFocus(latestFocus.current, event.focus)) break
          if (
            event.focus.phase !== 'awaiting-break' &&
            event.focus.phase !== 'finished' &&
            bubbleIdRef.current?.startsWith('focus-')
          ) {
            setBubbleText(null)
            bubbleIdRef.current = null
          }
          latestFocus.current = event.focus
          if (event.focus.quietActive && bubbleActionRef.current !== 'open-tasks')
            setBubbleText(null)
          break
        case 'bubble':
          if (event.bubble.action === undefined) {
            if (event.bubble.source === 'focus') {
              if (
                bubbleActionRef.current === 'open-tasks' ||
                !nativeVisibleRef.current ||
                latestFocus.current?.quietActive
              )
                break
            } else if (latestFocus.current?.quietActive) break
          }
          // HUD 活跃时只抑制无 action 的普通气泡/问候；任务提醒/汇总（action='open-tasks'）照常显示
          if (hudActiveRef.current && event.bubble.action === undefined) break
          // 0.4.2：自动消失时长以 main 下发为准（任务提醒 12s），不再在 renderer 硬编码 8s
          setBubbleDurationMs(
            resolveBubbleDuration(event.bubble.durationMs, event.bubble.action === 'open-tasks'),
          )
          bubbleIdRef.current = event.bubble.id
          setBubbleText(event.bubble.text)
          setBubbleAction(event.bubble.action)
          setBubbleRevision((revision) => revision + 1)
          break
        case 'bubble-dismiss':
          if (bubbleIdRef.current !== event.bubbleId) break
          // 关闭不受 HUD 影响：HUD 活跃时显示过的任务汇总气泡也要能关掉
          setBubbleText(null)
          setBubbleAction(undefined)
          break
        case 'tasks-urgent':
          if (hasNewUrgent(urgentRef.current, event.urgentTasks)) playAction('concern')
          urgentRef.current = event.urgentTasks
          setUrgentTasks(event.urgentTasks)
          // 立即刷新倒计时时刻，避免等下个 30s tick
          setNow(Date.now())
          break
        case 'pet-action':
          playAction(event.action)
          break
        case 'pet-state':
          if (event.spriteState === 'happy') showHappy()
          else {
            if (happyTimer.current !== null) clearTimeout(happyTimer.current)
            happyTimer.current = null
            setSpriteState(event.spriteState)
          }
          break
        case 'window-visibility':
          nativeVisibleRef.current = event.visible
          if (event.visible && happyTimer.current === null)
            setSpriteState(baseStateForHour(new Date().getHours()))
          break
        case 'settings':
          // 设置页改 hudScope 后 main 广播；HUD 范围由 main 重算并推送 tasks-urgent
          setHudScope(event.settings.hudScope ?? 'urgent')
          break
      }
    },
    [playAction, showHappy],
  )

  useEffect(() => {
    const pet = window.pet
    if (!pet) return
    let alive = true
    const off = pet.onEvent(handleEvent)
    function refreshFocus() {
      if (document.hidden) return
      void loadBootstrap()
        .then(() => pet?.getFocus())
        .then((value) => {
          if (!alive || !value) return
          if (latestFocus.current?.epoch !== value.epoch) latestFocus.current = null
          handleEvent({ type: 'focus', focus: value })
        })
        .catch(() => {
          /* Re-check on next visibility change. */
        })
    }
    window.addEventListener('focus', refreshFocus)
    document.addEventListener('visibilitychange', refreshFocus)
    return () => {
      alive = false
      off()
      window.removeEventListener('focus', refreshFocus)
      document.removeEventListener('visibilitychange', refreshFocus)
    }
  }, [handleEvent])

  const handleSpriteClick = useCallback(() => {
    if (suppressClick.current) {
      suppressClick.current = false
      return
    }
    showHappy()
    // HUD 活跃时抑制普通台词气泡（摸头仍走 happy 动效）
    if (hudActiveRef.current || bubbleActionRef.current === 'open-tasks') return
    bubbleIdRef.current = null
    const line = pickLine('happy', slotForHour(new Date().getHours()), recentLines.current)
    recentLines.current = [line.id, ...recentLines.current].slice(0, 2)
    setBubbleText(line.zh)
    setBubbleAction(undefined)
    setBubbleDurationMs(NORMAL_BUBBLE_DURATION_MS)
    setBubbleRevision((revision) => revision + 1)
  }, [showHappy])

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.blur()
      // 必须捕获在按钮本身：父容器 capture 会让后续 click 落在父容器，按钮 onClick 不执行
      event.currentTarget.setPointerCapture(event.pointerId)
      const pointerId = event.pointerId
      const pet = window.pet
      if (pet?.dragBegin) {
        // 同一时间只允许一个显式会话；旧会话未结束时忽略新的按下（等 main 超时/结束）。
        if (nativeDrag.current !== null && !nativeDrag.current.finished) return
        // 0.4.3：显式会话。renderer 不上传坐标，只发 gesture/序号/buttons；
        // 坐标、4 DIP 阈值、物理按键与钳制全部由 main 决定。
        const state: NativeDragState = {
          pointerId,
          gestureId: nextGestureId(),
          sessionId: null,
          began: false,
          finished: false,
          dragging: false,
          movedLocally: false,
          moveSeq: 0,
          heartbeatSeq: 0,
          lastButtons: event.buttons,
          startX: event.screenX,
          startY: event.screenY,
          updateInFlight: false,
          updatePending: false,
          heartbeatInFlight: false,
          frame: null,
          heartbeatTimer: null,
        }
        nativeDrag.current = state
        legacyDrag.current = null
        if (patTimer.current !== null) clearTimeout(patTimer.current)
        patTimer.current = setTimeout(() => {
          // A stationary press must still produce the long-press action even when the drag
          // session fails closed (e.g. helper unavailable or synthetic smoke input).
          if (nativeDrag.current !== state || state.dragging) return
          suppressClick.current = true
          playAction('pat')
        }, 450)
        void pet
          .dragBegin({ clientGestureId: state.gestureId })
          .then((result) => {
            if (nativeDrag.current !== state || state.finished) {
              // begin 未返回时已结束：若 main 接受，立即补 end，避免会话悬挂。
              if (result.accepted && result.sessionId !== null && pet.dragEnd) {
                void pet
                  .dragEnd({
                    clientGestureId: state.gestureId,
                    sessionId: result.sessionId,
                    reason: 'lost-capture',
                  })
                  .catch(() => undefined)
              }
              return
            }
            if (!result.accepted || result.sessionId === null) {
              abortNativeDrag(state)
              return
            }
            state.sessionId = result.sessionId
            state.began = true
            if (result.phase === 'dragging') {
              state.dragging = true
              suppressClick.current = true
              if (patTimer.current !== null) {
                clearTimeout(patTimer.current)
                patTimer.current = null
              }
            }
            startNativeHeartbeat(state)
            if (state.updatePending) scheduleNativeUpdateRef.current()
          })
          .catch(() => {
            if (nativeDrag.current === state) abortNativeDrag(state)
          })
        return
      }

      // 回退：旧 preload 无 dragBegin 时保留 0.4.2 增量 moveBy 实现。
      legacyDrag.current = {
        pointerId,
        startX: event.screenX,
        startY: event.screenY,
        lastX: event.screenX,
        lastY: event.screenY,
        dragging: false,
      }
      if (patTimer.current !== null) clearTimeout(patTimer.current)
      patTimer.current = setTimeout(() => {
        if (legacyDrag.current?.pointerId !== pointerId || legacyDrag.current.dragging) return
        suppressClick.current = true
        playAction('pat')
      }, 450)
    },
    [abortNativeDrag, playAction, startNativeHeartbeat],
  )

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const native = nativeDrag.current
      if (native !== null && native.pointerId === event.pointerId) {
        native.lastButtons = event.buttons
        if (native.finished) return
        if ((event.buttons & 1) === 0) {
          sendNativeEnd(native, 'buttons-released')
          return
        }
        // 本地位移只用于取消长按摸头/拖拽后抑制 click；是否 dragging 由 main 判断。
        if (
          Math.hypot(event.screenX - native.startX, event.screenY - native.startY) >
          PAT_MOVE_SUPPRESS_DIP
        ) {
          native.movedLocally = true
          if (patTimer.current !== null) {
            clearTimeout(patTimer.current)
            patTimer.current = null
          }
        }
        if (native.began) scheduleNativeUpdate()
        return
      }

      // 回退：旧增量拖拽
      const state = legacyDrag.current
      if (state === null || state.pointerId !== event.pointerId) return
      const total = Math.hypot(event.screenX - state.startX, event.screenY - state.startY)
      if (!state.dragging && total > PAT_MOVE_SUPPRESS_DIP) {
        state.dragging = true
        if (patTimer.current !== null) clearTimeout(patTimer.current)
        patTimer.current = null
      }
      if (!state.dragging) return
      const dx = event.screenX - state.lastX
      const dy = event.screenY - state.lastY
      state.lastX = event.screenX
      state.lastY = event.screenY
      if (dx !== 0 || dy !== 0) {
        window.pet?.moveBy(dx, dy).catch(() => undefined)
      }
    },
    [sendNativeEnd],
  )

  const endDrag = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const native = nativeDrag.current
      if (native !== null && native.pointerId === event.pointerId) {
        // Clear the pat timer even when the drag session already failed/ended; otherwise a
        // delayed pat could fire after a real release.
        if (patTimer.current !== null) {
          clearTimeout(patTimer.current)
          patTimer.current = null
        }
        sendNativeEnd(native, event.type === 'pointercancel' ? 'cancel' : 'release')
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
        return
      }

      const state = legacyDrag.current
      if (state === null || state.pointerId !== event.pointerId) return
      legacyDrag.current = null
      if (patTimer.current !== null) clearTimeout(patTimer.current)
      patTimer.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
      // 拖拽结束时浏览器仍会派发 click；这里抑制，避免拖动误触发“摸头”
      if (state.dragging) suppressClick.current = true
    },
    [sendNativeEnd],
  )

  const handleContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    window.pet?.showContextMenu().catch(() => undefined)
  }, [])

  const closeBubble = useCallback(() => {
    setBubbleText(null)
    setBubbleAction(undefined)
  }, [])
  const openTasks = useCallback(() => {
    void window.pet
      ?.openTasks()
      .then(() => {
        setBubbleText(null)
        setBubbleAction(undefined)
      })
      .catch((error: unknown) => {
        setBubbleText(`打开任务清单失败：${describeError(error)}`)
        setBubbleAction(undefined)
        setBubbleDurationMs(NORMAL_BUBBLE_DURATION_MS)
        setBubbleRevision((revision) => revision + 1)
      })
  }, [])

  /** HUD 的「打开」按钮：失败只记日志（HUD 活跃时普通气泡被抑制，不弹错误气泡） */
  const openTasksFromHud = useCallback(() => {
    void window.pet?.openTasks().catch((error: unknown) => {
      console.warn('[hud] 打开任务清单失败:', error)
    })
  }, [])

  return (
    <div className="app" onContextMenu={handleContextMenu}>
      {load.phase === 'error' ? (
        <div className="error-bar" role="alert">
          IPC 尚未就绪：{load.message}
        </div>
      ) : null}
      <div className="pet-area">
        {/* A3：受控 Canvas 统一时钟；加载失败显示占位且不发送命中快照（旧 PetSprite 保留未删）。 */}
        <ControlledPetSprite
          state={spriteState}
          action={petAction}
          dimmed={load.phase === 'error'}
          onClick={handleSpriteClick}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />
      </div>
      <div className="bubble-area">
        {cardKind === 'hud' ? (
          <HudCard
            state={urgentTasks}
            hudScope={hudScope}
            now={now}
            onOpenTasks={openTasksFromHud}
          />
        ) : cardKind === 'bubble' && bubbleText !== null ? (
          <Bubble
            key={bubbleRevision}
            text={bubbleText}
            variant={
              bubbleAction === 'open-tasks' ? 'reminder' : load.phase === 'error' ? 'error' : 'line'
            }
            onClose={closeBubble}
            onAction={bubbleAction === 'open-tasks' ? openTasks : undefined}
          />
        ) : null}
      </div>
    </div>
  )
}
