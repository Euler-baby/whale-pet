/**
 * A3 受控帧精灵（0.4.3；隔离实现，暂未接入 App.tsx）
 *
 * - 用统一 rAF 时钟驱动 Canvas 显示动作/基础帧，替代独立播放的 <img> WebP；
 * - 240×240 按钮、点击/拖拽 pointer 事件、动作时长（由父组件 action 生命周期控制）、
 *   双层淡入淡出、减少动态/隐藏静态模式均保留；
 * - 每帧把与画面同源的 layers（frameId/matrix/opacity）经 window.pet.sendHitMaskSnapshot
 *   发给 main；matrix 为素材像素 → 内容区 DIP，不含 DPR；最多 1 个在途请求，只保留最新待发；
 * - 不读 alpha 文件、不传路径；`hit-mask-retry` 事件会换 generation 并重载帧资源。
 *
 * 接入前提：main 已按 IPC 2.2 消费快照；正式接到 App 前需本轮隔离验证通过。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import type { HitMaskSnapshotInput, PetAction, SpriteState } from '@shared/types'

import { spriteFadeMs } from './actions'
import {
  PET_BOX_SIZE,
  contentMatrix,
  displayMatrix,
  frameIndexAt,
  snapshotLayers,
  transitionLayers,
} from './hit-mask-model'
import {
  hitMaskAnimationByName,
  hitMaskFrameById,
  hitMaskManifest,
  loadFrameImages,
  resetFrameImageCache,
} from './hit-mask-manifest'
import type { PetSpriteProps } from './PetSprite'
import './controlled-pet.css'

interface DisplayedFrame {
  animationName: string
  frameId: string
  frameIndex: number
  action: PetAction | null
  state: SpriteState
}

/** A3 诊断 overlay 状态；默认关闭，仅在 WHALE_A3_DIAGNOSTIC 开启时更新 DOM */
interface DiagnosticState {
  frameId: string
  layerCount: number
  seq: number
  roundtripMs: number | null
  result: string
  drawAt: number
  sentAt: number
  ackAt: number
}

/**
 * 诊断开关。注意 electron-vite 默认只向 renderer 暴露 `VITE_` / `RENDERER_VITE_` 前缀，
 * 直接 `WHALE_A3_DIAGNOSTIC=1` 不会进入 `import.meta.env`；宿主可：
 * - 使用 `RENDERER_VITE_WHALE_A3_DIAGNOSTIC=1`（当前配置可用），或
 * - 由 Lead 在 electron.vite.config renderer 加 envPrefix `WHALE_` 后使用 `WHALE_A3_DIAGNOSTIC=1`，或
 * - 临时用 URL `?a3diag=1` / localStorage / window.__WHALE_A3_DIAGNOSTIC__ = true（dev 诊断）。
 */
function resolveDiagnosticEnabled(): boolean {
  const env = import.meta.env as unknown as Record<string, string | undefined>
  if (
    env.WHALE_A3_DIAGNOSTIC === '1' ||
    env.RENDERER_VITE_WHALE_A3_DIAGNOSTIC === '1' ||
    env.VITE_WHALE_A3_DIAGNOSTIC === '1'
  ) {
    return true
  }
  try {
    if (localStorage.getItem('WHALE_A3_DIAGNOSTIC') === '1') return true
  } catch {
    // localStorage 在受限环境可能抛错；诊断开关保持关闭
  }
  try {
    if (new URLSearchParams(window.location.search).get('a3diag') === '1') return true
  } catch {
    // URL 解析失败忽略
  }
  const win = window as unknown as { __WHALE_A3_DIAGNOSTIC__?: unknown }
  return win.__WHALE_A3_DIAGNOSTIC__ === true
}

