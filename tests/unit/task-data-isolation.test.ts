/** 0.5.0 隔离任务数据先验门禁单测（B2 / B14） */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  assertTaskDataIsolation,
  resolveTaskDataIsolation,
  resolveTaskDataApprovedRoot,
  TASK_DATA_DEFAULT_DIR,
  TASK_DATA_ISOLATION_MARKER,
  TaskDataIsolationError,
} from '../../src/main/services/task-data-isolation'

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'whale-pet-050-isolation-'))
  roots.push(root)
  return root
}

function writeMarker(root: string): void {
  writeFileSync(
    join(root, TASK_DATA_ISOLATION_MARKER),
    `${JSON.stringify({
      kind: 'whale-pet-isolated-data',
      schemaVersion: 1,
      tasksVersion: 4,
    })}\n`,
    'utf8',
  )
}

function expectCode(action: () => unknown, code: string): void {
  try {
    action()
  } catch (error) {
    expect(error).toBeInstanceOf(TaskDataIsolationError)
    expect((error as TaskDataIsolationError).code).toBe(code)
    return
  }
  throw new Error(`预期抛出 ${code}`)
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('assertTaskDataIsolation', () => {
  it('默认批准仓库合成数据根，portable 验收可显式覆盖 cwd', () => {
    expect(resolveTaskDataApprovedRoot(undefined, join('D:', 'repo'))).toBe(
      join('D:', 'repo', 'spike-output', '0.5.0-data'),
    )
    expect(resolveTaskDataApprovedRoot('E:\\isolated-approved', 'D:\\portable-temp')).toBe(
      'E:\\isolated-approved',
    )
  })

  it('缺少显式根与相对路径在接触任务文件前拒绝', () => {
    const approved = tempRoot()
    expectCode(
      () => assertTaskDataIsolation({ requestedRoot: undefined, approvedRoot: approved }),
      'ROOT_REQUIRED',
    )
    expectCode(
      () => assertTaskDataIsolation({ requestedRoot: 'relative-data', approvedRoot: approved }),
      'ROOT_NOT_ABSOLUTE',
    )
  })

  it('只接受批准根下带严格 v4 标记的独立目录', () => {
    const approved = tempRoot()
    const isolated = join(approved, 'run-1')
    mkdirSync(isolated)
    writeMarker(isolated)

    expect(assertTaskDataIsolation({ requestedRoot: isolated, approvedRoot: approved })).toEqual({
      root: isolated,
      markerPath: join(isolated, TASK_DATA_ISOLATION_MARKER),
      filePath: join(isolated, 'tasks.json'),
    })
  })

  it('拒绝批准根本身、外部目录和错误/多字段标记', () => {
    const approved = tempRoot()
    const outside = tempRoot()
    const isolated = join(approved, 'run-2')
    mkdirSync(isolated)

    expectCode(
      () => assertTaskDataIsolation({ requestedRoot: approved, approvedRoot: approved }),
      'ROOT_OUTSIDE_APPROVED',
    )
    expectCode(
      () => assertTaskDataIsolation({ requestedRoot: outside, approvedRoot: approved }),
      'ROOT_OUTSIDE_APPROVED',
    )
    expectCode(
      () => assertTaskDataIsolation({ requestedRoot: isolated, approvedRoot: approved }),
      'MARKER_INVALID',
    )

    writeFileSync(
      join(isolated, TASK_DATA_ISOLATION_MARKER),
      JSON.stringify({
        kind: 'whale-pet-isolated-data',
        schemaVersion: 1,
        tasksVersion: 4,
        allowPersonalData: true,
      }),
      'utf8',
    )
    expectCode(
      () => assertTaskDataIsolation({ requestedRoot: isolated, approvedRoot: approved }),
      'MARKER_INVALID',
    )
  })

  it.runIf(process.platform === 'win32')('拒绝逃逸批准根的目录联接点', () => {
    const approved = tempRoot()
    const outside = tempRoot()
    writeMarker(outside)
    const linked = join(approved, 'linked-run')
    symlinkSync(outside, linked, 'junction')

    expectCode(
      () => assertTaskDataIsolation({ requestedRoot: linked, approvedRoot: approved }),
      'ROOT_INVALID',
    )
  })

  it.runIf(process.platform !== 'win32')('拒绝 tasks.json 符号链接且不改目标字节', () => {
    const approved = tempRoot()
    const isolated = join(approved, 'run-3')
    const outside = tempRoot()
    const target = join(outside, 'personal-like-tasks.json')
    mkdirSync(isolated)
    writeMarker(isolated)
    writeFileSync(target, '{"version":3,"sentinel":"keep"}\n', 'utf8')
    symlinkSync(target, join(isolated, 'tasks.json'), 'file')

    expectCode(
      () => assertTaskDataIsolation({ requestedRoot: isolated, approvedRoot: approved }),
      'TASK_FILE_UNSAFE',
    )
    expect(readFileSync(target, 'utf8')).toBe('{"version":3,"sentinel":"keep"}\n')
  })

  it.runIf(process.platform === 'win32')('无开发者模式时仍拒绝非普通 tasks.json', () => {
    const approved = tempRoot()
    const isolated = join(approved, 'run-3')
    mkdirSync(isolated)
    writeMarker(isolated)
    mkdirSync(join(isolated, 'tasks.json'))

    expectCode(
      () => assertTaskDataIsolation({ requestedRoot: isolated, approvedRoot: approved }),
      'TASK_FILE_UNSAFE',
    )
  })

  it('门禁只检查普通 tasks.json 路径，不解析或改写其内容', () => {
    const approved = tempRoot()
    const isolated = join(approved, 'run-4')
    const tasksPath = join(isolated, 'tasks.json')
    const original = '{not-json-and-must-stay-byte-identical}\n'
    mkdirSync(isolated)
    writeMarker(isolated)
    writeFileSync(tasksPath, original, 'utf8')

    expect(
      assertTaskDataIsolation({ requestedRoot: isolated, approvedRoot: approved }).filePath,
    ).toBe(tasksPath)
    expect(readFileSync(tasksPath, 'utf8')).toBe(original)
  })

  it('打包版无环境变量时创建独立 v4 目录，旧版 tasks.json 保持字节不变', () => {
    const userData = tempRoot()
    const legacyTasks = join(userData, 'tasks.json')
    const legacyBytes = '{"version":3,"sentinel":"must-stay-byte-identical"}\n'
    writeFileSync(legacyTasks, legacyBytes, 'utf8')

    const isolated = resolveTaskDataIsolation({
      isPackaged: true,
      requestedRoot: undefined,
      approvedRoot: undefined,
      cwd: join('D:', 'not-used'),
      userDataRoot: userData,
    })

    expect(isolated).toEqual({
      root: join(userData, TASK_DATA_DEFAULT_DIR),
      markerPath: join(userData, TASK_DATA_DEFAULT_DIR, TASK_DATA_ISOLATION_MARKER),
      filePath: join(userData, TASK_DATA_DEFAULT_DIR, 'tasks.json'),
    })
    expect(readFileSync(legacyTasks, 'utf8')).toBe(legacyBytes)
    expect(JSON.parse(readFileSync(isolated.markerPath, 'utf8'))).toEqual({
      kind: 'whale-pet-isolated-data',
      schemaVersion: 1,
      tasksVersion: 4,
    })

    expect(
      resolveTaskDataIsolation({
        isPackaged: true,
        requestedRoot: undefined,
        approvedRoot: undefined,
        cwd: join('D:', 'not-used'),
        userDataRoot: userData,
      }),
    ).toEqual(isolated)
  })

  it('全新安装的 userData 尚不存在时只创建本应用 v4 目录', () => {
    const parent = tempRoot()
    const userData = join(parent, 'fresh-user-data')

    const isolated = resolveTaskDataIsolation({
      isPackaged: true,
      requestedRoot: undefined,
      approvedRoot: undefined,
      cwd: join('D:', 'not-used'),
      userDataRoot: userData,
    })

    expect(isolated.root).toBe(join(userData, TASK_DATA_DEFAULT_DIR))
    expect(JSON.parse(readFileSync(isolated.markerPath, 'utf8'))).toEqual({
      kind: 'whale-pet-isolated-data',
      schemaVersion: 1,
      tasksVersion: 4,
    })
  })

  it('默认 v4 目录已有未标记内容时拒绝收编且不改文件', () => {
    const userData = tempRoot()
    const defaultRoot = join(userData, TASK_DATA_DEFAULT_DIR)
    const unknownFile = join(defaultRoot, 'unknown.json')
    mkdirSync(defaultRoot)
    writeFileSync(unknownFile, '{"keep":true}\n', 'utf8')

    expectCode(
      () =>
        resolveTaskDataIsolation({
          isPackaged: true,
          requestedRoot: undefined,
          approvedRoot: undefined,
          cwd: join('D:', 'not-used'),
          userDataRoot: userData,
        }),
      'MARKER_INVALID',
    )
    expect(readFileSync(unknownFile, 'utf8')).toBe('{"keep":true}\n')
  })

  it('开发版仍要求显式隔离根，打包版显式配置仍走冻结门禁', () => {
    const userData = tempRoot()
    const approved = tempRoot()
    const isolated = join(approved, 'explicit-run')
    mkdirSync(isolated)
    writeMarker(isolated)

    expectCode(
      () =>
        resolveTaskDataIsolation({
          isPackaged: false,
          requestedRoot: undefined,
          approvedRoot: undefined,
          cwd: userData,
          userDataRoot: userData,
        }),
      'ROOT_REQUIRED',
    )
    expect(
      resolveTaskDataIsolation({
        isPackaged: true,
        requestedRoot: isolated,
        approvedRoot: approved,
        cwd: userData,
        userDataRoot: userData,
      }).root,
    ).toBe(isolated)
  })
})
