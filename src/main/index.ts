/**
 * main 入口 · Agent-Main（v1 桌宠壳 + 任务清单 / 独立打卡）
 *
 * 启动顺序：
 * 1. `app.whenReady` 之前拿单实例锁，失败直接退出
 * 2. ready 后 setAppUserModelId（必须等于 electron-builder appId）
 * 3. 注入 screen → 校验/创建 0.5 独立 v4 数据根 → 创建透明置顶窗并初始化任务存储
 *    → 再初始化设置存储 → 注册 IPC → 托盘 → 到期提醒
 * 4. 退出：标记 quitting（允许窗口真正关闭）→ 保存位置 / flush 设置与任务 / 销毁托盘
 *
 * 0.5.0：开发/验收只接受带严格标记的显式数据根；打包版无显式配置时只创建当前
 * userData/tasks-v4，不读取、迁移、重置或删除旧版 userData/tasks.json。
 */
import { app, dialog, globalShortcut, screen, powerMonitor } from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import packageMetadata from '../../package.json'

import { IPC } from '@shared/ipc-channels'
import { isDndActive } from '@shared/rules'
import { TASK_DND_START, TASK_DND_END } from '@shared/tasks'
import type { PetEvent } from '@shared/types'

import { registerIpcHandlers } from './ipc'
import { applyAutostart } from './platform/autostart'
import { setScreenApi } from './platform/display'
import {
  prepareNativeMouseHelper,
  resolveNativeMouseHelperSource,
} from './platform/native-mouse-helper'
import { resolvePortableUserDataPath } from './platform/runtime-paths'
import { acquireSingleInstanceLock, installSecondInstanceHandler } from './platform/single-instance'
import { createFocusTimer } from './services/focus-timer'
import { createFocusStore } from './services/focus-store'
import { createFocusNotice } from './services/focus-notice'
import { createDataBackup } from './services/data-backup'
import { createSettingsStore } from './services/settings-store'
import {
  resolveTaskDataIsolation,
  resolveTaskDataApprovedRoot,
  TASK_DATA_APPROVED_ROOT_ENV,
  TASK_DATA_ISOLATION_ENV,
  TaskDataIsolationError,
} from './services/task-data-isolation'
import { createTaskHud } from './services/task-hud'
import { createTaskReminder } from './services/task-reminder'
import { createTaskStoreV4 } from './services/task-store-v4'
import { createTray, destroyTray, refreshTrayTooltip } from './tray'
import {
  createPetWindow,
  getPetWindow,
  markQuitting,
  savePlacementNow,
  setVisible,
} from './windows/pet-window'
import { createSettingsWindow } from './windows/settings-window'
import { createTasksWindow, getTasksWindow } from './windows/tasks-window'

/** 必须与 electron-builder.yml 的 appId 一致 */
const APP_USER_MODEL_ID = 'com.deepseek.whalepet'

/** 任务提醒/汇总气泡固定 12 秒（0.4.2：原 8s；renderer 读取事件 durationMs 自动消失） */
const TASK_BUBBLE_DURATION_MS = 12_000

/** 气泡 id 只需窗口内唯一（renderer 用它去重/关闭） */
let bubbleSeq = 0
let reminderUntil = 0

function nextBubbleId(prefix: string): string {
  bubbleSeq += 1
  return `${prefix}-${String(Date.now())}-${String(bubbleSeq)}`
}

/** 向宠物窗发送应用内气泡；窗口不存在/已销毁/隐藏时静默跳过。成功返回 bubbleId。 */
function sendBubbleToPet(text: string): string | null {
  const win = getPetWindow()
  if (
    win === null ||
    win.webContents.isDestroyed() ||
    !win.isVisible() ||
    win.webContents.isLoadingMainFrame()
  )
    return null
  const now = Date.now()
  const bubbleId = nextBubbleId('task')
  const event: PetEvent = {
    type: 'bubble',
    bubble: {
      id: bubbleId,
      text,
      createdAt: now,
      durationMs: TASK_BUBBLE_DURATION_MS,
      action: 'open-tasks',
    },
  }
  try {
    win.webContents.send(IPC.event, event)
  } catch (error) {
    console.warn('[main] 气泡发送失败:', error)
    return null
  }
  reminderUntil = performance.now() + TASK_BUBBLE_DURATION_MS
  return bubbleId
}

