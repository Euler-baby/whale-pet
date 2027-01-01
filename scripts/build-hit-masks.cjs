'use strict'
/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * A3 命中掩码构建脚本（0.4.3 内部接入，不提交）
 *
 * 输入（现有素材，不改美术）：
 * - assets/sprites/whale-girl-actions-v1/animation.json + frames/<action>/<n>.png：4 动作 × 8 帧
 * - assets/hit-masks/base-frames/index.json + <state>-<n>.png：idle/happy/sleepy 各 4 帧，
 *   由现有动画 WebP 一次性解码得到（build inputs，不是新美术；index 记录源 WebP hash）
 *
 * 输出（assets/hit-masks/）：
 * - manifest.json：schemaVersion/generator/sourceHash/frames/animations，字段与 Lead 冻结的
 *   Main 提议一致；frame id 为 `<animation>:<index>`（例如 pat:0）。
 * - alpha/<animation>-<index>.u8：raw 8-bit 行主序 alpha 平面（宽 × 高字节，无压缩）。
 *
 * 设计约束：
 * - 只用 Node 内置模块（zlib/fs/crypto/path），无新增 npm 依赖；不读取个人数据。
 * - 构建期从 PNG 提取 alpha，运行期 renderer 不解码 WebP、不读掩码文件。
 * - 同一输入重复构建应得到一致 manifest 与 alpha 文件（确定性）。
 *
 * 用法：
 *   node scripts/build-hit-masks.cjs           生成并写盘
 *   node scripts/build-hit-masks.cjs --verify  只校验现有产物与源 hash，不写盘
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const repo = path.resolve(__dirname, '..')
const assets = path.join(repo, 'assets')
const actionDir = path.join(assets, 'sprites', 'whale-girl-actions-v1')
const baseDir = path.join(assets, 'hit-masks', 'base-frames')
const outDir = path.join(assets, 'hit-masks')
const alphaDir = path.join(outDir, 'alpha')
const manifestPath = path.join(outDir, 'manifest.json')

const MANIFEST_SCHEMA_VERSION = 1
const GENERATOR = 'scripts/build-hit-masks.cjs@1'
const ACTION_ORDER = ['pat', 'celebrate', 'concern', 'idle-look']
const BASE_ORDER = ['idle', 'happy', 'sleepy']
const EXPECTED_FRAME_COUNT = 44

function fail(message) {
  console.error(`[hit-masks] ${message}`)
  process.exitCode = 1
  throw new Error(message)
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function sha256File(file) {
  return sha256(fs.readFileSync(file))
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    return fail(`无法读取 JSON：${path.relative(repo, file)}（${String(error)}）`)
  }
}

function relative(file) {
  return path.relative(repo, file).split(path.sep).join('/')
}

function positiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) fail(`${label} 必须是正整数`)
  return value
}

function finitePositive(value, label) {
  if (!Number.isFinite(value) || value <= 0) fail(`${label} 必须是正数`)
  return value
}

// ---------------------------------------------------------------------------
// 极简 PNG 解码（仅提取 alpha）：支持 8-bit non-interlaced color type 0/2/4/6。
// 不引入 pngjs/sharp；遇到不支持的 PNG 直接失败，避免静默产出错误掩码。
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function unfilterRow(filter, row, previous, bpp) {
  const out = Buffer.alloc(row.length)
  for (let x = 0; x < row.length; x++) {
    const left = x >= bpp ? out[x - bpp] : 0
    const up = previous[x]
    const upLeft = x >= bpp ? previous[x - bpp] : 0
    switch (filter) {
      case 0:
        out[x] = row[x]
        break
      case 1:
        out[x] = (row[x] + left) & 0xff
        break
      case 2:
        out[x] = (row[x] + up) & 0xff
        break
      case 3:
        out[x] = (row[x] + Math.floor((left + up) / 2)) & 0xff
        break
      case 4:
        out[x] = (row[x] + paeth(left, up, upLeft)) & 0xff
        break
      default:
        fail(`不支持的 PNG filter：${filter}`)
    }
  }
  return out
}

