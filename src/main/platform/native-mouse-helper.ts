/**
 * 原生鼠标按键 helper 的产品侧适配 · Agent-Main（0.4.3 A1）
 *
 * 背景：renderer 丢失 pointerup 后，旧 buttons/心跳可能让拖拽会话一直续租（黏鼠标）。
 * 方案 A 使用极小的 Windows helper 查询主鼠标按钮物理状态；本模块负责：
 * 1. 解析 helper 来源（dev：仓库 native/；packaged：resources/native/）；
 * 2. **运行前复制到 Medium 目录**（默认 %LOCALAPPDATA%\whale-pet-native\<sha256 前缀>\），
 *    绝不从 Low 工作区/安装目录直接启动；
 * 3. 以行协议管理子进程（READY / 请求 id / 回应 id:state）。
 *
 * fail closed：任何来源缺失、复制/校验失败、spawn 失败、stderr、进程退出、协议错误、
 * 启动/请求超时，都让 read()=null 且 failed()=true。调用方（drag session）必须拒绝开始
 * 拖拽或结束当前会话，禁止退回“无物理检查的拖拽”。
 *
 * 本文件不 import Electron：路径与目标目录由 main 注入，便于 Node 单测。
 */
import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Interface } from 'node:readline'

export const NATIVE_MOUSE_HELPER_NAME = 'mouse-state.exe'

/** 样本最大年龄：超过即视为未知（拖拽会话拒绝/结束） */
export const MAX_SAMPLE_AGE_MS = 250
const STARTUP_TIMEOUT_MS = 5000
const REQUEST_TIMEOUT_MS = 2000
const REFRESH_TIMEOUT_MS = 250
const POLL_INTERVAL_MS = 33

export interface NativeMouseSample {
  down: boolean
  /** 请求发出时刻（main 时钟）；保守包含 IPC/helper 延迟 */
  at: number
}

export interface NativeMouseProbe {
  read(): NativeMouseSample | null
  failed(): boolean
  /**
   * begin 前强制取得新鲜样本：已有新鲜样本直接复用；否则最多刷新超时。
   * 失败/超时返回 null（调用方 fail closed）。
   */
  refresh(): Promise<NativeMouseSample | null>
  stop(): void
}

export interface NativeMouseHelperLocationOptions {
  isPackaged: boolean
  resourcesPath: string
  appPath: string
}

export interface PrepareNativeMouseHelperOptions {
  sourcePath: string
  /** Medium 可写根目录（main 注入 %LOCALAPPDATA%）；复制目标在其下 */
  targetRoot: string
}

const HELPER_COPY_DIR = 'whale-pet-native'

function assertNonEmptyFile(filePath: string): void {
  let stat
  try {
    stat = statSync(filePath)
  } catch {
    throw new Error(`原生鼠标 helper 不存在：${filePath}`)
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`原生鼠标 helper 不是有效文件：${filePath}`)
  }
}

export function hashFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/**
 * 解析 helper 来源路径；不存在/无效返回 null（调用方按 helper-unavailable fail closed）。
 * packged 与 dev 路径都必须在启动前复制到 Medium 目录，不能直接 spawn 此处路径。
 */
export function resolveNativeMouseHelperSource(
  options: NativeMouseHelperLocationOptions,
): string | null {
  const candidate = options.isPackaged
    ? join(options.resourcesPath, 'native', NATIVE_MOUSE_HELPER_NAME)
    : join(options.appPath, 'native', 'mouse-state', 'bin', NATIVE_MOUSE_HELPER_NAME)
  try {
    assertNonEmptyFile(candidate)
    return candidate
  } catch {
    return null
  }
}

/**
 * 把 helper 复制到 Medium 目录并校验字节一致。
 *
 * 目标：`<targetRoot>/whale-pet-native/<sha256 前 16 位>/mouse-state.exe`。
 * 同一 hash 已存在且校验一致时复用；复制使用同目录临时文件 + rename，失败清理临时文件。
 * 不修改来源文件；不把 helper 写入 Low 工作区/安装目录。
 */
