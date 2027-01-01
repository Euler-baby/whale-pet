/**
 * 指针命中 → 穿透切换（main 进程轮询）· Agent-Main
 *
 * 为什么用轮询而不是 renderer 的 forward mousemove：
 * - `setIgnoreMouseEvents(true,{forward:true})` 在旧版本 Windows 上不稳定（Electron #51521/#49982，
 *   44.9.0 预期已修但未在本机实测）；
 * - 轮询 `screen.getCursorScreenPoint()` 与命中矩形都不依赖窗口是否收到鼠标事件，
 *   在“窗口不可点（ignore=true）”时同样有效，是 v1 的确定性方案。
 *
 * 规则（docs/05 §2.1/§6）：
 * - 命中精灵矩形 / 气泡实际矩形（renderer 通过 IPC 上报，v1.2）→ ignore=false；
 * - 其余透明区域 → ignore=true（点击落到桌面）；
 * - 固定 +2 DIP 滞回带：进入/离开都用同一外扩矩形，静止在带内不会翻转；
 * - 拖拽期间（moveBy 活动后 300ms）强制 ignore=false，防止拖动中丢失 mouseup；
 * - `WHALE_PET_HIT_TRACE=1` 时逐 tick 输出 JSON 跟踪（宿主定位 99/100 采样差异用）。
 */
import { screen } from 'electron'
import type { BrowserWindow } from 'electron'

import { PET_HIT_RECTS, pointInRect } from '@shared/pet-layout'
import type { PetRect } from '@shared/pet-layout'
import type { Rect } from '@shared/types'

/** 轮询间隔：30Hz；只在窗口可见时运行 */
const POLL_INTERVAL_MS = 33
/** 进入命中区的外扩（DIP）；离开按精确区域，形成 2 DIP 滞回带 */
const HYSTERESIS_DIP = 2
/** moveBy 后保持可点击的宽限期，覆盖一次拖拽的 mouseup */
const DRAG_GRACE_MS = 300
/** 逐 tick 跟踪（仅诊断；默认关闭，避免日志噪声/性能影响） */
const TRACE = process.env['WHALE_PET_HIT_TRACE'] === '1'

let timer: ReturnType<typeof setInterval> | null = null
/** 气泡实际矩形（内容区 DIP）；null = 不可见 */
let bubbleRegion: PetRect | null = null
/** 兼容 1.1 的可见性通道：无矩形时用固定区域兜底 */
let legacyBubbleVisible = false
let draggingUntil = 0
let lastIgnore: boolean | null = null
/**
 * 0.4.3 显式拖拽会话命中锁：pressed/dragging 期间强制可接收鼠标，替代
 * 300ms 最近 moveBy 推断；结束立即释放并重算穿透。
 */
let sessionLocked = false
/** 当前轮询窗口/回调（用于会话结束立即重算穿透） */
let activeWin: BrowserWindow | null = null
let activeSetter: ((ignore: boolean) => void) | null = null
let activeOnTick: (() => void) | null = null
let refreshQueued = false
let inPoll = false
/**
 * A3 角色 alpha 命中提供者：main DIP 光标 + 内容区 bounds → 是否命中可见角色轮廓。
 * null 时回退到旧的固定精灵矩形（只在未接入 A3 的调用方/测试路径出现）。
 */
let activeRoleHit: ((cursor: { x: number; y: number }, contentBounds: Rect) => boolean) | null =
  null
let roleHitErrorLogged = false

function setIgnore(win: BrowserWindow, setter: (ignore: boolean) => void, ignore: boolean): void {
  if (win.isDestroyed()) return
  if (lastIgnore === ignore) return
  lastIgnore = ignore
  setter(ignore)
}