/** 撤下已显示的提醒/汇总气泡（不依赖窗口可见：隐藏时 renderer 也会清掉） */
function dismissBubbleToPet(bubbleId: string): void {
  const win = getPetWindow()
  if (win === null || win.webContents.isDestroyed()) return
  try {
    win.webContents.send(IPC.event, {
      type: 'bubble-dismiss',
      bubbleId,
    } satisfies PetEvent)
  } catch (error) {
    console.warn('[main] 气泡撤下失败:', error)
  }
}

/** 向宠物窗广播 main → renderer 事件（HUD 状态等）；窗口不可用时静默跳过 */
function sendEventToPet(event: PetEvent): void {
  const win = getPetWindow()
  if (win === null || win.webContents.isDestroyed()) return
  win.webContents.send(IPC.event, event)
}

/**
 * 0.4.3 A1：把原生鼠标 helper 复制到 Medium 目录（%LOCALAPPDATA%）后再启动，
 * 避免从 Low 工作区/安装目录直接运行。任何失败都返回 null（拖拽新会话 fail closed，
 * 旧 move-by 保留）；不会回退到“无物理检查的拖拽”。
 */
function prepareNativeMouseHelperPath(): string | null {
  try {
    const source = resolveNativeMouseHelperSource({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
    })
    if (source === null) {
      console.error('[native-mouse] helper 源文件缺失：新拖拽会话 fail closed（旧 move-by 保留）')
      return null
    }
    const mediumRoot = process.env['WHALE_NATIVE_HELPER_ROOT'] ?? process.env['LOCALAPPDATA']
    if (!mediumRoot || !isAbsolute(mediumRoot)) {
      console.error('[native-mouse] Medium 目录不可用：新拖拽会话 fail closed')
      return null
    }
    const target = prepareNativeMouseHelper({ sourcePath: source, targetRoot: mediumRoot })
    console.info('[native-mouse] helper 已复制到 Medium 目录并完成字节校验')
    return target
  } catch (error) {
    console.error(
      '[native-mouse] helper 准备失败：新拖拽会话 fail closed（旧 move-by 保留）:',
      error,
    )
    return null
  }
}

/** 0.4.3 A3：dev 用 appPath/assets，packaged 用 resources/assets；缺失时角色穿透（托盘重试）。 */
function resolveHitMaskManifestPath(): string | null {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'assets', 'hit-masks', 'manifest.json')]
    : [
        join(app.getAppPath(), 'assets', 'hit-masks', 'manifest.json'),
        join(process.cwd(), 'assets', 'hit-masks', 'manifest.json'),
        // electron-vite/smoke 直接运行 out/main/index.js 时 appPath 可能不是仓库根。
        join(__dirname, '../../assets', 'hit-masks', 'manifest.json'),
      ]
  const manifestPath = candidates.find((candidate) => existsSync(candidate))
  if (manifestPath === undefined) {
    console.error('[hit-mask] manifest 缺失（角色穿透，托盘可重试）')
    return null
  }
  return manifestPath
}

