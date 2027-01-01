/**
 * A3 受控帧渲染 / 命中快照的纯函数模型（0.4.3；隔离实现，暂不接入 App）
 *
 * 口径（docs/46、Lead 冻结的 IPC 2.2）：
 * - 帧由统一时钟推进，显示与发给 main 的快照来自同一份 layers；
 * - matrix 为素材像素 → 内容区 DIP 的仿射矩阵，包含 240×240 按钮在窗口内容区的位置、
 *   object-fit / 状态微动效 / 旋转缩放，不包含 DPR；
 * - 过渡最多两层，按绘制顺序先底后顶，opacity 0–1；
 * - 不在此模块访问 DOM/文件，便于隔离核验。
 */

export const PET_BOX_SIZE = 240
/** 呼吸/微动效的变换原点：与 global.css 的 transform-origin 50% 95% 一致 */
export const PET_TRANSFORM_ORIGIN = { x: 120, y: 228 } as const

export type Matrix6 = [number, number, number, number, number, number]

export interface Matrix2D {
  translateX: number
  translateY: number
  scale: number
  /** 弧度 */
  rotate: number
}

export interface FrameDelayCatalog {
  readonly frameIds: readonly string[]
  readonly delays: readonly number[]
  /** base 状态循环；动作一次播放后停在末帧 */
  readonly loop: boolean
}

export interface RenderedLayer {
  frameId: string
  matrix: Matrix6
  opacity: number
}

/** 由统一时钟求当前帧；非法输入返回 0，避免 NaN 进入绘制/快照 */
export function frameIndexAt(elapsedMs: number, delays: readonly number[], loop: boolean): number {
  const frameCount = delays.length
  if (frameCount === 0) return 0
  const total = delays.reduce((sum, delay) => sum + (Number.isFinite(delay) ? delay : 0), 0)
  if (!Number.isFinite(elapsedMs) || total <= 0) return 0
  if (!loop && elapsedMs >= total) return frameCount - 1
  let remainder = loop ? ((elapsedMs % total) + total) % total : elapsedMs
  for (let index = 0; index < frameCount; index++) {
    const delay = delays[index] ?? 0
    if (remainder < delay) return index
    remainder -= delay
  }
  return frameCount - 1
}

/** source-over 两层混合：过渡进度 0 → 旧层 1 / 新层 0，1 → 仅新层 */
export function transitionLayers(
  previousFrameId: string | null,
  currentFrameId: string,
  mix: number,
): { frameId: string; opacity: number }[] {
  const clamped = Number.isFinite(mix) ? Math.min(1, Math.max(0, mix)) : 1
  if (previousFrameId === null || clamped >= 1) {
    return [{ frameId: currentFrameId, opacity: 1 }]
  }
  if (clamped <= 0) return [{ frameId: previousFrameId, opacity: 1 }]
  return [
    { frameId: previousFrameId, opacity: 1 - clamped },
    { frameId: currentFrameId, opacity: clamped },
  ]
}

/** 单位矩阵 */
export function identityMatrix(): Matrix6 {
  return [1, 0, 0, 1, 0, 0]
}

/** 矩阵乘法 a ∘ b（先应用 b，再应用 a） */
export function multiplyMatrix(a: Matrix6, b: Matrix6): Matrix6 {
  const [a0, a1, a2, a3, a4, a5] = a
  const [b0, b1, b2, b3, b4, b5] = b
  return [
    a0 * b0 + a2 * b1,
    a1 * b0 + a3 * b1,
    a0 * b2 + a2 * b3,
    a1 * b2 + a3 * b3,
    a0 * b4 + a2 * b5 + a4,
    a1 * b4 + a3 * b5 + a5,
  ]
}

/** 平移矩阵 */
export function translationMatrix(x: number, y: number): Matrix6 {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return identityMatrix()
  return [1, 0, 0, 1, x, y]
}

/**
 * object-fit: contain：素材像素居中放进 boxW×boxH，留白不拉伸。
 * 尺寸非法时退回单位矩阵（调用方应拒绝发送快照）。
 */
export function fitMatrix(
  width: number,
  height: number,
  boxWidth = PET_BOX_SIZE,
  boxHeight = PET_BOX_SIZE,
): Matrix6 {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    boxWidth <= 0 ||
    boxHeight <= 0
  ) {
    return identityMatrix()
  }
  const scale = Math.min(boxWidth / width, boxHeight / height)
  return [scale, 0, 0, scale, (boxWidth - width * scale) / 2, (boxHeight - height * scale) / 2]
}

