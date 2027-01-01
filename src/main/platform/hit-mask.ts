/**
 * A3 透明命中：mask manifest 加载/校验/缓存 + 快照运行时 · Agent-Main（0.4.3）
 *
 * 口径（docs/46 §3/§5/§6）：
 * - 启动时读取一次 `assets/hit-masks/manifest.json` 与每帧 raw 8-bit alpha 平面，
 *   严格校验 schema/尺寸/路径/hash/字节上限后缓存到内存；33ms 轮询不读文件、不接收整图。
 * - renderer 以快照（generation/seq/layers[frameId,matrix,opacity]）报告当前显示状态；
 *   main 用 A1 同口径的屏幕 DIP 光标做逆变换 + 两层 source-over alpha 判定。
 * - 非法/缺帧/过期/首快照缺失 → `isRoleHit()` false（角色穿透）；保留气泡/HUD 矩形
 *   的处理在 pointer-hit 接线时完成，本模块不接管。
 * - 托盘 retry：reload manifest + 清快照 + 通知 renderer 新 generation；旧 generation 的
 *   迟到快照必须被拒绝，避免死轮廓复活。
 *
 * 本文件不 import Electron；路径由 main 注入，方便 Node 单测与隔离 harness。
 */
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, normalize, sep } from 'node:path'

import type { HitMaskRejectReason, Rect } from '@shared/types'

import type { AlphaMask, HitMaskLayer, HitMaskSnapshot, Point } from './hit-mask-geometry'
import {
  contentPointFromScreen,
  HIT_ALPHA_THRESHOLD,
  HIT_TOLERANCE_DIP,
  isAffineMatrix,
  isAlphaHit,
  isInvertibleMatrix,
} from './hit-mask-geometry'

export const HIT_MASK_SCHEMA_VERSION = 1
export const HIT_MASK_MAX_FRAMES = 256
export const HIT_MASK_MAX_DIMENSION = 2048
export const HIT_MASK_MAX_TOTAL_ALPHA_BYTES = 24 * 1024 * 1024
export const HIT_MASK_MAX_MANIFEST_BYTES = 2 * 1024 * 1024
export const HIT_MASK_MAX_SNAPSHOT_AGE_MS = 250

export interface HitMaskFrameMeta {
  id: string
  width: number
  height: number
  /** 相对 manifest 所在目录的 raw alpha 文件 */
  alpha: string
  alphaSha256: string
  alphaBytes?: number
}

export interface HitMaskAnimationMeta {
  name: string
  kind: 'action' | 'base'
  frameIds: string[]
  delays: number[]
}

export interface HitMaskManifest {
  schemaVersion: number
  generator?: string
  sourceHash: string
  frames: HitMaskFrameMeta[]
  animations: HitMaskAnimationMeta[]
}

export interface LoadedHitMaskRepository {
  manifest: HitMaskManifest
  /** manifest 顺序（兼容快照 index 的候选路径；正式 IPC 用 frameId） */
  frameOrder: readonly string[]
  masks: ReadonlyMap<string, AlphaMask>
  totalAlphaBytes: number
}

export type HitMaskLoadReason =
  | 'manifest-missing'
  | 'manifest-invalid'
  | 'alpha-missing'
  | 'alpha-invalid'
  | 'limit-exceeded'
  | 'io-error'

export type HitMaskLoadResult =
  | { ok: true; repository: LoadedHitMaskRepository; reason: null }
  | { ok: false; repository: null; reason: HitMaskLoadReason }

export interface LoadHitMaskOptions {
  manifestPath: string
  maxFrames?: number
  maxDimension?: number
  maxTotalAlphaBytes?: number
  maxManifestBytes?: number
}

const ALPHA_SHA256_PATTERN = /^[a-f0-9]{64}$/i

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeRelativeAlphaPath(value: string): boolean {
  if (value.length === 0 || value.length > 512 || value.includes('\0')) return false
  if (isAbsolute(value)) return false
  const normalized = normalize(value)
  if (normalized.startsWith('..') || isAbsolute(normalized)) return false
  return true
}