function onReady(): void {
  app.setAppUserModelId(APP_USER_MODEL_ID)

  // display.ts 不直接 import electron：这里注入 screen，便于纯几何函数单测
  setScreenApi(screen)
  const userData = app.getPath('userData')
  // 开发/验收保持显式门禁；打包版首次启动只在当前 userData 下创建独立 tasks-v4。
  // 该步骤先于任务存储初始化，旧版 userData/tasks.json 永远不会成为候选源。
  const isolated = resolveTaskDataIsolation({
    isPackaged: app.isPackaged,
    requestedRoot: process.env[TASK_DATA_ISOLATION_ENV],
    approvedRoot: process.env[TASK_DATA_APPROVED_ROOT_ENV],
    cwd: process.cwd(),
    userDataRoot: userData,
  })
  const tasks = createTaskStoreV4({ filePath: isolated.filePath })
  createPetWindow({
    initiallyVisible: !process.argv.includes('--hidden'),
    nativeMouseHelperPath: prepareNativeMouseHelperPath(),
    hitMaskManifestPath: resolveHitMaskManifestPath(),
  })

  // 设置仍沿用独立 settings.json；任务文件只使用上方通过门禁的隔离 v4 路径。
  const settings = createSettingsStore(join(userData, 'settings.json'))
  // 启动时对齐自启状态；dev/portable 下为 no-op（设置值仍保存）
  applyAutostart(settings.get().autostart)

  /** 托盘 tooltip 摘要：今日未完成数（数据变化后由 IPC handler 刷新） */
  const taskSummary = (): string => {
    try {
      const stats = tasks.getStats(Date.now())
      const remaining = Math.max(0, stats.todayTotal - stats.todayDone)
      return `今日还有 ${String(remaining)} 项`
    } catch {
      return '任务数据读取失败，请打开任务清单查看'
    }
  }

  // HUD（0.4，契约 2.0）：HUD 只含活动任务；普通提醒排队/汇总；任务/项目/设置变化后由 IPC 刷新
  const hud = createTaskHud({
    getTasks: () => tasks.getTasks(),
    getProjects: () => tasks.getProjects(),
    getSettings: () => settings.get(),
    sendEvent: sendEventToPet,
    sendBubble: sendBubbleToPet,
    dismissBubble: dismissBubbleToPet,
    consumeReminder: (input) => {
      tasks.consumeReminder(input)
    },
    bubbleDurationMs: TASK_BUBBLE_DURATION_MS,
  })

  // Explicit test roots are synthetic and never fall back to a personal profile.
  const focusRoot = process.env[TASK_DATA_ISOLATION_ENV] !== undefined ? isolated.root : userData
  let nextNoticeCheck = 0
  const notice = createFocusNotice({
    visible: () => getPetWindow()?.isVisible() === true,
    priorityBusy: () => {
      if (performance.now() < reminderUntil) return true
      const urgent = hud.getState(Date.now())
      return urgent.total > 0 || urgent.queued > 0
    },
    send: (text, durationMs) => {
      const win = getPetWindow()
      if (!win || win.webContents.isDestroyed() || win.webContents.isLoadingMainFrame())
        return false
      try {
        win.webContents.send(IPC.event, {
          type: 'bubble',
          bubble: {
            source: 'focus',
            id: nextBubbleId('focus'),
            text,
            createdAt: Date.now(),
            durationMs,
          },
        } satisfies PetEvent)
        return true
      } catch {
        return false
      }
    },
  })
  const focus = createFocusTimer(createFocusStore(focusRoot), (state, completed) => {
    const now = performance.now()
    notice.change(state, completed, now)
    if (completed) {
      if (isDndActive(Date.now(), { enabled: true, start: TASK_DND_START, end: TASK_DND_END }))
        notice.cancel()
      nextNoticeCheck = now + 250
    }
    for (const win of [getPetWindow(), getTasksWindow()]) {
      if (!win || win.webContents.isDestroyed()) continue
      try {
        win.webContents.send(IPC.event, { type: 'focus', focus: state } satisfies PetEvent)
      } catch (error) {
        console.warn('[focus] 发送失败，回焦时重新同步', error)
      }
    }
  })
  const backup = createDataBackup({
    focusRoot,
    taskData: isolated,
    userData,
    appVersion: packageMetadata.version,
    ...(process.env[TASK_DATA_ISOLATION_ENV] !== undefined || !app.isPackaged
      ? {
          approvedRoot: resolveTaskDataApprovedRoot(
            process.env[TASK_DATA_APPROVED_ROOT_ENV],
            process.cwd(),
          ),
        }
      : {}),
    getTasks: () => tasks.getData(),
    getSettings: () => settings.get(),
    getSettingsError: () => settings.getLoadError(),
  })
  registerIpcHandlers({ settings, tasks, hud, backup, focus })
  createTray({
    settings,
    openSettings: createSettingsWindow,
    openTasks: createTasksWindow,
    getTaskSummary: taskSummary,
  })

  // 到期提醒：30s tick；宠物窗隐藏时跳过不消费，显示后补发（docs/35 §4）
  // 提前量每 tick 从设置/任务覆盖读取；HUD 活跃时普通提醒排队，空闲汇总
  const reminder = createTaskReminder({
    getTasks: () => tasks.getTasks(),
    consumeReminder: (input) => {
      tasks.consumeReminder(input)
    },
    sendBubble: (text) => sendBubbleToPet(text) !== null,
    getSettings: () => settings.get(),
    hud,
    isPetVisible: () => {
      refreshTrayTooltip()
      const win = getPetWindow()
      return win !== null && win.isVisible() && !win.webContents.isLoadingMainFrame()
    },
  })
  reminder.start()
  // Defer a completion by one turn so a simultaneous task reminder can claim the bubble.
  const focusLoop = setInterval(() => {
    try {
      const now = performance.now()
      if (now >= nextNoticeCheck) {
        notice.tick(now, Date.now())
        nextNoticeCheck = now + 1000
      }
      if (focus.needsTick()) focus.tick()
    } catch (error) {
      notice.cancel()
      console.warn('[focus] 专注状态检查失败', error)
    }
  }, 250)
  powerMonitor.on('suspend', focus.interrupt)

  // 全局快捷键 Ctrl+Alt+T：打开任务清单（被占用/不支持时静默忽略）
  try {
    const registered = globalShortcut.register('CommandOrControl+Alt+T', createTasksWindow)
    if (!registered) {
      console.info('[main] 全局快捷键 Ctrl+Alt+T 注册失败（可能已被占用），忽略')
    }
  } catch (error) {
    console.warn('[main] 全局快捷键 Ctrl+Alt+T 注册异常（忽略）:', error)
  }

  app.on('will-quit', () => {
    // 释放全局快捷键（Windows 上不释放可能影响下次注册）
    globalShortcut.unregisterAll()
  })

  app.on('before-quit', () => {
    clearInterval(focusLoop)
    powerMonitor.off('suspend', focus.interrupt)
    focus.interrupt()
    reminder.stop()
    // 设置文件损坏/不可写时 flush 按保护语义抛错：退出路径只记录，不阻止退出、不覆盖原文件
    try {
      settings.flush()
    } catch (error) {
      console.warn('[settings] 退出前保存失败（不阻止退出，原文件保持受保护状态）:', error)
    }
    tasks.flush()
  })

  console.info('[main] DeepSeek 鲸鱼娘 v1 已启动（窗口 + 托盘 + 设置 + 任务清单 + 打卡）')
}

