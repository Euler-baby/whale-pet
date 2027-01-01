/**
 * A3 透明命中：纯几何与双层 alpha 合成 · Agent-Main（0.4.3）
 *
 * 口径（docs/44 §2.2、docs/46 §5）：
 * - main 读到的光标是屏幕 DIP；减去 `getContentBounds()` 原点得到内容区 DIP；
 * - renderer 提供每层 `matrix`（素材像素 → 内容区 DIP，已含按钮偏移/transform/object-fit/旋转缩放）；
 * - main 逆矩阵把内容区点映射回素材像素，读取 8-bit alpha；
 * - 过渡时最多两层同时可见，按绘制顺序做 source-over 合成后再与阈值比较；
 *   不能取两层并集，也不能只在按钮矩形里硬判。
 * - 非法矩阵/缺帧/空 mask → 返回 null/false（角色穿透），由调用方决定 fallback。
 *
 * 本文件不 import Electron、不读文件；供 pointer-hit 与单测共用。
 */
import type { Rect } from '@shared/types'

export interface Point {
  x: number
  y: number
}

/** [a, b, c, d, e, f] 与 Canvas setTransform 一致；把素材像素映射到内容区 DIP */
export type AffineMatrix = readonly [number, number, number, number, number, number]

/** 单帧 8-bit alpha 平面（row-major，长度必须 = width × height） */
export interface AlphaMask {
  readonly width: number
  readonly height: number
  readonly alpha: Uint8Array
}

export interface HitMaskLayer {
  frameId: string
  matrix: AffineMatrix
  /** 0..1；两层过渡时的实际视觉权重 */
  opacity: number
}

export interface HitMaskSnapshot {
  generation: string
  seq: number
  layers: HitMaskLayer[]
}

export interface HitTestOptions {
  /** alpha 阈值（0..255）；16/255 为原型候选，不是已冻结承诺 */
  threshold?: number
  /**
   * 边缘容差（内容区 DIP）：0 = 精确采样；>0 时在周边 8 点取最大合成 alpha，
   * 仅用于 1–2 DIP 边缘，不能填掉明显透明孔（大孔仍会透）。
   */
  toleranceDip?: number
}

export const HIT_ALPHA_THRESHOLD = 16
export const HIT_TOLERANCE_DIP = 0
const INVALID_DETERMINANT_EPSILON = 1e-10

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function isAffineMatrix(value: unknown): value is AffineMatrix {
  if (!Array.isArray(value) || value.length !== 6) return false
  if (!value.every((item) => isFiniteNumber(item))) return false
  const [a, b, c, d] = value as [number, number, number, number, number, number]
  return Number.isFinite(a * d - b * c)
}

export function isInvertibleMatrix(matrix: AffineMatrix): boolean {
  const det = matrix[0] * matrix[3] - matrix[1] * matrix[2]
  return Number.isFinite(det) && Math.abs(det) >= INVALID_DETERMINANT_EPSILON
}

/** 内容区坐标：屏幕 DIP 光标 − 内容区原点（均为 DIP） */
export function contentPointFromScreen(cursor: Point, contentBounds: Rect): Point | null {
  if (
    !isFiniteNumber(cursor.x) ||
    !isFiniteNumber(cursor.y) ||
    !isFiniteNumber(contentBounds.x) ||
    !isFiniteNumber(contentBounds.y)
  ) {
    return null
  }
  return { x: cursor.x - contentBounds.x, y: cursor.y - contentBounds.y }
}

/** 逆矩阵：内容区点 → 素材像素（浮点）；矩阵不可逆/非有限返回 null */
export function inversePoint(matrix: AffineMatrix, point: Point): Point | null {
  if (!isInvertibleMatrix(matrix) || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) {
    return null
  }
  const [a, b, c, d, e, f] = matrix
  const det = a * d - b * c
  const x = point.x - e
  const y = point.y - f
  const sourceX = (d * x - c * y) / det
  const sourceY = (-b * x + a * y) / det
  if (!Number.isFinite(sourceX) || !Number.isFinite(sourceY)) return null
  return { x: sourceX, y: sourceY }
}

/** 读取 mask 在内容区点上的 alpha；越界/非法返回 null（区分“透明=0”） */
export function sampleMaskAlpha(
  mask: AlphaMask,
  matrix: AffineMatrix,
  contentPoint: Point,
): number | null {
  if (mask.alpha.length !== mask.width * mask.height) return null
  const point = inversePoint(matrix, contentPoint)
  if (point === null) return null
  const sx = Math.floor(point.x)
  const sy = Math.floor(point.y)
  if (sx < 0 || sy < 0 || sx >= mask.width || sy >= mask.height) return null
  return mask.alpha[sy * mask.width + sx] ?? null
}