export function prepareNativeMouseHelper(options: PrepareNativeMouseHelperOptions): string {
  const sourcePath = options.sourcePath
  if (!isAbsolute(sourcePath)) throw new Error('原生鼠标 helper 来源必须是绝对路径')
  assertNonEmptyFile(sourcePath)
  if (!isAbsolute(options.targetRoot)) throw new Error('原生鼠标 helper 目标根目录必须是绝对路径')

  const sourceHash = hashFile(sourcePath)
  const copyDir = join(options.targetRoot, HELPER_COPY_DIR, sourceHash.slice(0, 16))
  const targetPath = join(copyDir, NATIVE_MOUSE_HELPER_NAME)

  mkdirSync(copyDir, { recursive: true })
  if (existsSync(targetPath)) {
    try {
      if (hashFile(targetPath) === sourceHash) return targetPath
    } catch {
      // 损坏/不可读：删除后重新复制
    }
    rmSync(targetPath, { force: true })
  }

  const tmpPath = `${targetPath}.tmp-${String(process.pid)}-${String(Date.now())}`
  try {
    copyFileSync(sourcePath, tmpPath)
    if (hashFile(tmpPath) !== sourceHash) {
      throw new Error('原生鼠标 helper 复制后字节校验失败')
    }
    renameSync(tmpPath, targetPath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw new Error(
      `无法把原生鼠标 helper 复制到 Medium 目录（fail closed）：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  if (hashFile(targetPath) !== sourceHash) {
    throw new Error('原生鼠标 helper 目标文件字节校验失败（fail closed）')
  }
  return targetPath
}

export interface NativeMouseProbeOptions {
  now?: () => number
  onSample?: () => void
  pollIntervalMs?: number
  startupTimeoutMs?: number
  requestTimeoutMs?: number
  refreshTimeoutMs?: number
  maxSampleAgeMs?: number
}

function assertProbeHelperPath(helperPath: string): void {
  if (!isAbsolute(helperPath)) throw new Error('helper 路径必须是绝对路径')
  if (!helperPath.toLowerCase().endsWith(NATIVE_MOUSE_HELPER_NAME)) {
    throw new Error(`helper 文件名必须是 ${NATIVE_MOUSE_HELPER_NAME}`)
  }
  assertNonEmptyFile(helperPath)
}

/**
 * 启动 helper 并维护最新物理按键样本。必须在复制到 Medium 目录后调用。
 * 所有失败路径统一 fail closed。
 */
export function createNativeMouseProbe(
  helperPath: string,
  options: NativeMouseProbeOptions = {},
): NativeMouseProbe {
  assertProbeHelperPath(helperPath)
  const now = options.now ?? Date.now
  const onSample = options.onSample ?? ((): void => undefined)
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS
  const startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
  const refreshTimeoutMs = options.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS
  const maxSampleAgeMs = options.maxSampleAgeMs ?? MAX_SAMPLE_AGE_MS

  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn(helperPath, [], {
      windowsHide: true,
      cwd: dirname(helperPath),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new Error(
      `无法启动原生鼠标 helper（fail closed）：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  let pending: { id: number; at: number } | null = null
  let sequence = 0
  let sample: NativeMouseSample | null = null
  let failed = false
  let ready = false
  const waiters = new Set<(value: NativeMouseSample | null, requestId?: number) => void>()
  const readinessWaiters = new Set<() => void>()
  let timer: ReturnType<typeof setInterval> | null = null
  let startupTimer: ReturnType<typeof setTimeout> | null = null
  let lines: Interface | null = null

  const publishReadiness = (): void => {
    for (const resolve of readinessWaiters) resolve()
    readinessWaiters.clear()
  }

  const settleWaiters = (value: NativeMouseSample | null, requestId = Infinity): void => {
    for (const waiter of waiters) waiter(value, requestId)
    waiters.clear()
  }

  const fail = (): void => {
    if (failed) return
    failed = true
    if (timer !== null) clearInterval(timer)
    if (startupTimer !== null) clearTimeout(startupTimer)
    timer = null
    startupTimer = null
    sample = null
    pending = null
    if (lines !== null) {
      try {
        lines.close()
      } catch {
        // 已关闭
      }
    }
    try {
      child.stdin.destroy()
    } catch {
      // 已销毁
    }
    child.kill()
    settleWaiters(null)
    publishReadiness()
    onSample()
  }

  child.on('error', fail)
  child.on('exit', fail)
  child.stdin.on('error', fail)
  // stderr 出现一律 fail closed；不记录 helper 任意输出（避免泄露路径）。
  child.stderr.on('data', fail)

  lines = createInterface({ input: child.stdout })
  lines.on('line', (line: string) => {
    if (failed) return
    if (line.startsWith('READY:')) {
      // 启动预采样只作就绪/API 可用信号，绝不作为拖拽起始样本。
      if (ready || sample !== null || !/^READY:[01]$/.test(line)) {
        fail()
        return
      }
      ready = true
      if (startupTimer !== null) clearTimeout(startupTimer)
      startupTimer = null
      publishReadiness()
      return
    }
    const match = /^(\d{1,12}):([01])$/.exec(line)
    if (match === null || pending === null) {
      fail()
      return
    }
    if (Number(match[1]) !== pending.id) {
      fail()
      return
    }
    const request = pending
    pending = null
    ready = true
    if (startupTimer !== null) clearTimeout(startupTimer)
    startupTimer = null
    const latency = now() - request.at
    sample = latency <= maxSampleAgeMs ? { down: match[2] === '1', at: request.at } : null
    onSample()
    settleWaiters(sample, request.id)
  })
  lines.on('close', () => {
    if (!failed) fail()
  })

  const sendRequest = (): void => {
    if (failed || !ready || pending !== null) return
    pending = { id: ++sequence, at: now() }
    try {
      child.stdin.write(`${String(pending.id)}\n`)
    } catch {
      fail()
    }
  }

  const poll = (): void => {
    if (failed) return
    if (pending !== null && now() - pending.at > maxSampleAgeMs) {
      sample = null
      onSample()
    }
    if (pending !== null && now() - pending.at > requestTimeoutMs) {
      fail()
      return
    }
    if (pending === null) sendRequest()
  }

  timer = setInterval(poll, pollIntervalMs)
  timer.unref?.()
  startupTimer = setTimeout(() => {
    if (!ready) fail()
  }, startupTimeoutMs)
  startupTimer.unref?.()
  poll()

  const refresh = (): Promise<NativeMouseSample | null> => {
    // Wait for helper startup before applying the short refresh deadline; otherwise a cold
    // helper can make the first press look like a release.
    if (!ready && !failed) {
      return new Promise((resolve) => {
        const afterReady = (): void => {
          resolve(refresh())
        }
        readinessWaiters.add(afterReady)
      })
    }
    return new Promise((resolve) => {
      if (failed) {
        resolve(null)
        return
      }
      // Only accept a response to a request sent after this refresh started. A cached sample
      // or an in-flight poll response from before pointerdown would still be "up".
      const minimumRequestId = sequence + 1
      let settled = false
      let timeout: ReturnType<typeof setTimeout> | null = null
      const waiter = (value: NativeMouseSample | null, requestId = Infinity): void => {
        if (settled || requestId < minimumRequestId) return
        settled = true
        if (timeout !== null) clearTimeout(timeout)
        waiters.delete(waiter)
        resolve(value)
      }
      timeout = setTimeout(() => {
        waiter(null)
      }, refreshTimeoutMs)
      timeout.unref?.()
      waiters.add(waiter)
      sendRequest()
    })
  }

  return {
    read: () => sample,
    failed: () => failed,
    refresh,
    stop: fail,
  }
}
