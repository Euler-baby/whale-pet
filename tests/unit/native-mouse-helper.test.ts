/**
 * 原生鼠标 helper 产品适配单测 · Agent-Main（0.4.3 A1）
 *
 * 覆盖：dev/packaged 来源解析、运行时复制到 Medium 目录（哈希复用/损坏修复/失败 fail closed）、
 * probe 路径校验与 fail closed。真实 helper 的 spawn/READY/样本测试在已构建 exe 时运行；
 * 物理按下/松开/混合 DPI 仍必须宿主真机验证，不能由本文件代替。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  createNativeMouseProbe,
  hashFile,
  NATIVE_MOUSE_HELPER_NAME,
  prepareNativeMouseHelper,
  resolveNativeMouseHelperSource,
} from '../../src/main/platform/native-mouse-helper'

const repoRoot = join(__dirname, '..', '..')
const builtHelperPath = join(repoRoot, 'native', 'mouse-state', 'bin', NATIVE_MOUSE_HELPER_NAME)
const helperBuilt = existsSync(builtHelperPath)
const mediumRoot = process.env['LOCALAPPDATA'] ?? ''

function canWriteMediumRoot(): boolean {
  if (!helperBuilt || !isAbsolute(mediumRoot)) return false
  const probeDir = join(mediumRoot, `.whale-native-helper-write-probe-${String(process.pid)}`)
  try {
    mkdirSync(probeDir)
    rmSync(probeDir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

const helperCanRun = canWriteMediumRoot()

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'whale-native-helper-'))
  tempDirs.push(dir)
  return dir
}

function writeFakeHelper(dir: string, contents = 'not-a-real-exe'): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, NATIVE_MOUSE_HELPER_NAME)
  writeFileSync(path, contents, 'utf8')
  return path
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('resolveNativeMouseHelperSource', () => {
  it('dev 从 appPath/native/mouse-state/bin 解析；packaged 从 resources/native 解析', () => {
    const appDir = makeTempDir()
    const devSource = writeFakeHelper(join(appDir, 'native', 'mouse-state', 'bin'))
    expect(
      resolveNativeMouseHelperSource({
        isPackaged: false,
        resourcesPath: join(appDir, 'unused'),
        appPath: appDir,
      }),
    ).toBe(join(appDir, 'native', 'mouse-state', 'bin', NATIVE_MOUSE_HELPER_NAME))

    const resourcesDir = makeTempDir()
    const packagedDir = join(resourcesDir, 'native')
    mkdirSync(packagedDir, { recursive: true })
    const packagedSource = writeFakeHelper(packagedDir)
    expect(
      resolveNativeMouseHelperSource({
        isPackaged: true,
        resourcesPath: resourcesDir,
        appPath: appDir,
      }),
    ).toBe(join(resourcesDir, 'native', NATIVE_MOUSE_HELPER_NAME))
    expect(hashFile(devSource)).toMatch(/^[a-f0-9]{64}$/)
    expect(hashFile(packagedSource)).toMatch(/^[a-f0-9]{64}$/)
  })

  it('来源缺失/为空文件时返回 null（fail closed）', () => {
    const appDir = makeTempDir()
    expect(
      resolveNativeMouseHelperSource({
        isPackaged: false,
        resourcesPath: appDir,
        appPath: appDir,
      }),
    ).toBeNull()
    const emptyDir = join(appDir, 'native', 'mouse-state', 'bin')
    writeFakeHelper(emptyDir, '')
    expect(
      resolveNativeMouseHelperSource({
        isPackaged: false,
        resourcesPath: appDir,
        appPath: appDir,
      }),
    ).toBeNull()
  })
})

describe('prepareNativeMouseHelper（复制到 Medium 目录）', () => {
  it('复制到 targetRoot/whale-pet-native/<hash 前缀> 并做字节校验', () => {
    const sourceDir = makeTempDir()
    const targetRoot = makeTempDir()
    const source = writeFakeHelper(sourceDir, 'helper-bytes-v1')
    const target = prepareNativeMouseHelper({ sourcePath: source, targetRoot })
    const rel = relative(targetRoot, target)
    expect(rel.startsWith(`whale-pet-native`)).toBe(true)
    expect(target.endsWith(NATIVE_MOUSE_HELPER_NAME)).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('helper-bytes-v1')
    expect(hashFile(target)).toBe(hashFile(source))
    // 再次调用复用已校验目标
    expect(prepareNativeMouseHelper({ sourcePath: source, targetRoot })).toBe(target)
  })

  it('目标已损坏时重新复制；来源变化后生成不同目录', () => {
    const sourceDir = makeTempDir()
    const targetRoot = makeTempDir()
    const source = writeFakeHelper(sourceDir, 'helper-v1')
    const target = prepareNativeMouseHelper({ sourcePath: source, targetRoot })
    writeFileSync(target, 'corrupted', 'utf8')
    expect(prepareNativeMouseHelper({ sourcePath: source, targetRoot })).toBe(target)
    expect(readFileSync(target, 'utf8')).toBe('helper-v1')

    writeFileSync(source, 'helper-v2', 'utf8')
    const target2 = prepareNativeMouseHelper({ sourcePath: source, targetRoot })
    expect(target2).not.toBe(target)
    expect(readFileSync(target2, 'utf8')).toBe('helper-v2')
  })

  it('来源缺失/相对路径/目标根相对 → 抛可读错误（fail closed）', () => {
    const targetRoot = makeTempDir()
    const sourceDir = makeTempDir()
    expect(() =>
      prepareNativeMouseHelper({ sourcePath: join(targetRoot, 'missing.exe'), targetRoot }),
    ).toThrow(/不存在|有效文件/)
    const source = writeFakeHelper(sourceDir, 'x')
    expect(() => prepareNativeMouseHelper({ sourcePath: 'relative.exe', targetRoot })).toThrow(
      /绝对路径/,
    )
    expect(() =>
      prepareNativeMouseHelper({ sourcePath: source, targetRoot: 'relative-dir' }),
    ).toThrow(/绝对路径/)
  })
})

describe('createNativeMouseProbe', () => {
  it('helper 路径必须是绝对路径、正确文件名且存在', () => {
    const dir = makeTempDir()
    expect(() => createNativeMouseProbe('mouse-state.exe')).toThrow(/绝对路径/)
    expect(() => createNativeMouseProbe(join(dir, 'other.exe'))).toThrow(/mouse-state\.exe/)
    expect(() => createNativeMouseProbe(join(dir, NATIVE_MOUSE_HELPER_NAME))).toThrow(/不存在/)
  })

  it('无法执行的同名文件 spawn 失败时抛错（不返回无检查对象）', () => {
    const dir = makeTempDir()
    const fake = writeFakeHelper(dir, 'not-a-windows-executable')
    expect(() => createNativeMouseProbe(fake)).toThrow(/fail closed|spawn/i)
  })

  it('已构建 helper：READY + 新鲜样本 + stop fail closed', { skip: !helperCanRun }, async () => {
    const runnableHelper = prepareNativeMouseHelper({
      sourcePath: builtHelperPath,
      targetRoot: mediumRoot,
    })
    const probe = createNativeMouseProbe(runnableHelper, { now: () => Date.now() })
    try {
      const sample = await probe.refresh()
      expect(sample).not.toBeNull()
      if (sample === null) return
      expect(typeof sample.down).toBe('boolean')
      expect(Date.now() - sample.at).toBeLessThanOrEqual(300)
      expect(probe.failed()).toBe(false)
      probe.stop()
      expect(probe.failed()).toBe(true)
      expect(probe.read()).toBeNull()
      expect(await probe.refresh()).toBeNull()
    } finally {
      probe.stop()
    }
  })

  it('复制目标根为文件/不可创建 → 抛可读错误且来源字节不变（fail closed）', () => {
    const sourceDir = makeTempDir()
    const source = writeFakeHelper(sourceDir, 'helper-bytes')
    const targetRoot = makeTempDir()
    const notADir = join(targetRoot, 'not-a-dir')
    writeFileSync(notADir, 'x', 'utf8')
    expect(() => prepareNativeMouseHelper({ sourcePath: source, targetRoot: notADir })).toThrow(
      /Medium|复制|fail closed|ENOTDIR|EEXIST/i,
    )
    expect(readFileSync(source, 'utf8')).toBe('helper-bytes')
  })
})
