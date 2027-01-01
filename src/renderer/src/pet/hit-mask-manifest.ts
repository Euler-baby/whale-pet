/**
 * A3 掩码 manifest 读取与帧资源映射（0.4.3；隔离实现，暂不接入 App）
 *
 * - manifest 由 scripts/build-hit-masks.cjs 生成（raw 8-bit alpha），这里只读取元数据；
 * - renderer 显示帧来自同源 PNG（动作原始 PNG + assets/hit-masks/base-frames 的 WebP 解码中间帧），
 *   与 alpha 产物逐帧一致，不在运行期解码 WebP、不读 alpha 文件；
 * - alpha 由 main 依 manifest 读取；renderer 快照只发 frameId/矩阵/opacity。
 */
import manifestJson from '../../../../assets/hit-masks/manifest.json'

export interface HitMaskFrameManifest {
  id: string
  action: string
  index: number
  width: number
  height: number
  /** 相对 assets/hit-masks 的 alpha 文件路径（raw u8 行主序） */
  alpha: string
  alphaBytes: number
  alphaSha256: string
}

export interface HitMaskAnimationManifest {
  name: string
  kind: 'action' | 'base'
  frameIds: string[]
  delays: number[]
}

export interface HitMaskManifest {
  schemaVersion: number
  generator: string
  sourceHash: string
  frames: HitMaskFrameManifest[]
  animations: HitMaskAnimationManifest[]
}

export const hitMaskManifest = manifestJson as unknown as HitMaskManifest

export const hitMaskFrameById: ReadonlyMap<string, HitMaskFrameManifest> = new Map(
  hitMaskManifest.frames.map((frame) => [frame.id, frame]),
)

export const hitMaskAnimationByName: ReadonlyMap<string, HitMaskAnimationManifest> = new Map(
  hitMaskManifest.animations.map((animation) => [animation.name, animation]),
)

const actionFrameModules = import.meta.glob(
  '../../../../assets/sprites/whale-girl-actions-v1/frames/*/*.png',
  { eager: true, query: '?url', import: 'default' },
) as unknown as Record<string, string>

const baseFrameModules = import.meta.glob('../../../../assets/hit-masks/base-frames/*.png', {
  eager: true,
  query: '?url',
  import: 'default',
}) as unknown as Record<string, string>

/** frameId（如 pat:0 / idle:2）→ Vite URL */
export const hitMaskFrameUrls: ReadonlyMap<string, string> = (() => {
  const urls = new Map<string, string>()
  for (const [key, url] of Object.entries(actionFrameModules)) {
    const match = /\/frames\/([^/]+)\/(\d+)\.png$/.exec(key)
    if (match) urls.set(`${match[1]}:${match[2]}`, url)
  }
  for (const [key, url] of Object.entries(baseFrameModules)) {
    const match = /\/base-frames\/([^/]+)-(\d+)\.png$/.exec(key)
    if (match) urls.set(`${match[1]}:${match[2]}`, url)
  }
  return urls
})()

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error(`无法加载受控帧图片：${url}`))
    image.src = url
  })
}

let frameImagesPromise: Promise<Map<string, HTMLImageElement>> | null = null

/** 重试/资源更新时清空缓存；下一次加载重新构建 */
export function resetFrameImageCache(): void {
  frameImagesPromise = null
}

/**
 * 一次性加载 44 帧显示图片并缓存（不逐帧 fetch、不解码 WebP）。
 * 任一帧缺失会整体失败，由调用方回退到纯 CSS 占位并停止发送快照。
 */
export function loadFrameImages(): Promise<Map<string, HTMLImageElement>> {
  frameImagesPromise ??= (async () => {
    const missing = hitMaskManifest.frames
      .map((frame) => frame.id)
      .filter((frameId) => !hitMaskFrameUrls.has(frameId))
    if (missing.length > 0) {
      throw new Error(`受控帧资源缺少 ${missing.length} 帧：${missing.slice(0, 3).join(', ')}`)
    }
    const entries = await Promise.all(
      [...hitMaskFrameUrls.entries()].map(async ([frameId, url]) => {
        const image = await loadImage(url)
        return [frameId, image] as const
      }),
    )
    return new Map(entries)
  })()
  frameImagesPromise.catch(() => {
    frameImagesPromise = null
  })
  return frameImagesPromise
}