/** 校验 alpha 路径 realpath 后仍在 manifest 目录内（拒绝 symlink 越界） */
function resolveAlphaPath(rootRealPath: string, relativePath: string): string | null {
  if (!isSafeRelativeAlphaPath(relativePath)) return null
  let fileRealPath: string
  try {
    fileRealPath = realpathSync(`${rootRealPath}${sep}${relativePath}`)
  } catch {
    return null
  }
  if (fileRealPath !== rootRealPath && !fileRealPath.startsWith(`${rootRealPath}${sep}`)) {
    return null
  }
  return fileRealPath
}

function parseManifest(value: unknown): HitMaskManifest | null {
  if (!isPlainObject(value)) return null
  if (value['schemaVersion'] !== HIT_MASK_SCHEMA_VERSION) return null
  if (typeof value['sourceHash'] !== 'string' || value['sourceHash'].length === 0) return null
  if (!Array.isArray(value['frames']) || !Array.isArray(value['animations'])) return null

  const frames: HitMaskFrameMeta[] = []
  const ids = new Set<string>()
  for (const rawFrame of value['frames']) {
    if (!isPlainObject(rawFrame)) return null
    const id = rawFrame['id']
    const width = rawFrame['width']
    const height = rawFrame['height']
    const alpha = rawFrame['alpha']
    const alphaSha256 = rawFrame['alphaSha256']
    if (typeof id !== 'string' || id.length === 0 || id.length > 128 || ids.has(id)) return null
    if (!isFiniteNumber(width) || !Number.isInteger(width) || width < 1) return null
    if (!isFiniteNumber(height) || !Number.isInteger(height) || height < 1) return null
    if (typeof alpha !== 'string' || typeof alphaSha256 !== 'string') return null
    if (!ALPHA_SHA256_PATTERN.test(alphaSha256)) return null
    const alphaBytes = rawFrame['alphaBytes']
    if (alphaBytes !== undefined) {
      if (!isFiniteNumber(alphaBytes) || alphaBytes !== width * height) return null
    }
    ids.add(id)
    frames.push({
      id,
      width,
      height,
      alpha,
      alphaSha256,
      ...(alphaBytes === undefined ? {} : { alphaBytes }),
    })
  }
  if (frames.length === 0) return null

  const animations: HitMaskAnimationMeta[] = []
  const names = new Set<string>()
  for (const rawAnimation of value['animations']) {
    if (!isPlainObject(rawAnimation)) return null
    const name = rawAnimation['name']
    const kind = rawAnimation['kind']
    const frameIds = rawAnimation['frameIds']
    const delays = rawAnimation['delays']
    if (typeof name !== 'string' || name.length === 0 || name.length > 64 || names.has(name)) {
      return null
    }
    if (kind !== 'action' && kind !== 'base') return null
    if (!Array.isArray(frameIds) || !Array.isArray(delays)) return null
    if (frameIds.length < 1 || frameIds.length !== delays.length) return null
    if (!frameIds.every((frameId) => typeof frameId === 'string' && ids.has(frameId))) return null
    if (!delays.every((delay) => isFiniteNumber(delay) && delay > 0 && delay <= 60_000)) return null
    names.add(name)
    animations.push({
      name,
      kind,
      frameIds: [...(frameIds as string[])],
      delays: [...(delays as number[])],
    })
  }
  if (animations.length === 0) return null

  return {
    schemaVersion: HIT_MASK_SCHEMA_VERSION,
    ...(typeof value['generator'] === 'string' ? { generator: value['generator'] } : {}),
    sourceHash: value['sourceHash'],
    frames,
    animations,
  }
}

/**
 * 同步加载 manifest + alpha 平面。失败返回 reason（不含个人路径）；调用方 fail closed。
 * 单测/隔离 harness 可用很小的合成 mask；生产开启总字节/尺寸上限。
 */