function pollOnce(win: BrowserWindow, setter: (ignore: boolean) => void): void {
  if (win.isDestroyed() || !win.isVisible()) return

  // 0.4.3：显式拖拽会话期间锁定可接收鼠标（避免移动中切 ignore 丢 mouseup）。
  if (sessionLocked) {
    setIgnore(win, setter, false)
    return
  }

  // 旧 moveBy 宽限期：保留旧增量拖拽/回退路径的行为
  if (Date.now() < draggingUntil) {
    setIgnore(win, setter, false)
    return
  }

  const cursor = screen.getCursorScreenPoint()
  const content = win.getContentBounds()
  const px = cursor.x - content.x
  const py = cursor.y - content.y

  // 单一外扩阈值（rect+2 DIP）：静态停在带内也只命中一次且保持，不会随状态来回翻转。
  // （docs/14：曾按 lastIgnore 切换 2/0，导致鼠标静止在 (39,120) 时逐 tick 交替。）
  const margin = HYSTERESIS_DIP
  // 旧固定精灵矩形仅作为未接 A3 时的 fallback；接入后角色命中由 alpha 决定，不回退大矩形。
  const spriteFallbackHit =
    activeRoleHit === null && pointInRect(px, py, PET_HIT_RECTS.sprite, margin)
  const bubbleRect = bubbleRegion ?? (legacyBubbleVisible ? PET_HIT_RECTS.bubble : null)
  const bubbleHit = bubbleRect !== null && pointInRect(px, py, bubbleRect, margin)
  let roleHit = false
  if (activeRoleHit !== null) {
    try {
      roleHit = activeRoleHit(cursor, content) === true
      roleHitErrorLogged = false
    } catch (error) {
      if (!roleHitErrorLogged) {
        roleHitErrorLogged = true
        console.error('[hit] 角色 alpha 命中异常（按穿透处理）:', error)
      }
      roleHit = false
    }
  }
  // 判定顺序（docs/46 §6）：A1 session 锁已在上方返回；气泡/HUD 矩形与角色 alpha 任一命中即可接收。
  const ignore = !(spriteFallbackHit || bubbleHit || roleHit)

  if (TRACE) {
    console.log(
      JSON.stringify({
        trace: 'hit',
        t: Date.now(),
        cursor,
        content,
        px,
        py,
        margin,
        spriteFallbackHit,
        bubbleHit,
        roleHit,
        bubbleRegion,
        ignore,
      }),
    )
  }

  setIgnore(win, setter, ignore)
}

/** 轮询包装：记录是否在 poll 内，避免会话结束回调重入 poll。 */
function poll(win: BrowserWindow, setter: (ignore: boolean) => void): void {
  inPoll = true
  try {
    pollOnce(win, setter)
  } finally {
    inPoll = false
  }
}

/**
 * 创建/恢复轮询；重复调用会先停掉旧的（避免 dev 热重载叠加）。
 * - onTick：拖拽会话心跳/物理检查
 * - roleHit：A3 角色 alpha 命中（main 光标 DIP + 内容区 bounds）；不传则保留旧固定矩形 fallback
 */
export function startPointerHitTest(
  win: BrowserWindow,
  setter: (ignore: boolean) => void,
  onTick?: () => void,
  roleHit?: (cursor: { x: number; y: number }, contentBounds: Rect) => boolean,
): void {
  stopPointerHitTest()
  lastIgnore = null
  activeWin = win
  activeSetter = setter
  activeOnTick = onTick ?? null
  activeRoleHit = roleHit ?? null
  timer = setInterval(() => {
    activeOnTick?.()
    poll(win, setter)
  }, POLL_INTERVAL_MS)
  timer.unref?.()
  poll(win, setter)
}

export function stopPointerHitTest(): void {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  lastIgnore = null
  sessionLocked = false
  activeWin = null
  activeSetter = null
  activeOnTick = null
  activeRoleHit = null
  roleHitErrorLogged = false
  refreshQueued = false
}

/** 请求下一轮立即重算穿透（会话结束/命中锁释放用；避免递归调用 poll） */
function scheduleRefresh(): void {
  if (refreshQueued) return
  refreshQueued = true
  setImmediate(() => {
    refreshQueued = false
    if (activeWin === null || activeSetter === null) return
    poll(activeWin, activeSetter)
  })
}

/** 外部触发穿透重算（A3 托盘 retry / 快照状态变化）；无窗口时 no-op */
export function refreshPointerHit(): void {
  scheduleRefresh()
}

/** 0.4.3：拖拽会话命中锁。true=强制可接收鼠标；false=立即恢复轮廓/矩形命中 */
export function setSessionHitLock(locked: boolean): void {
  if (sessionLocked === locked) return
  sessionLocked = locked
  if (locked) {
    const win = activeWin
    if (win !== null && activeSetter !== null && !win.isDestroyed()) {
      setIgnore(win, activeSetter, false)
    }
    return
  }
  // 结束顺序要求：先解命中锁并立即重算穿透，再由会话保存最后位置。
  // 若当前正处在 poll/onTick 内，延迟一轮避免重入；否则同步重算。
  if (inPoll || activeWin === null || activeSetter === null) {
    scheduleRefresh()
    return
  }
  poll(activeWin, activeSetter)
}

/** 拖拽活动：通知轮询在宽限期内保持可点击（由 window:move-by 调用） */
export function noteDragActivity(): void {
  draggingUntil = Date.now() + DRAG_GRACE_MS
}

/**
 * 气泡实际矩形（v1.2）。renderer 用 getBoundingClientRect 上报；null = 隐藏。
 * 精确矩形避免“气泡可见时整块 300×140 吃掉透明区点击”。
 */
export function setBubbleRegion(rect: PetRect | null): void {
  bubbleRegion = rect
  if (rect !== null) legacyBubbleVisible = false
}

/** 兼容 1.1 的可见性通道（无矩形时用固定区域；新 renderer 不再调用） */
export function setBubbleVisible(visible: boolean): void {
  legacyBubbleVisible = visible
  if (visible) bubbleRegion = null
}
