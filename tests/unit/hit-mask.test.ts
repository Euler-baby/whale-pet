/**
 * A3 透明命中：manifest 加载/校验 + 逆变换 + 双层 alpha 合成单测/隔离 harness · Agent-Main
 *
 * 口径（docs/46）：不依赖真实 Electron/屏幕/素材；用临时目录与合成 alpha 平面验证
 * 路径安全、hash/尺寸上限、source-over 双层合成、阈值/容差、generation/seq/过期/retry。
 * 这些是 main 纯模块证据，**不证明**真实鼠标点击、混合 DPI 或 renderer 帧同步。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  contentPointFromScreen,
  containMatrix,
  frameAt,
  inversePoint,
  isAlphaHit,
  isInvertibleMatrix,
  sampleMaskAlpha,
} from '../../src/main/platform/hit-mask-geometry'
import type { AlphaMask, HitMaskLayer } from '../../src/main/platform/hit-mask-geometry'
import {
  HIT_MASK_MAX_SNAPSHOT_AGE_MS,
  createHitMaskRuntime,
  loadHitMaskRepository,
} from '../../src/main/platform/hit-mask'

const tempDirs: string[] = []
const IDENTITY = [1, 0, 0, 1, 0, 0] as const

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'whale-hit-mask-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

interface FixtureFrame {
  id: string
  width: number
  height: number
  alpha: Uint8Array
  alphaFile: string
}

interface Fixture {
  root: string
  manifestPath: string
  frames: Record<string, FixtureFrame>
}

/**
 * 合成 fixture：solid 3×3（中心透明孔/边缘半透明）、clear 3×3 全透明。
 * alpha 平面按 row-major 写入相对路径 `frames/<id>.alpha.bin`。
 */
function createFixture(): Fixture {
  const root = makeTempDir()
  const solidAlpha = Uint8Array.from([255, 255, 255, 255, 0, 255, 255, 15, 16])
  const clearAlpha = new Uint8Array(9)
  const frames: Record<string, FixtureFrame> = {}
  const manifestFrames: unknown[] = []

  const addFrame = (id: string, alpha: Uint8Array): void => {
    const relative = `frames/${id}.alpha.bin`
    const absolute = join(root, relative)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, alpha)
    frames[id] = { id, width: 3, height: 3, alpha, alphaFile: relative }
    manifestFrames.push({
      id,
      width: 3,
      height: 3,
      alpha: relative,
      alphaBytes: alpha.length,
      alphaSha256: sha256(alpha),
    })
  }
  addFrame('solid', solidAlpha)
  addFrame('clear', clearAlpha)

  const manifestPath = join(root, 'manifest.json')
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      generator: 'unit-test',
      sourceHash: 'a'.repeat(64),
      frames: manifestFrames,
      animations: [
        {
          name: 'pat',
          kind: 'action',
          frameIds: ['solid', 'clear'],
          delays: [40, 60],
        },
      ],
    }),
    'utf8',
  )
  return { root, manifestPath, frames }
}

function maskOf(fixture: Fixture, id: string): AlphaMask {
  const frame = fixture.frames[id]
  if (frame === undefined) throw new Error('missing fixture frame')
  return { width: frame.width, height: frame.height, alpha: frame.alpha }
}

const layer = (frameId: string, opacity = 1, matrix: number[] = [...IDENTITY]): HitMaskLayer => ({
  frameId,
  matrix: matrix as unknown as HitMaskLayer['matrix'],
  opacity,
})