/** 读取 PNG，返回 { width, height, alpha: Buffer(width*height) }（alpha 已归一到 0–255） */
function decodePngAlpha(file) {
  const png = fs.readFileSync(file)
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) fail(`${file} 不是 PNG`)
  let offset = 8
  let header = null
  const idat = []
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.toString('ascii', offset + 4, offset + 8)
    if (offset + 12 + length > png.length) fail(`${file} 的 PNG chunk 越界`)
    const data = png.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      header = {
        width: positiveInt(data.readUInt32BE(0), `${file} width`),
        height: positiveInt(data.readUInt32BE(4), `${file} height`),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      }
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }
  if (header === null) fail(`${file} 缺少 IHDR`)
  if (header.bitDepth !== 8) fail(`${file} 仅支持 8-bit PNG`)
  if (header.compression !== 0 || header.filter !== 0) fail(`${file} 使用不支持的 PNG 压缩/过滤`)
  if (header.interlace !== 0) fail(`${file} 使用不支持的隔行 PNG`)
  const channelsByColorType = { 0: 1, 2: 3, 4: 2, 6: 4 }
  const channels = channelsByColorType[header.colorType]
  if (channels === undefined) fail(`${file} 使用不支持的 PNG color type ${header.colorType}`)
  const rowBytes = header.width * channels
  const raw = zlib.inflateSync(Buffer.concat(idat))
  if (raw.length !== (rowBytes + 1) * header.height) fail(`${file} 的 PNG 数据长度不符`)
  const alpha = Buffer.alloc(header.width * header.height)
  let previous = Buffer.alloc(rowBytes)
  for (let y = 0; y < header.height; y++) {
    const filter = raw[y * (rowBytes + 1)]
    const row = raw.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1))
    const reconstructed = unfilterRow(filter, row, previous, channels)
    previous = reconstructed
    for (let x = 0; x < header.width; x++) {
      let value = 255
      if (header.colorType === 6) value = reconstructed[x * channels + 3]
      else if (header.colorType === 4) value = reconstructed[x * channels + 1]
      alpha[y * header.width + x] = value
    }
  }
  return { width: header.width, height: header.height, alpha }
}

// ---------------------------------------------------------------------------
// 源目录与 base frame 输入
// ---------------------------------------------------------------------------

function actionSources() {
  const animation = readJson(path.join(actionDir, 'animation.json'))
  const actions = []
  let offset = 0
  for (const name of ACTION_ORDER) {
    const meta = animation.actions && animation.actions[name]
    if (!meta) fail(`animation.json 缺少动作 ${name}`)
    const frameCount = positiveInt(meta.frameCount, `${name}.frameCount`)
    if (!Array.isArray(meta.delay) || meta.delay.length !== frameCount)
      fail(`${name}.delay 与 frameCount 不一致`)
    const delays = meta.delay.map((value, index) =>
      finitePositive(value, `${name}.delay[${index}]`),
    )
    const frames = delays.map((_delay, index) => {
      const file = path.join(actionDir, 'frames', name, `${index}.png`)
      if (!fs.existsSync(file)) fail(`缺少动作帧 ${relative(file)}`)
      const decoded = decodePngAlpha(file)
      return {
        name,
        index,
        file,
        width: decoded.width,
        height: decoded.height,
        alpha: decoded.alpha,
      }
    })
    actions.push({ name, kind: 'action', offset, delays, frames })
    offset += frameCount
  }
  return actions
}