export function loadHitMaskRepository(options: LoadHitMaskOptions): HitMaskLoadResult {
  const maxFrames = options.maxFrames ?? HIT_MASK_MAX_FRAMES
  const maxDimension = options.maxDimension ?? HIT_MASK_MAX_DIMENSION
  const maxTotalAlphaBytes = options.maxTotalAlphaBytes ?? HIT_MASK_MAX_TOTAL_ALPHA_BYTES
  const maxManifestBytes = options.maxManifestBytes ?? HIT_MASK_MAX_MANIFEST_BYTES

  let manifestRealPath: string
  let text: string
  try {
    manifestRealPath = realpathSync(options.manifestPath)
    const stat = statSync(manifestRealPath)
    if (!stat.isFile()) return { ok: false, repository: null, reason: 'manifest-invalid' }
    if (stat.size > maxManifestBytes) {
      return { ok: false, repository: null, reason: 'limit-exceeded' }
    }
    text = readFileSync(manifestRealPath, 'utf8')
  } catch (error) {
    const code = isPlainObject(error) && 'code' in error ? error['code'] : undefined
    return {
      ok: false,
      repository: null,
      reason: code === 'ENOENT' ? 'manifest-missing' : 'io-error',
    }
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, repository: null, reason: 'manifest-invalid' }
  }
  const manifest = parseManifest(raw)
  if (manifest === null) return { ok: false, repository: null, reason: 'manifest-invalid' }
  if (manifest.frames.length > maxFrames) {
    return { ok: false, repository: null, reason: 'limit-exceeded' }
  }

  const root = dirname(manifestRealPath)
  const masks = new Map<string, AlphaMask>()
  let totalAlphaBytes = 0
  for (const frame of manifest.frames) {
    if (frame.width > maxDimension || frame.height > maxDimension) {
      return { ok: false, repository: null, reason: 'limit-exceeded' }
    }
    const byteLength = frame.width * frame.height
    totalAlphaBytes += byteLength
    if (totalAlphaBytes > maxTotalAlphaBytes) {
      return { ok: false, repository: null, reason: 'limit-exceeded' }
    }
    const alphaPath = resolveAlphaPath(root, frame.alpha)
    if (alphaPath === null) return { ok: false, repository: null, reason: 'alpha-missing' }

    let alpha: Buffer
    try {
      const stat = statSync(alphaPath)
      if (!stat.isFile() || stat.size !== byteLength) {
        return { ok: false, repository: null, reason: 'alpha-invalid' }
      }
      alpha = readFileSync(alphaPath)
    } catch {
      return { ok: false, repository: null, reason: 'alpha-missing' }
    }
    const hash = createHash('sha256').update(alpha).digest('hex')
    if (hash !== frame.alphaSha256.toLowerCase()) {
      return { ok: false, repository: null, reason: 'alpha-invalid' }
    }
    masks.set(frame.id, { width: frame.width, height: frame.height, alpha: new Uint8Array(alpha) })
  }

  return {
    ok: true,
    repository: {
      manifest,
      frameOrder: manifest.frames.map((frame) => frame.id),
      masks,
      totalAlphaBytes,
    },
    reason: null,
  }
}

export type HitMaskRuntimeStatus =
  'unloaded' | 'mask-invalid' | 'no-snapshot' | 'ready' | 'snapshot-stale' | 'snapshot-invalid'

export type SnapshotRejectReason = HitMaskRejectReason

export interface HitMaskRuntimeInfo {
  status: HitMaskRuntimeStatus
  loadReason: HitMaskLoadReason | null
  frameCount: number
  generation: string | null
  snapshotAgeMs: number | null
}

export interface HitMaskRuntimeOptions {
  manifestPath: string
  maxSnapshotAgeMs?: number
  threshold?: number
  toleranceDip?: number
  limits?: Omit<LoadHitMaskOptions, 'manifestPath'>
  now?: () => number
}