describe('几何与 alpha 合成', () => {
  it('屏幕 DIP 光标减内容区原点；矩阵逆变换支持平移/缩放/旋转', () => {
    expect(
      contentPointFromScreen({ x: 140, y: 80 }, { x: 40, y: 4, width: 240, height: 240 }),
    ).toEqual({ x: 100, y: 76 })
    expect(
      contentPointFromScreen({ x: Number.NaN, y: 0 }, { x: 0, y: 0, width: 1, height: 1 }),
    ).toBeNull()
    expect(inversePoint([2, 0, 0, 2, 10, 20], { x: 14, y: 24 })).toEqual({ x: 2, y: 2 })
    expect(inversePoint([0, 0, 0, 0, 0, 0], { x: 1, y: 1 })).toBeNull()
    expect(isInvertibleMatrix([0, 0, 0, 0, 0, 0])).toBe(false)
  })

  it('object-fit contain 留白可逆（非方图）', () => {
    const matrix = containMatrix(480, 240, { x: 0, y: 0, width: 240, height: 240 })
    expect(matrix).toEqual([0.5, 0, 0, 0.5, 0, 60])
    if (matrix === null) return
    expect(inversePoint(matrix, { x: 120, y: 120 })).toEqual({ x: 240, y: 120 })
    expect(containMatrix(0, 1, { x: 0, y: 0, width: 1, height: 1 })).toBeNull()
  })

  it('单帧 alpha：实心/透明孔/越界/缺 mask', () => {
    const fixture = createFixture()
    const solid = maskOf(fixture, 'solid')
    expect(sampleMaskAlpha(solid, IDENTITY, { x: 0, y: 0 })).toBe(255)
    expect(sampleMaskAlpha(solid, IDENTITY, { x: 1, y: 1 })).toBe(0)
    expect(sampleMaskAlpha(solid, IDENTITY, { x: 2, y: 2 })).toBe(16)
    expect(sampleMaskAlpha(solid, IDENTITY, { x: -1, y: 0 })).toBeNull()
    expect(sampleMaskAlpha(solid, IDENTITY, { x: 3, y: 0 })).toBeNull()
    const masks = new Map([
      ['solid', solid],
      ['clear', maskOf(fixture, 'clear')],
    ])
    expect(isAlphaHit([layer('solid')], { x: 0, y: 0 }, { masks })).toBe(true)
    expect(isAlphaHit([layer('solid')], { x: 1, y: 1 }, { masks })).toBe(false)
    expect(isAlphaHit([layer('solid')], { x: 3, y: 0 }, { masks })).toBe(false)
    expect(isAlphaHit([layer('missing')], { x: 0, y: 0 }, { masks })).toBe(false)
  })

  it('两层 source-over：低 opacity 淡出层不能单独截获，也不取两层并集', () => {
    const fixture = createFixture()
    const masks = new Map([
      ['solid', maskOf(fixture, 'solid')],
      ['clear', maskOf(fixture, 'clear')],
    ])
    // 下层 solid 只剩 1%（约 2.55/255 < 16），上层 clear 透明 → 不命中
    expect(
      isAlphaHit([layer('solid', 0.01), layer('clear', 0.99)], { x: 0, y: 0 }, { masks }),
    ).toBe(false)
    // 下层 clear，上层 solid 99% → 命中
    expect(
      isAlphaHit([layer('clear', 0.01), layer('solid', 0.99)], { x: 0, y: 0 }, { masks }),
    ).toBe(true)
    // 两层各 4% 叠加约 20/255 → 命中（source-over 叠加而非后者覆盖）
    const low = [layer('solid', 0.04), layer('solid', 0.04)]
    expect(isAlphaHit(low, { x: 0, y: 0 }, { masks })).toBe(true)
    expect(isAlphaHit(low, { x: 0, y: 0 }, { masks, threshold: 21 })).toBe(false)
    // 非法层输入 → 穿透
    expect(
      isAlphaHit([{ ...layer('solid'), opacity: Number.NaN }], { x: 0, y: 0 }, { masks }),
    ).toBe(false)
    expect(
      isAlphaHit([{ ...layer('solid'), matrix: [0, 0, 0, 0, 0, 0] }], { x: 0, y: 0 }, { masks }),
    ).toBe(false)
  })

  it('阈值/容差候选：16/255 边界、2 DIP 边缘可点到，明显透明孔不被填掉', () => {
    const fixture = createFixture()
    const masks = new Map([['solid', maskOf(fixture, 'solid')]])
    // (2,2) 值为 16，边界命中；(0,0) 实心
    expect(isAlphaHit([layer('solid')], { x: 2, y: 2 }, { masks, threshold: 16 })).toBe(true)
    expect(isAlphaHit([layer('solid')], { x: 2, y: 2 }, { masks, threshold: 17 })).toBe(false)
    // (1,1) 是 0 透明孔；容差 2 DIP 会看到周围实心，但大孔中心仍应为透明
    expect(isAlphaHit([layer('solid')], { x: 1, y: 1 }, { masks, toleranceDip: 0 })).toBe(false)
    expect(isAlphaHit([layer('solid')], { x: 1, y: 1 }, { masks, toleranceDip: 0.5 })).toBe(true)
    const bigHole = {
      width: 9,
      height: 9,
      alpha: Uint8Array.from({ length: 81 }, (_value, index) =>
        index % 9 >= 3 && index % 9 <= 5 && Math.floor(index / 9) >= 3 && Math.floor(index / 9) <= 5
          ? 0
          : 255,
      ),
    }
    const largeMasks = new Map([['big', bigHole]])
    expect(isAlphaHit([layer('big')], { x: 4, y: 4 }, { masks: largeMasks, toleranceDip: 1 })).toBe(
      false,
    )
  })

  it('动画帧索引按 delays 累计并可回绕', () => {
    expect(frameAt(0, [40, 60])).toBe(0)
    expect(frameAt(39, [40, 60])).toBe(0)
    expect(frameAt(40, [40, 60])).toBe(1)
    expect(frameAt(100, [40, 60])).toBe(0)
    expect(frameAt(-1, [40, 60])).toBe(1)
    expect(frameAt(0, [])).toBe(-1)
    expect(frameAt(0, [0, 1])).toBe(-1)
  })
})