function main(): void {
  // 单实例锁必须先于 whenReady；second-instance 处理器尽早注册
  installSecondInstanceHandler(() => {
    setVisible(true)
  })

  app.on('before-quit', () => {
    // 允许 pet-window 的 close 处理器真正关闭（否则 close 会被拦截为 hide）
    markQuitting()
    savePlacementNow()
    destroyTray()
  })

  // 窗口被销毁（崩溃/退出）后退出进程；正常「关闭」已被 pet-window 转为 hide
  app.on('window-all-closed', () => {
    app.quit()
  })

  void app
    .whenReady()
    .then(onReady)
    .catch((error: unknown) => {
      console.error('[main] 启动失败:', error)
      if (app.isPackaged) {
        const detail =
          error instanceof TaskDataIsolationError
            ? `${error.message}\n\n程序已停止启动，没有读取或修改旧版任务数据。\n错误代码：${error.code}`
            : '程序初始化失败，已安全停止。旧版任务数据不会被迁移或删除。'
        try {
          dialog.showErrorBox('鲸鱼娘启动失败', detail)
        } catch (dialogError) {
          console.error('[main] 无法显示启动错误对话框:', dialogError)
        }
      }
      app.quit()
    })
}

/** portable 的锁、设置和窗口位置必须使用同一个 exe 旁数据目录。 */
function configureRuntimePaths(): boolean {
  const userData = resolvePortableUserDataPath({
    isPackaged: app.isPackaged,
    portableExecutableDir: process.env['PORTABLE_EXECUTABLE_DIR'],
    argv: process.argv,
  })
  if (userData === null) return true
  try {
    mkdirSync(userData, { recursive: true })
    app.setPath('userData', userData)
    return true
  } catch (error) {
    console.error('[main] 无法创建便携版数据目录:', userData, error)
    return false
  }
}

// 数据目录决定单实例锁的作用域，必须先设置，再拿锁，最后 whenReady。
if (configureRuntimePaths() && acquireSingleInstanceLock()) {
  main()
} else {
  app.quit()
}