function baseSources() {
  const index = readJson(path.join(baseDir, 'index.json'))
  if (index.schemaVersion !== 1) fail('base-frames/index.json schemaVersion 必须为 1')
  if (!Array.isArray(index.animations)) fail('base-frames/index.json 缺少 animations')
  const animations = []
  let offset = 32
  for (const name of BASE_ORDER) {
    const entry = index.animations.find((item) => item && item.name === name)
    if (!entry) fail(`base-frames/index.json 缺少动画 ${name}`)
    if (!Array.isArray(entry.frames) || entry.frames.length < 1)
      fail(`base animation ${name} 缺少帧`)
    const sourceFile = path.join(repo, entry.source)
    if (!fs.existsSync(sourceFile)) fail(`缺少 base WebP 源：${entry.source}`)
    if (sha256File(sourceFile) !== entry.sourceSha256) {
      fail(
        `base WebP 已变化但未重新提取帧：${entry.source}（请重跑提取并更新 base-frames/index.json）`,
      )
    }
    const frames = entry.frames.map((frame, frameIndex) => {
      if (frame.index !== frameIndex) fail(`base animation ${name} 帧序号不连续`)
      const durationMs = finitePositive(
        frame.durationMs,
        `${name}.frames[${frameIndex}].durationMs`,
      )
      const file = path.join(baseDir, frame.file)
      if (!fs.existsSync(file)) fail(`缺少 base frame：${frame.file}`)
      if (sha256File(file) !== frame.pngSha256)
        fail(`base frame 与 index hash 不一致：${frame.file}`)
      const decoded = decodePngAlpha(file)
      if (decoded.width !== entry.width || decoded.height !== entry.height)
        fail(`base frame 尺寸与 index 不一致：${frame.file}`)
      return {
        name,
        index: frameIndex,
        file,
        width: decoded.width,
        height: decoded.height,
        alpha: decoded.alpha,
        durationMs,
      }
    })
    animations.push({
      name,
      kind: 'base',
      offset,
      delays: frames.map((frame) => frame.durationMs),
      frames,
    })
    offset += frames.length
  }
  return animations
}

function sourceHash(parts) {
  return sha256(
    JSON.stringify(
      parts
        .map((part) => ({ path: part.path, sha256: part.sha256 }))
        .sort((a, b) => {
          if (a.path === b.path) return 0
          return a.path < b.path ? -1 : 1
        }),
    ),
  )
}

function buildManifest(actions, bases) {
  const animations = [...actions, ...bases].map((animation) => ({
    name: animation.name,
    kind: animation.kind,
    frameIds: animation.frames.map((frame) => `${frame.name}:${frame.index}`),
    delays: animation.delays.slice(),
  }))
  const frames = []
  for (const animation of [...actions, ...bases]) {
    for (const frame of animation.frames) {
      const id = `${frame.name}:${frame.index}`
      const fileName = `${frame.name}-${frame.index}.u8`
      const alpha = frame.alpha
      if (alpha.length !== frame.width * frame.height) fail(`alpha 长度不符：${id}`)
      frames.push({
        id,
        action: frame.name,
        index: frame.index,
        width: frame.width,
        height: frame.height,
        alpha: `alpha/${fileName}`,
        alphaBytes: alpha.length,
        alphaSha256: sha256(alpha),
      })
    }
  }
  if (frames.length !== EXPECTED_FRAME_COUNT)
    fail(`帧数应为 ${EXPECTED_FRAME_COUNT}，实际 ${frames.length}`)
  const actionNames = animations.slice(0, 4).map((animation) => animation.name)
  if (actionNames.join(',') !== ACTION_ORDER.join(','))
    fail('动作顺序必须与 A3 冻结顺序一致：' + ACTION_ORDER.join(', '))
  if (animations.length !== 7) fail('animations 数量应为 7（4 动作 + 3 基础）')

  const parts = [
    {
      path: 'assets/sprites/whale-girl-actions-v1/animation.json',
      sha256: sha256File(path.join(actionDir, 'animation.json')),
    },
    {
      path: 'assets/hit-masks/base-frames/index.json',
      sha256: sha256File(path.join(baseDir, 'index.json')),
    },
  ]
  for (const action of actions) {
    for (const frame of action.frames) {
      parts.push({ path: relative(frame.file), sha256: sha256File(frame.file) })
    }
  }
  for (const base of bases) {
    for (const frame of base.frames) {
      parts.push({ path: relative(frame.file), sha256: sha256File(frame.file) })
    }
  }
  const baseIndex = readJson(path.join(baseDir, 'index.json'))
  for (const entry of baseIndex.animations) {
    parts.push({ path: entry.source, sha256: entry.sourceSha256 })
  }

  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generator: GENERATOR,
    sourceHash: sourceHash(parts),
    frames,
    animations,
  }
}