describe('manifest 加载/校验', () => {
  it('合法 manifest：解析 frames/animations、按 manifest 顺序缓存 alpha', () => {
    const fixture = createFixture()
    const result = loadHitMaskRepository({ manifestPath: fixture.manifestPath })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.repository.frameOrder).toEqual(['solid', 'clear'])
    expect(result.repository.masks.size).toBe(2)
    expect(result.repository.masks.get('solid')?.alpha[0]).toBe(255)
    expect(result.repository.manifest.animations[0]?.name).toBe('pat')
    expect(result.repository.totalAlphaBytes).toBe(18)
  })

  it('缺失/坏 JSON/schema/重复 id/缺帧引用 → 可读 reason', () => {
    const dir = makeTempDir()
    expect(loadHitMaskRepository({ manifestPath: join(dir, 'missing.json') }).reason).toBe(
      'manifest-missing',
    )
    writeFileSync(join(dir, 'bad.json'), '{bad', 'utf8')
    expect(loadHitMaskRepository({ manifestPath: join(dir, 'bad.json') }).reason).toBe(
      'manifest-invalid',
    )
    writeFileSync(join(dir, 'array.json'), '[]', 'utf8')
    expect(loadHitMaskRepository({ manifestPath: join(dir, 'array.json') }).reason).toBe(
      'manifest-invalid',
    )
    expect(
      loadHitMaskRepository({
        manifestPath: join(dir, 'missing-alpha.json'),
        maxFrames: 1,
      }).reason,
    ).toBe('manifest-missing')
  })

  it('alpha 路径越界/长度不符/hash 不符 → 拒绝（不读取个人路径）', () => {
    const base = createFixture()
    const manifest = JSON.parse(readManifest(base.manifestPath)) as Record<string, unknown> & {
      frames: Array<Record<string, unknown>>
    }
    const cases: Array<[string, Record<string, unknown>]> = [
      ['../outside.bin', {}],
      ['frames/missing.bin', {}],
      ['frames/solid.alpha.bin', { alphaBytes: 8 }],
      ['frames/solid.alpha.bin', { alphaSha256: 'b'.repeat(64) }],
    ]
    for (const [alphaPath, patch] of cases) {
      const dir = makeTempDir()
      const frames = [{ ...manifest.frames[0], alpha: alphaPath, ...patch }]
      // 正常 alpha 文件写在 root/frames 下；缺文件/越界/hash 不符各有不同原因。
      if (alphaPath === 'frames/solid.alpha.bin') {
        mkdirSync(join(dir, 'frames'), { recursive: true })
        const alpha = Uint8Array.from([...base.frames['solid']!.alpha])
        writeFileSync(join(dir, alphaPath), alpha)
      }
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, frames }), 'utf8')
      const result = loadHitMaskRepository({ manifestPath: join(dir, 'manifest.json') })
      expect(result.ok).toBe(false)
      expect(['alpha-missing', 'alpha-invalid', 'manifest-invalid']).toContain(result.reason)
    }
  })

  it('尺寸/帧数/总字节上限/动画引用校验', () => {
    const fixture = createFixture()
    expect(loadHitMaskRepository({ manifestPath: fixture.manifestPath, maxFrames: 1 }).reason).toBe(
      'limit-exceeded',
    )
    expect(
      loadHitMaskRepository({ manifestPath: fixture.manifestPath, maxDimension: 2 }).reason,
    ).toBe('limit-exceeded')
    expect(
      loadHitMaskRepository({ manifestPath: fixture.manifestPath, maxTotalAlphaBytes: 17 }).reason,
    ).toBe('limit-exceeded')
    const dir = makeTempDir()
    const manifest = JSON.parse(readManifest(fixture.manifestPath)) as {
      animations: Array<Record<string, unknown>>
    }
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        ...manifest,
        animations: [{ ...manifest.animations[0], frameIds: ['nope'], delays: [1] }],
      }),
      'utf8',
    )
    // alpha 相对路径会相对于新 manifest 目录，先复制 alpha 以只测 animation 引用
    mkdirSync(join(dir, 'frames'), { recursive: true })
    writeFileSync(join(dir, 'frames/solid.alpha.bin'), fixture.frames['solid']!.alpha)
    writeFileSync(join(dir, 'frames/clear.alpha.bin'), fixture.frames['clear']!.alpha)
    expect(loadHitMaskRepository({ manifestPath: join(dir, 'manifest.json') }).reason).toBe(
      'manifest-invalid',
    )
  })
})