export interface CompositeHitOptions extends HitTestOptions {
  /** 每层最多 2 层；调用方已解析 frameId→mask */
  masks: ReadonlyMap<string, AlphaMask>
}

/** 两层 source-over 合成后的 alpha（0..255）；非法层/缺 mask 返回 null */
export function compositeAlphaAt(
  layers: readonly HitMaskLayer[],
  contentPoint: Point,
  options: CompositeHitOptions,
): number | null {
  if (layers.length < 1 || layers.length > 2) return null
  let alpha = 0
  for (const layer of layers) {
    if (
      !isInvertibleMatrix(layer.matrix) ||
      !isFiniteNumber(layer.opacity) ||
      layer.opacity < 0 ||
      layer.opacity > 1
    ) {
      return null
    }
    const mask = options.masks.get(layer.frameId)
    if (mask === undefined || mask.alpha.length !== mask.width * mask.height) return null
    const sampled = sampleMaskAlpha(mask, layer.matrix, contentPoint)
    if (sampled === null) {
      // 逆映射越界：该层在本点透明（不视为整层非法）
      continue
    }
    const incoming = (sampled / 255) * layer.opacity
    alpha = incoming + alpha * (1 - incoming)
  }
  return Math.round(alpha * 255)
}

function sampleOffsets(toleranceDip: number): Point[] {
  const radius = Math.max(0, toleranceDip)
  if (radius <= 0) return [{ x: 0, y: 0 }]
  const diagonal = radius * Math.SQRT1_2
  return [
    { x: 0, y: 0 },
    { x: radius, y: 0 },
    { x: -radius, y: 0 },
    { x: 0, y: radius },
    { x: 0, y: -radius },
    { x: diagonal, y: diagonal },
    { x: diagonal, y: -diagonal },
    { x: -diagonal, y: diagonal },
    { x: -diagonal, y: -diagonal },
  ]
}

/**
 * 角色 alpha 命中：两层 source-over 后 >= threshold。
 * toleranceDip>0 时只在周边取最大合成值（1–2 DIP 边缘），不把大孔填实。
 */
export function isAlphaHit(
  layers: readonly HitMaskLayer[],
  contentPoint: Point,
  options: CompositeHitOptions,
): boolean {
  const threshold = options.threshold ?? HIT_ALPHA_THRESHOLD
  const tolerance = options.toleranceDip ?? HIT_TOLERANCE_DIP
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 255) return false
  if (!Number.isFinite(tolerance) || tolerance < 0) return false
  for (const offset of sampleOffsets(tolerance)) {
    const alpha = compositeAlphaAt(
      layers,
      { x: contentPoint.x + offset.x, y: contentPoint.y + offset.y },
      options,
    )
    if (alpha === null) return false
    if (alpha >= threshold) return true
  }
  return false
}

/**
 * object-fit: contain 的素材像素 → 内容区 DIP 矩阵（含 box 偏移）。
 * 供 renderer 计算/测试对照；产品快照必须直接携带最终 matrix。
 */
export function containMatrix(
  imageWidth: number,
  imageHeight: number,
  box: Rect,
): AffineMatrix | null {
  if (
    !isFiniteNumber(imageWidth) ||
    !isFiniteNumber(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0 ||
    !isFiniteNumber(box.x) ||
    !isFiniteNumber(box.y) ||
    !isFiniteNumber(box.width) ||
    !isFiniteNumber(box.height) ||
    box.width <= 0 ||
    box.height <= 0
  ) {
    return null
  }
  const scale = Math.min(box.width / imageWidth, box.height / imageHeight)
  return [
    scale,
    0,
    0,
    scale,
    box.x + (box.width - imageWidth * scale) / 2,
    box.y + (box.height - imageHeight * scale) / 2,
  ]
}

/** 动画帧索引：按 delays 累计；非法输入返回 -1（调用方按无效处理） */
export function frameAt(elapsedMs: number, delays: readonly number[]): number {
  if (
    !isFiniteNumber(elapsedMs) ||
    delays.length === 0 ||
    delays.some((delay) => !isFiniteNumber(delay) || delay <= 0)
  ) {
    return -1
  }
  const duration = delays.reduce((sum, delay) => sum + delay, 0)
  if (!Number.isFinite(duration) || duration <= 0) return -1
  let remainder = ((elapsedMs % duration) + duration) % duration
  for (let index = 0; index < delays.length; index += 1) {
    const delay = delays[index] ?? 0
    if (remainder < delay) return index
    remainder -= delay
  }
  return delays.length - 1
}