/** 绕 origin 缩放/旋转后再平移（对应 CSS transform-origin + translate） */
export function originTransform(
  transform: Matrix2D,
  originX = PET_TRANSFORM_ORIGIN.x,
  originY = PET_TRANSFORM_ORIGIN.y,
): Matrix6 {
  const scale = Number.isFinite(transform.scale) && transform.scale > 0 ? transform.scale : 1
  const rotate = Number.isFinite(transform.rotate) ? transform.rotate : 0
  const translateX = Number.isFinite(transform.translateX) ? transform.translateX : 0
  const translateY = Number.isFinite(transform.translateY) ? transform.translateY : 0
  const cos = Math.cos(rotate)
  const sin = Math.sin(rotate)
  const a = cos * scale
  const b = sin * scale
  const c = -sin * scale
  const d = cos * scale
  return [
    a,
    b,
    c,
    d,
    originX + translateX - (a * originX + c * originY),
    originY + translateY - (b * originX + d * originY),
  ]
}

function cos01(phase: number): number {
  // 0 → 0，0.5 → 1，1 → 0，ease-in-out 近似；用于复刻 CSS 无限关键帧
  return (1 - Math.cos(2 * Math.PI * Math.max(0, Math.min(1, phase)))) / 2
}

/** 呼吸（global.css pet-breathe 3.2s：50% 时 -0.5px / 1.006） */
export function breathTransform(elapsedMs: number): Matrix2D {
  const phase = (((elapsedMs % 3200) + 3200) % 3200) / 3200
  const value = cos01(phase)
  return { translateX: 0, translateY: -0.5 * value, scale: 1 + 0.006 * value, rotate: 0 }
}

/** 状态微动效（happy pet-bounce 0.9s / sleepy pet-drowse 4s） */
export function stateTransform(state: 'idle' | 'happy' | 'sleepy', elapsedMs: number): Matrix2D {
  if (state === 'happy') {
    const phase = (((elapsedMs % 900) + 900) % 900) / 900
    const value =
      phase < 0.45 ? cos01((phase / 0.45) * 0.5) : cos01(0.5 + ((phase - 0.45) / 0.55) * 0.5)
    return { translateX: 0, translateY: -3 * value, scale: 1 + 0.01 * value, rotate: 0 }
  }
  if (state === 'sleepy') {
    const phase = (((elapsedMs % 4000) + 4000) % 4000) / 4000
    const value = cos01(phase)
    return {
      translateX: 0,
      translateY: value,
      scale: 1,
      rotate: ((-0.4 + 0.8 * value) * Math.PI) / 180,
    }
  }
  return { translateX: 0, translateY: 0, scale: 1, rotate: 0 }
}

/**
 * 显示矩阵：fit → 状态微动效 → 呼吸（与 global.css 的 body/visual 两层 transform 一致）。
 * 静态模式（减少动态/隐藏）不做任何动画变换，避免快照与实际显示不一致。
 */
export function displayMatrix(
  frameWidth: number,
  frameHeight: number,
  state: 'idle' | 'happy' | 'sleepy',
  stateElapsedMs: number,
  breathElapsedMs: number,
  staticMode: boolean,
): Matrix6 {
  const fit = fitMatrix(frameWidth, frameHeight)
  if (staticMode) return fit
  const stateMatrix = originTransform(stateTransform(state, stateElapsedMs))
  const breathMatrix = originTransform(breathTransform(breathElapsedMs))
  return multiplyMatrix(breathMatrix, multiplyMatrix(stateMatrix, fit))
}

/** 内容区偏移（canvas 在窗口内容区中的实际位置，DIP；不含 DPR） */
export function contentMatrix(base: Matrix6, offsetX: number, offsetY: number): Matrix6 {
  return multiplyMatrix(translationMatrix(offsetX, offsetY), base)
}

/** 构造快照 layers；调用方负责保证 frameId 存在且矩阵有限 */
export function snapshotLayers(
  layers: readonly { frameId: string; matrix: Matrix6; opacity: number }[],
): { frameId: string; matrix: Matrix6; opacity: number }[] {
  return layers.slice(0, 2).map((layer) => ({
    frameId: layer.frameId,
    matrix: [
      layer.matrix[0],
      layer.matrix[1],
      layer.matrix[2],
      layer.matrix[3],
      layer.matrix[4],
      layer.matrix[5],
    ],
    opacity: Math.min(1, Math.max(0, layer.opacity)),
  }))
}