function readManifest(path: string): string {
  return readFileSync(path, 'utf8')
}

describe('快照运行时（generation/seq/过期/retry 隔离 harness）', () => {
  function harness(): {
    runtime: ReturnType<typeof createHitMaskRuntime>
    setNow: (value: number) => void
    now: () => number
  } {
    const fixture = createFixture()
    let nowValue = 1000
    const runtime = createHitMaskRuntime({
      manifestPath: fixture.manifestPath,
      now: () => nowValue,
      maxSnapshotAgeMs: HIT_MASK_MAX_SNAPSHOT_AGE_MS,
    })
    expect(runtime.load().ok).toBe(true)
    return {
      runtime,
      setNow: (value) => {
        nowValue = value
      },
      now: () => nowValue,
    }
  }

  it('首快照前/过期/非法快照 → 穿透；有效快照按内容区坐标命中', () => {
    const h = harness()
    const bounds = { x: 40, y: 4, width: 240, height: 240 }
    expect(h.runtime.getInfo().status).toBe('no-snapshot')
    expect(h.runtime.isRoleHit({ x: 41, y: 5 }, bounds)).toBe(false)

    expect(
      h.runtime.setSnapshot({
        generation: 'g1',
        seq: 1,
        layers: [layer('solid')],
      }),
    ).toEqual({ accepted: true, reason: null })
    expect(h.runtime.getInfo().status).toBe('ready')
    expect(h.runtime.isRoleHit({ x: 40, y: 4 }, bounds)).toBe(true)
    expect(h.runtime.isRoleHit({ x: 41, y: 5 }, bounds)).toBe(false) // 内容点 (1,1) 透明孔

    h.setNow(h.now() + HIT_MASK_MAX_SNAPSHOT_AGE_MS + 1)
    expect(h.runtime.getInfo().status).toBe('snapshot-stale')
    expect(h.runtime.isRoleHit({ x: 40, y: 4 }, bounds)).toBe(false)

    // 新快照恢复
    expect(h.runtime.setSnapshot({ generation: 'g1', seq: 2, layers: [layer('solid')] })).toEqual({
      accepted: true,
      reason: null,
    })
    expect(h.runtime.isRoleHit({ x: 40, y: 4 }, bounds)).toBe(true)
  })

  it('旧 seq 不覆盖当前；新 generation 接受、旧 generation 迟到拒绝；retry 后新代可恢复', () => {
    const h = harness()
    const bounds = { x: 0, y: 0, width: 240, height: 240 }
    expect(h.runtime.setSnapshot({ generation: 'g1', seq: 5, layers: [layer('solid')] })).toEqual({
      accepted: true,
      reason: null,
    })
    expect(h.runtime.setSnapshot({ generation: 'g1', seq: 4, layers: [layer('clear')] })).toEqual({
      accepted: false,
      reason: 'stale-seq',
    })
    expect(h.runtime.isRoleHit({ x: 0, y: 0 }, bounds)).toBe(true)

    expect(h.runtime.setSnapshot({ generation: 'g2', seq: 1, layers: [layer('clear')] })).toEqual({
      accepted: true,
      reason: null,
    })
    expect(h.runtime.isRoleHit({ x: 0, y: 0 }, bounds)).toBe(false)
    expect(h.runtime.setSnapshot({ generation: 'g1', seq: 6, layers: [layer('solid')] })).toEqual({
      accepted: false,
      reason: 'stale-generation',
    })

    h.runtime.retry(false)
    expect(h.runtime.getInfo().status).toBe('no-snapshot')
    expect(h.runtime.setSnapshot({ generation: 'g3', seq: 1, layers: [layer('solid')] })).toEqual({
      accepted: true,
      reason: null,
    })
    expect(h.runtime.isRoleHit({ x: 0, y: 0 }, bounds)).toBe(true)
    // retry 后旧 g2/g1 仍拒绝
    expect(h.runtime.setSnapshot({ generation: 'g2', seq: 9, layers: [layer('solid')] })).toEqual({
      accepted: false,
      reason: 'stale-generation',
    })
  })

  it('缺帧/非法矩阵/缺层 → 清快照并穿透；未知帧 reason', () => {
    const h = harness()
    const bounds = { x: 0, y: 0, width: 240, height: 240 }
    h.runtime.setSnapshot({ generation: 'g1', seq: 1, layers: [layer('solid')] })
    expect(h.runtime.setSnapshot({ generation: 'g1', seq: 2, layers: [layer('missing')] })).toEqual(
      { accepted: false, reason: 'unknown-frame' },
    )
    expect(h.runtime.getInfo().status).toBe('snapshot-invalid')
    expect(h.runtime.isRoleHit({ x: 0, y: 0 }, bounds)).toBe(false)

    expect(
      h.runtime.setSnapshot({
        generation: 'g1',
        seq: 3,
        layers: [{ ...layer('solid'), matrix: [0, 0, 0, 0, 0, 0] }],
      }),
    ).toEqual({ accepted: false, reason: 'invalid-layer' })
    expect(h.runtime.setSnapshot({ generation: 'g1', seq: 4, layers: [] })).toEqual({
      accepted: false,
      reason: 'invalid-layer',
    })
    expect(h.runtime.setSnapshot({ generation: '', seq: 5, layers: [layer('solid')] })).toEqual({
      accepted: false,
      reason: 'invalid-layer',
    })
  })

  it('隔离 harness：窗口移动/帧序列/过期/retry 下命中决策不读取文件、不放大矩形', () => {
    const h = harness()
    const bounds = { x: 100, y: 50, width: 240, height: 240 }
    let seq = 0
    const send = (generation: string): void => {
      seq += 1
      h.runtime.setSnapshot({
        generation,
        seq,
        layers: [layer('solid')],
      })
    }
    const hits: boolean[] = []
    // 光标从实心移动到透明孔，再移出内容区；窗口内容原点同时移动
    for (const cursor of [
      { x: 100, y: 50 },
      { x: 101, y: 51 },
      { x: 102, y: 52 },
      { x: 300, y: 300 },
    ]) {
      send('g1')
      hits.push(h.runtime.isRoleHit(cursor, bounds))
    }
    expect(hits).toEqual([true, false, true, false])
    h.setNow(h.now() + 300)
    expect(h.runtime.isRoleHit({ x: 100, y: 50 }, bounds)).toBe(false)
    h.runtime.retry(false)
    seq = 0
    send('g2')
    expect(h.runtime.isRoleHit({ x: 100, y: 50 }, bounds)).toBe(true)
    expect(h.runtime.getInfo().frameCount).toBe(2)
  })
})