export interface HitMaskRuntime {
  /** 加载/重载 manifest；重复调用会清理旧缓存与快照 */
  load(): HitMaskLoadResult
  /** 接受 renderer 快照（结构合法才更新；旧 gen/seq 不覆盖当前有效快照） */
  setSnapshot(raw: unknown): { accepted: boolean; reason: SnapshotRejectReason | null }
  /** 光标（屏幕 DIP）在内容区是否命中角色 alpha；false = 穿透 */
  isRoleHit(cursor: Point, contentBounds: Rect): boolean
  /** 托盘 retry：清快照并等待 renderer 新 generation；可选择重读 manifest */
  retry(reloadManifest?: boolean): HitMaskLoadResult | null
  getInfo(): HitMaskRuntimeInfo
  dispose(): void
}

interface AcceptedSnapshot {
  snapshot: HitMaskSnapshot
  receivedAt: number
}

function parseSnapshotLayers(
  rawLayers: unknown,
  frameIds: ReadonlySet<string>,
  frameOrder: readonly string[],
): { layers: HitMaskLayer[]; reason: null } | { layers: null; reason: SnapshotRejectReason } {
  if (!Array.isArray(rawLayers) || rawLayers.length < 1 || rawLayers.length > 2) {
    return { layers: null, reason: 'invalid-layer' }
  }
  const layers: HitMaskLayer[] = []
  for (const rawLayer of rawLayers) {
    if (!isPlainObject(rawLayer)) return { layers: null, reason: 'invalid-layer' }
    const rawMatrix = rawLayer['matrix']
    const opacity = rawLayer['opacity']
    if (!isAffineMatrix(rawMatrix) || !isInvertibleMatrix(rawMatrix)) {
      return { layers: null, reason: 'invalid-layer' }
    }
    if (!isFiniteNumber(opacity) || opacity < 0 || opacity > 1) {
      return { layers: null, reason: 'invalid-layer' }
    }
    const frameIdRaw = rawLayer['frameId']
    const indexRaw = rawLayer['index']
    let frameId: string | null = null
    if (typeof frameIdRaw === 'string') {
      frameId = frameIdRaw
    } else if (isFiniteNumber(indexRaw) && Number.isInteger(indexRaw)) {
      frameId = frameOrder[indexRaw] ?? null
    }
    if (frameId === null || !frameIds.has(frameId)) {
      return { layers: null, reason: 'unknown-frame' }
    }
    layers.push({ frameId, matrix: rawMatrix, opacity })
  }
  return { layers, reason: null }
}