function createGenerationId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `gen-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

/** 单次加载/重试缓存；HTMLImageElement 可重复 drawImage，内存按解码后计。 */
let cachedFrames: Map<string, HTMLImageElement> | null = null

function frameImage(
  frames: ReadonlyMap<string, HTMLImageElement>,
  frameId: string,
): HTMLImageElement | null {
  return frames.get(frameId) ?? null
}

export default function ControlledPetSprite({
  state,
  action = null,
  dimmed = false,
  onClick,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
}: PetSpriteProps) {
  const [motionQuery] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)'))
  const [reducedMotion, setReducedMotion] = useState(() => motionQuery.matches)
  const [documentHidden, setDocumentHidden] = useState(() => document.hidden)
  const [nativeVisible, setNativeVisible] = useState(true)
  const [ready, setReady] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadTick, setLoadTick] = useState(0)
  const [diagnosticEnabled] = useState(resolveDiagnosticEnabled)

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const diagnosticRootRef = useRef<HTMLSpanElement>(null)
  const diagnosticFrameRef = useRef<HTMLSpanElement>(null)
  const diagnosticMetaRef = useRef<HTMLSpanElement>(null)
  const diagnosticAckRef = useRef<HTMLSpanElement>(null)
  const diagnosticRef = useRef<DiagnosticState>({
    frameId: '',
    layerCount: 0,
    seq: 0,
    roundtripMs: null,
    result: 'idle',
    drawAt: 0,
    sentAt: 0,
    ackAt: 0,
  })
  const generationRef = useRef<string>(createGenerationId())
  const seqRef = useRef(0)
  const inFlightRef = useRef(false)
  const pendingLayersRef = useRef<HitMaskSnapshotInput['layers'] | null>(null)
  const rejectedReasonsRef = useRef(new Set<string>())
  const sendSnapshotRef = useRef<(layers: HitMaskSnapshotInput['layers']) => void>(() => undefined)
  const displayedRef = useRef<DisplayedFrame | null>(null)
  const breathStartRef = useRef<number | null>(null)
  const stateStartRef = useRef(0)
  const hiddenRef = useRef(false)

  const hidden = documentHidden || !nativeVisible
  const staticMode = reducedMotion || hidden
  hiddenRef.current = hidden

  const bumpGeneration = useCallback(() => {
    generationRef.current = createGenerationId()
    seqRef.current = 0
    pendingLayersRef.current = null
    rejectedReasonsRef.current.clear()
  }, [])

  /** 只在诊断模式更新 overlay 与 data-a3-*；生产路径不做额外 DOM 读写 */
  const updateDiagnostic = useCallback(() => {
    if (!diagnosticEnabled) return
    const data = diagnosticRef.current
    const generationTail = generationRef.current.slice(-8)
    const button = buttonRef.current
    if (button !== null) {
      button.dataset.a3Frame = data.frameId
      button.dataset.a3Seq = String(data.seq)
      button.dataset.a3Layers = String(data.layerCount)
      button.dataset.a3RoundtripMs = data.roundtripMs === null ? '' : data.roundtripMs.toFixed(2)
      button.dataset.a3Result = data.result
      button.dataset.a3Generation = generationTail
      button.dataset.a3DrawAt = data.drawAt.toFixed(1)
      button.dataset.a3SentAt = data.sentAt.toFixed(1)
      button.dataset.a3AckAt = data.ackAt.toFixed(1)
    }
    if (diagnosticFrameRef.current !== null) {
      diagnosticFrameRef.current.textContent = `frame ${data.frameId || '—'} · seq ${data.seq} · layers ${data.layerCount}`
    }
    if (diagnosticMetaRef.current !== null) {
      const roundtrip = data.roundtripMs === null ? '—' : `${data.roundtripMs.toFixed(2)}ms`
      diagnosticMetaRef.current.textContent = `ack ${roundtrip} · ${data.result}`
    }
    if (diagnosticAckRef.current !== null) {
      diagnosticAckRef.current.textContent = `gen ${generationTail} · draw ${data.drawAt.toFixed(0)}ms · sent ${data.sentAt.toFixed(0)}ms`
    }
  }, [diagnosticEnabled])

  // 减少动态/页面可见性
  useEffect(() => {
    const onMotionChange = (): void => setReducedMotion(motionQuery.matches)
    const onVisibilityChange = (): void => setDocumentHidden(document.hidden)
    motionQuery.addEventListener('change', onMotionChange)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      motionQuery.removeEventListener('change', onMotionChange)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [motionQuery])

  // Electron 原生窗口 show/hide 作为 Page Visibility 的补充事实源
  useEffect(() => {
    const pet = window.pet
    if (!pet) return
    let cancelled = false
    let receivedVisibility = false
    const unsubscribe = pet.onEvent((event) => {
      if (event.type === 'hit-mask-retry') {
        resetFrameImageCache()
        cachedFrames = null
        bumpGeneration()
        setLoadTick((value) => value + 1)
        return
      }
      if (event.type !== 'window-visibility') return
      receivedVisibility = true
      setNativeVisible(event.visible)
    })
    void pet
      .bootstrap()
      .then((bootstrap) => {
        if (!cancelled && !receivedVisibility) setNativeVisible(bootstrap.windowVisible)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [bumpGeneration])

  // 加载 44 帧 PNG；失败时回退纯 CSS 占位并停止发送快照
  useEffect(() => {
    let cancelled = false
    setReady(false)
    setLoadFailed(false)
    loadFrameImages()
      .then((frames) => {
        if (cancelled) return
        cachedFrames = frames
        setReady(true)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        console.warn('[hit-mask] 受控帧加载失败:', error)
        cachedFrames = null
        setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [loadTick])

  // DPR / 布局变化：更新 Canvas 物理尺寸并换 generation（旧快照不可复用）
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const sync = (): void => {
      const dpr = window.devicePixelRatio || 1
      const pixels = Math.round(PET_BOX_SIZE * dpr)
      if (canvas.width === pixels && canvas.height === pixels) return
      canvas.width = pixels
      canvas.height = pixels
      bumpGeneration()
    }
    sync()
    window.addEventListener('resize', sync)
    const observer = new ResizeObserver(sync)
    observer.observe(canvas)
    return () => {
      window.removeEventListener('resize', sync)
      observer.disconnect()
    }
  }, [bumpGeneration])

  // 快照发送：最多 1 个在途；新帧覆盖待发的最新帧
  sendSnapshotRef.current = (layers) => {
    const pet = window.pet
    if (!pet || typeof pet.sendHitMaskSnapshot !== 'function') {
      if (diagnosticEnabled && diagnosticRef.current.result !== 'no-preload') {
        diagnosticRef.current.result = 'no-preload'
        updateDiagnostic()
      }
      return
    }
    if (hiddenRef.current) return
    if (inFlightRef.current) {
      pendingLayersRef.current = layers
      return
    }
    const generation = generationRef.current
    const seq = seqRef.current + 1
    seqRef.current = seq
    inFlightRef.current = true
    const sentAt = performance.now()
    if (diagnosticEnabled) {
      const data = diagnosticRef.current
      data.seq = seq
      data.sentAt = sentAt
      data.ackAt = 0
      data.roundtripMs = null
      data.result = 'pending'
      updateDiagnostic()
    }
    void pet
      .sendHitMaskSnapshot({ generation, seq, layers })
      .then((result) => {
        if (diagnosticEnabled) {
          const data = diagnosticRef.current
          data.ackAt = performance.now()
          data.roundtripMs = data.ackAt - sentAt
          data.result = result.accepted ? 'ok' : `rejected:${result.reason ?? 'unknown'}`
          updateDiagnostic()
        }
        if (result.accepted) return
        if (result.reason !== null && !rejectedReasonsRef.current.has(result.reason)) {
          rejectedReasonsRef.current.add(result.reason)
          console.warn('[hit-mask] 快照被 main 拒绝:', result.reason)
        }
        if (result.reason === 'stale-generation' || result.reason === 'stale-seq') {
          bumpGeneration()
        }
      })
      .catch((error: unknown) => {
        if (diagnosticEnabled) {
          const data = diagnosticRef.current
          data.ackAt = performance.now()
          data.roundtripMs = data.ackAt - sentAt
          data.result = 'error'
          updateDiagnostic()
        }
        console.warn('[hit-mask] 快照发送失败:', error)
      })
      .finally(() => {
        inFlightRef.current = false
        const pending = pendingLayersRef.current
        pendingLayersRef.current = null
        if (pending !== null && generationRef.current === generation) {
          sendSnapshotRef.current(pending)
        }
      })
  }

  /**
   * 绘制循环：静态模式只画首帧（无动效）；正常模式按 manifest 时长推进帧，
   * 切换 source 时保留上一帧做双层淡入淡出（复用 actions.spriteFadeMs 口径）。
   */
  useEffect(() => {
    if (!ready || loadFailed) return
    const canvas = canvasRef.current
    const frames = cachedFrames
    if (canvas === null || frames === null) return
    const context = canvas.getContext('2d')
    if (context === null) return
    const animationName = action ?? state
    const animation = hitMaskAnimationByName.get(animationName)
    if (animation === undefined) {
      console.warn('[hit-mask] manifest 缺少动画:', animationName)
      setLoadFailed(true)
      return
    }
    const loop = animation.kind === 'base'
    const start = performance.now()
    const previousDisplay = displayedRef.current
    const fadeMs =
      staticMode || previousDisplay === null
        ? 0
        : spriteFadeMs(previousDisplay.action, action, previousDisplay.state, state, staticMode)
    const previousFrameId = fadeMs > 0 ? (previousDisplay?.frameId ?? null) : null
    const transitionStart = start
    stateStartRef.current = start
    if (breathStartRef.current === null) breathStartRef.current = start

    const draw = (now: number): void => {
      const elapsed = staticMode ? 0 : Math.max(0, now - start)
      const frameIndex = staticMode ? 0 : frameIndexAt(elapsed, animation.delays, loop)
      const currentId = animation.frameIds[frameIndex]
      if (currentId === undefined) return
      const currentFrame = hitMaskFrameById.get(currentId)
      if (currentFrame === undefined) return
      const currentImage = frameImage(frames, currentId)
      if (currentImage === null) return

      const stateElapsed = staticMode ? 0 : Math.max(0, now - stateStartRef.current)
      const breathElapsed = staticMode ? 0 : Math.max(0, now - (breathStartRef.current ?? start))
      const baseMatrix = displayMatrix(
        currentFrame.width,
        currentFrame.height,
        state,
        stateElapsed,
        breathElapsed,
        staticMode,
      )
      const mix =
        previousFrameId === null || staticMode
          ? 1
          : Math.min(1, Math.max(0, (now - transitionStart) / fadeMs))
      const layerSpecs = transitionLayers(previousFrameId, currentId, mix)

      const dpr = canvas.width / PET_BOX_SIZE
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.clearRect(0, 0, canvas.width, canvas.height)
      context.imageSmoothingEnabled = true
      context.imageSmoothingQuality = 'high'

      const renderedLayers: HitMaskSnapshotInput['layers'] = []
      for (const spec of layerSpecs) {
        const frame = hitMaskFrameById.get(spec.frameId)
        const image = frameImage(frames, spec.frameId)
        if (frame === undefined || image === null) continue
        const layerMatrix =
          spec.frameId === currentId
            ? baseMatrix
            : displayMatrix(
                frame.width,
                frame.height,
                state,
                stateElapsed,
                breathElapsed,
                staticMode,
              )
        context.setTransform(
          layerMatrix[0] * dpr,
          layerMatrix[1] * dpr,
          layerMatrix[2] * dpr,
          layerMatrix[3] * dpr,
          layerMatrix[4] * dpr,
          layerMatrix[5] * dpr,
        )
        context.globalAlpha = spec.opacity
        context.drawImage(image, 0, 0)
        renderedLayers.push({
          frameId: spec.frameId,
          matrix: layerMatrix,
          opacity: spec.opacity,
        })
      }
      context.globalAlpha = 1
      context.setTransform(1, 0, 0, 1, 0, 0)
      displayedRef.current = {
        animationName,
        frameId: currentId,
        frameIndex,
        action,
        state,
      }
      if (!hiddenRef.current) {
        const rect = canvas.getBoundingClientRect()
        sendSnapshotRef.current(
          snapshotLayers(
            renderedLayers.map((layer) => ({
              frameId: layer.frameId,
              matrix: contentMatrix(layer.matrix, rect.left, rect.top),
              opacity: layer.opacity,
            })),
          ),
        )
      }
      if (diagnosticEnabled) {
        const data = diagnosticRef.current
        data.frameId = currentId
        data.layerCount = renderedLayers.length
        data.drawAt = now
        updateDiagnostic()
      }
    }

    if (staticMode) {
      draw(performance.now())
      return
    }
    let raf = 0
    const step = (now: number): void => {
      draw(now)
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => {
      cancelAnimationFrame(raf)
    }
  }, [ready, loadFailed, staticMode, hidden, state, action, diagnosticEnabled, updateDiagnostic])

  const className = [
    'pet-sprite',
    'controlled-pet',
    diagnosticEnabled ? 'controlled-pet--diagnostic' : '',
    `pet-sprite--${state}`,
    dimmed ? 'pet-sprite--dimmed' : '',
  ]
    .filter((part) => part.length > 0)
    .join(' ')

  return (
    <button
      ref={buttonRef}
      type="button"
      className={className}
      data-action={action ?? ''}
      data-static={staticMode}
      data-hit-mask-ready={ready && !loadFailed}
      data-frames={hitMaskManifest.frames.length}
      data-a3-diagnostic={diagnosticEnabled ? 'true' : undefined}
      onClick={onClick}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      aria-label="摸摸鲸鱼娘"
    >
      <span className="pet-sprite__body" data-animation-paused="true" aria-hidden="true">
        {!ready || loadFailed ? (
          <span className="pet-sprite__fallback" aria-hidden="true" />
        ) : (
          <span className="pet-sprite__visual controlled-pet__visual">
            <canvas
              ref={canvasRef}
              className="controlled-pet__canvas"
              width={PET_BOX_SIZE}
              height={PET_BOX_SIZE}
              aria-hidden="true"
            />
          </span>
        )}
      </span>
      {diagnosticEnabled ? (
        <span ref={diagnosticRootRef} className="controlled-pet__diagnostic" aria-hidden="true">
          <span ref={diagnosticFrameRef} />
          <span ref={diagnosticMetaRef} />
          <span ref={diagnosticAckRef} />
        </span>
      ) : null}
    </button>
  )
}