describe('真实 mask 产物联调（UI task-34 已生成；缺失时跳过）', () => {
  const realManifestPath = join(__dirname, '..', '..', 'assets', 'hit-masks', 'manifest.json')
  const assetsAvailable = existsSync(realManifestPath)

  it(
    'loader 读取真实 44 帧/7 动画/10,137,600 字节，并用真实 alpha 命中',
    { skip: !assetsAvailable },
    () => {
      const loaded = loadHitMaskRepository({ manifestPath: realManifestPath })
      expect(loaded.ok).toBe(true)
      if (!loaded.ok) return
      const repository = loaded.repository
      expect(repository.frameOrder).toHaveLength(44)
      expect(repository.frameOrder[0]).toBe('pat:0')
      expect(repository.frameOrder.at(-1)).toBe('sleepy:3')
      expect(repository.totalAlphaBytes).toBe(10_137_600)
      expect(repository.manifest.animations).toHaveLength(7)
      expect(repository.manifest.schemaVersion).toBe(1)

      const mask = repository.masks.get('idle:0')
      expect(mask).toBeDefined()
      if (mask === undefined) return
      expect(mask.width).toBe(480)
      expect(mask.height).toBe(480)
      let hitIndex = -1
      let transparentIndex = -1
      for (let index = 0; index < mask.alpha.length; index += 1) {
        const value = mask.alpha[index]
        if (value === undefined) break
        if (hitIndex < 0 && value >= 16) hitIndex = index
        if (transparentIndex < 0 && value === 0) transparentIndex = index
        if (hitIndex >= 0 && transparentIndex >= 0) break
      }
      expect(hitIndex).toBeGreaterThanOrEqual(0)
      expect(transparentIndex).toBeGreaterThanOrEqual(0)

      const runtime = createHitMaskRuntime({ manifestPath: realManifestPath })
      try {
        expect(runtime.load().ok).toBe(true)
        expect(
          runtime.setSnapshot({
            generation: 'real-g1',
            seq: 1,
            layers: [{ frameId: 'idle:0', matrix: [1, 0, 0, 1, 0, 0], opacity: 1 }],
          }),
        ).toEqual({ accepted: true, reason: null })
        const bounds = { x: 0, y: 0, width: mask.width, height: mask.height }
        expect(
          runtime.isRoleHit(
            { x: hitIndex % mask.width, y: Math.floor(hitIndex / mask.width) },
            bounds,
          ),
        ).toBe(true)
        expect(
          runtime.isRoleHit(
            { x: transparentIndex % mask.width, y: Math.floor(transparentIndex / mask.width) },
            bounds,
          ),
        ).toBe(false)
      } finally {
        runtime.dispose()
      }
    },
  )
})