export function createHitMaskRuntime(options: HitMaskRuntimeOptions): HitMaskRuntime {
  const now = options.now ?? Date.now
  const maxSnapshotAgeMs = options.maxSnapshotAgeMs ?? HIT_MASK_MAX_SNAPSHOT_AGE_MS
  const threshold = options.threshold ?? HIT_ALPHA_THRESHOLD
  const toleranceDip = options.toleranceDip ?? HIT_TOLERANCE_DIP

  let repository: LoadedHitMaskRepository | null = null
  let loadReason: HitMaskLoadReason | null = null
  let current: AcceptedSnapshot | null = null
  let snapshotInvalid = false
  /** 已出现过的 generation（含当前）：旧 generation 迟到快照必须被拒绝 */
  const seenGenerations: string[] = []
  let statusWhenNoSnapshot: 'no-snapshot' | 'snapshot-invalid' = 'no-snapshot'

  const rememberGeneration = (generation: string): void => {
    if (seenGenerations.includes(generation)) return
    seenGenerations.push(generation)
    if (seenGenerations.length > 64) seenGenerations.shift()
  }

  const clearSnapshot = (invalid: boolean): void => {
    if (current !== null) rememberGeneration(current.snapshot.generation)
    current = null
    snapshotInvalid = invalid
    statusWhenNoSnapshot = invalid ? 'snapshot-invalid' : 'no-snapshot'
  }

  const load = (): HitMaskLoadResult => {
    const result = loadHitMaskRepository({ manifestPath: options.manifestPath, ...options.limits })
    current = null
    snapshotInvalid = false
    statusWhenNoSnapshot = 'no-snapshot'
    seenGenerations.length = 0
    if (result.ok) {
      repository = result.repository
      loadReason = null
    } else {
      repository = null
      loadReason = result.reason
    }
    return result
  }

  const setSnapshot = (
    raw: unknown,
  ): { accepted: boolean; reason: SnapshotRejectReason | null } => {
    if (repository === null) {
      return { accepted: false, reason: 'mask-unavailable' }
    }
    if (!isPlainObject(raw)) {
      clearSnapshot(true)
      return { accepted: false, reason: 'invalid-layer' }
    }
    const generation = raw['generation']
    const seq = raw['seq']
    if (
      typeof generation !== 'string' ||
      generation.length === 0 ||
      generation.length > 128 ||
      !isFiniteNumber(seq) ||
      !Number.isSafeInteger(seq) ||
      seq < 1
    ) {
      clearSnapshot(true)
      return { accepted: false, reason: 'invalid-layer' }
    }
    const frameIds = new Set(repository.frameOrder)
    const parsedLayers = parseSnapshotLayers(raw['layers'], frameIds, repository.frameOrder)
    if (parsedLayers.layers === null) {
      clearSnapshot(true)
      return { accepted: false, reason: parsedLayers.reason }
    }
    const snapshot: HitMaskSnapshot = { generation, seq, layers: parsedLayers.layers }
    const receivedAt = now()

    if (current === null) {
      // 重试/重载后的首个快照；只要 generation 未出现过就接受（新 generation）。
      if (seenGenerations.includes(generation)) {
        return { accepted: false, reason: 'stale-generation' }
      }
      rememberGeneration(generation)
      current = { snapshot, receivedAt }
      snapshotInvalid = false
      statusWhenNoSnapshot = 'no-snapshot'
      return { accepted: true, reason: null }
    }

    if (generation !== current.snapshot.generation) {
      // 新 generation（重载/换图/DPI 变化）接受；已出现过的是旧代，拒绝。
      if (seenGenerations.includes(generation)) {
        return { accepted: false, reason: 'stale-generation' }
      }
      rememberGeneration(current.snapshot.generation)
      rememberGeneration(generation)
      current = { snapshot, receivedAt }
      snapshotInvalid = false
      return { accepted: true, reason: null }
    }

    if (seq <= current.snapshot.seq) {
      return { accepted: false, reason: 'stale-seq' }
    }
    current = { snapshot, receivedAt }
    snapshotInvalid = false
    return { accepted: true, reason: null }
  }

  const info = (): HitMaskRuntimeInfo => {
    let status: HitMaskRuntimeStatus
    if (repository === null) status = 'mask-invalid'
    else if (current === null) status = statusWhenNoSnapshot
    else if (now() - current.receivedAt > maxSnapshotAgeMs) status = 'snapshot-stale'
    else if (snapshotInvalid) status = 'snapshot-invalid'
    else status = 'ready'
    return {
      status,
      loadReason,
      frameCount: repository?.frameOrder.length ?? 0,
      generation: current?.snapshot.generation ?? null,
      snapshotAgeMs: current === null ? null : Math.max(0, now() - current.receivedAt),
    }
  }

  const isRoleHit = (cursor: Point, contentBounds: Rect): boolean => {
    const infoValue = info()
    if (infoValue.status !== 'ready') return false
    if (repository === null || current === null) return false
    const contentPoint = contentPointFromScreen(cursor, contentBounds)
    if (contentPoint === null) return false
    return isAlphaHit(current.snapshot.layers, contentPoint, {
      masks: repository.masks,
      threshold,
      toleranceDip,
    })
  }

  return {
    load,
    setSnapshot,
    isRoleHit,
    retry(reloadManifest = false): HitMaskLoadResult | null {
      if (reloadManifest) return load()
      clearSnapshot(false)
      return null
    },
    getInfo: info,
    dispose(): void {
      repository = null
      current = null
      loadReason = null
      seenGenerations.length = 0
      snapshotInvalid = false
      statusWhenNoSnapshot = 'no-snapshot'
    },
  }
}