function build() {
  const actions = actionSources()
  const bases = baseSources()
  const manifest = buildManifest(actions, bases)

  fs.rmSync(alphaDir, { recursive: true, force: true })
  fs.mkdirSync(alphaDir, { recursive: true })
  for (const animation of [...actions, ...bases]) {
    for (const frame of animation.frames) {
      const file = path.join(alphaDir, `${frame.name}-${frame.index}.u8`)
      fs.writeFileSync(file, frame.alpha)
    }
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const alphaBytes = manifest.frames.reduce((sum, frame) => sum + frame.alphaBytes, 0)
  const actionDurations = manifest.animations
    .slice(0, 4)
    .map((a) => `${a.name}=${a.delays.reduce((x, y) => x + y, 0)}ms`)
  const baseDurations = manifest.animations
    .slice(4)
    .map((a) => `${a.name}=${a.delays.reduce((x, y) => x + y, 0)}ms`)
  console.log(
    `[hit-masks] 已生成 ${manifest.frames.length} 帧 alpha，共 ${alphaBytes} 字节（raw u8）；` +
      `sourceHash=${manifest.sourceHash.slice(0, 12)}…`,
  )
  console.log(`[hit-masks] 动作：${actionDurations.join('，')}`)
  console.log(`[hit-masks] 基础：${baseDurations.join('，')}`)
}

function verify() {
  if (!fs.existsSync(manifestPath)) fail('manifest.json 不存在，请先运行生成')
  const manifest = readJson(manifestPath)
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) fail('manifest.schemaVersion 不符')
  if (manifest.generator !== GENERATOR) fail('manifest.generator 不符')
  if (!Array.isArray(manifest.frames) || manifest.frames.length !== EXPECTED_FRAME_COUNT)
    fail(`frames 数量应为 ${EXPECTED_FRAME_COUNT}`)
  if (!Array.isArray(manifest.animations) || manifest.animations.length !== 7)
    fail('animations 数量应为 7')
  const ids = new Set()
  let totalBytes = 0
  for (const frame of manifest.frames) {
    if (!frame || typeof frame.id !== 'string' || !frame.id.includes(':')) fail('frame id 非法')
    if (ids.has(frame.id)) fail(`frame id 重复：${frame.id}`)
    ids.add(frame.id)
    if (!Number.isInteger(frame.width) || !Number.isInteger(frame.height)) fail('frame 尺寸非法')
    if (frame.alphaBytes !== frame.width * frame.height) fail(`alphaBytes 不符：${frame.id}`)
    const file = path.join(outDir, frame.alpha.split('/').join(path.sep))
    if (!fs.existsSync(file)) fail(`alpha 文件缺失：${frame.alpha}`)
    const bytes = fs.readFileSync(file)
    if (bytes.length !== frame.alphaBytes) fail(`alpha 文件长度不符：${frame.alpha}`)
    if (sha256(bytes) !== frame.alphaSha256) fail(`alpha hash 不符：${frame.alpha}`)
    totalBytes += bytes.length
  }
  const expectedIds = manifest.animations.flatMap((animation) => animation.frameIds)
  if (expectedIds.length !== EXPECTED_FRAME_COUNT) fail('animations 引用帧数不符')
  if (new Set(expectedIds).size !== expectedIds.length) fail('animations 引用帧有重复')
  for (const id of expectedIds) if (!ids.has(id)) fail(`animations 引用未知 frameId：${id}`)
  for (const animation of manifest.animations) {
    if (!['action', 'base'].includes(animation.kind)) fail('animation kind 非法')
    if (!Array.isArray(animation.delays) || animation.delays.length !== animation.frameIds.length)
      fail(`animation delays 与 frameIds 数量不一致：${animation.name}`)
    for (const delay of animation.delays) {
      if (!Number.isFinite(delay) || delay <= 0) fail(`animation delay 非法：${animation.name}`)
    }
  }
  const actions = actionSources()
  const bases = baseSources()
  const expected = buildManifest(actions, bases)
  if (expected.sourceHash !== manifest.sourceHash) fail('sourceHash 与当前源不一致')
  if (JSON.stringify(expected.frames) !== JSON.stringify(manifest.frames))
    fail('frames 与当前源不一致')
  if (JSON.stringify(expected.animations) !== JSON.stringify(manifest.animations))
    fail('animations 与当前源不一致')
  console.log(
    `[hit-masks] 校验通过：${manifest.frames.length} 帧 / ${totalBytes} 字节 / 7 动画 / sourceHash=${manifest.sourceHash.slice(0, 12)}…`,
  )
}

if (process.argv.includes('--verify')) verify()
else build()
