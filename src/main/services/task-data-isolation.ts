/**
 * 0.5.0 隔离任务数据门禁（B2）
 *
 * 本模块验证数据根与标记，绝不读取 tasks.json 内容。打包版首次启动可在当前 userData 下创建
 * 独立 tasks-v4 子目录；开发/验收仍使用显式环境变量。调用方只有在门禁成功后才能把 filePath
 * 交给 v4 store，因此旧版 userData/tasks.json 永远不会成为 v4 候选源。
 */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

export const TASK_DATA_ISOLATION_ENV = 'WHALE_050_DATA_ROOT'
export const TASK_DATA_APPROVED_ROOT_ENV = 'WHALE_050_APPROVED_ROOT'
export const TASK_DATA_ISOLATION_MARKER = '.whale-pet-0.5-isolated.json'
export const TASK_DATA_DEFAULT_DIR = 'tasks-v4'

export interface TaskDataIsolationMarker {
  kind: 'whale-pet-isolated-data'
  schemaVersion: 1
  tasksVersion: 4
}

export interface TaskDataIsolationResult {
  root: string
  markerPath: string
  filePath: string
}

export type TaskDataIsolationErrorCode =
  | 'ROOT_REQUIRED'
  | 'ROOT_NOT_ABSOLUTE'
  | 'APPROVED_ROOT_INVALID'
  | 'ROOT_INVALID'
  | 'ROOT_OUTSIDE_APPROVED'
  | 'MARKER_INVALID'
  | 'TASK_FILE_UNSAFE'

export class TaskDataIsolationError extends Error {
  readonly code: TaskDataIsolationErrorCode

  constructor(code: TaskDataIsolationErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'TaskDataIsolationError'
    this.code = code
  }
}

/** Portable 启动器会改变 cwd；B7 包验收因此必须显式传入仓库批准根。 */
export function resolveTaskDataApprovedRoot(
  requestedRoot: string | undefined,
  cwd: string,
): string {
  return requestedRoot ?? join(cwd, 'spike-output', '0.5.0-data')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInside(parent: string, child: string): boolean {
  const pathFromParent = relative(parent, child)
  return pathFromParent === '' || (!pathFromParent.startsWith('..') && !isAbsolute(pathFromParent))
}

function canonicalDirectory(path: string, code: TaskDataIsolationErrorCode): string {
  try {
    const stat = lstatSync(path)
    if (!stat.isDirectory()) throw new Error('不是目录')
    return realpathSync.native(path)
  } catch (error) {
    throw new TaskDataIsolationError(code, `隔离数据目录不可用：${path}`, error)
  }
}

function parseMarker(markerPath: string): TaskDataIsolationMarker {
  let raw: unknown
  try {
    const markerStat = lstatSync(markerPath)
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) throw new Error('标记必须是普通文件')
    raw = JSON.parse(readFileSync(markerPath, 'utf8')) as unknown
  } catch (error) {
    throw new TaskDataIsolationError(
      'MARKER_INVALID',
      `0.5.0 隔离标记缺失或不可读：${markerPath}`,
      error,
    )
  }

  if (!isPlainObject(raw)) {
    throw new TaskDataIsolationError('MARKER_INVALID', '0.5.0 隔离标记必须是 JSON 对象')
  }
  const keys = Object.keys(raw).sort()
  const expectedKeys = ['kind', 'schemaVersion', 'tasksVersion']
  if (
    keys.length !== expectedKeys.length ||
    !keys.every((key, index) => key === expectedKeys[index]) ||
    raw['kind'] !== 'whale-pet-isolated-data' ||
    raw['schemaVersion'] !== 1 ||
    raw['tasksVersion'] !== 4
  ) {
    throw new TaskDataIsolationError('MARKER_INVALID', '0.5.0 隔离标记内容不匹配冻结契约')
  }
  return {
    kind: 'whale-pet-isolated-data',
    schemaVersion: 1,
    tasksVersion: 4,
  }
}

function assertTaskFileSafe(root: string, filePath: string): void {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(filePath)
  } catch (error) {
    if (isPlainObject(error) && error['code'] === 'ENOENT') return
    throw new TaskDataIsolationError('TASK_FILE_UNSAFE', '无法检查隔离 tasks.json', error)
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new TaskDataIsolationError(
      'TASK_FILE_UNSAFE',
      '隔离 tasks.json 必须是普通文件，不能是目录、符号链接或联接点',
    )
  }
  let canonicalFile: string
  try {
    canonicalFile = realpathSync.native(filePath)
  } catch (error) {
    throw new TaskDataIsolationError('TASK_FILE_UNSAFE', '无法解析隔离 tasks.json', error)
  }
  if (!isInside(root, canonicalFile)) {
    throw new TaskDataIsolationError('TASK_FILE_UNSAFE', '隔离 tasks.json 解析后逃逸数据根')
  }
}

/**
 * 验证 0.5.0 显式隔离数据根，成功后返回唯一允许交给 v4 store 的 tasks.json 路径。
 * `approvedRoot` 默认固定为仓库 `spike-output/0.5.0-data`；内部包验收可显式注入同一批准根。
 */
export function assertTaskDataIsolation(input: {
  requestedRoot: string | undefined
  approvedRoot: string
}): TaskDataIsolationResult {
  if (input.requestedRoot === undefined || input.requestedRoot.trim() === '') {
    throw new TaskDataIsolationError(
      'ROOT_REQUIRED',
      `必须显式设置 ${TASK_DATA_ISOLATION_ENV}，0.5.0 不会读取默认个人任务目录`,
    )
  }
  if (!isAbsolute(input.requestedRoot)) {
    throw new TaskDataIsolationError('ROOT_NOT_ABSOLUTE', '0.5.0 隔离数据根必须是绝对路径')
  }

  const approvedRoot = canonicalDirectory(resolve(input.approvedRoot), 'APPROVED_ROOT_INVALID')
  const requestedRoot = canonicalDirectory(resolve(input.requestedRoot), 'ROOT_INVALID')
  if (!isInside(approvedRoot, requestedRoot) || requestedRoot === approvedRoot) {
    throw new TaskDataIsolationError(
      'ROOT_OUTSIDE_APPROVED',
      '0.5.0 隔离数据根必须是批准根下的独立子目录',
    )
  }

  const markerPath = join(requestedRoot, TASK_DATA_ISOLATION_MARKER)
  parseMarker(markerPath)
  const filePath = join(requestedRoot, 'tasks.json')
  assertTaskFileSafe(requestedRoot, filePath)
  return { root: requestedRoot, markerPath, filePath }
}

function isMissingPathError(error: unknown): boolean {
  return isPlainObject(error) && error['code'] === 'ENOENT'
}

/**
 * 打包版首次启动专用：只在当前 userData 下创建一个全新的 tasks-v4 目录和严格标记。
 * 已有未知内容的目录不会被“收编”；旧版 userData/tasks.json 不在本函数的任何读写路径上。
 */
function preparePackagedDefaultRoot(userDataRoot: string): TaskDataIsolationResult {
  if (!isAbsolute(userDataRoot)) {
    throw new TaskDataIsolationError('APPROVED_ROOT_INVALID', '应用数据目录必须是绝对路径')
  }
  const resolvedUserDataRoot = resolve(userDataRoot)
  try {
    const stat = lstatSync(resolvedUserDataRoot)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('不是普通目录')
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw new TaskDataIsolationError(
        'APPROVED_ROOT_INVALID',
        `应用数据目录不可用：${resolvedUserDataRoot}`,
        error,
      )
    }
    try {
      mkdirSync(resolvedUserDataRoot, { recursive: true })
    } catch (mkdirError) {
      throw new TaskDataIsolationError(
        'APPROVED_ROOT_INVALID',
        `无法创建应用数据目录：${resolvedUserDataRoot}`,
        mkdirError,
      )
    }
  }
  const approvedRoot = canonicalDirectory(resolvedUserDataRoot, 'APPROVED_ROOT_INVALID')
  const requestedPath = join(approvedRoot, TASK_DATA_DEFAULT_DIR)

  try {
    const stat = lstatSync(requestedPath)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('不是普通目录')
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw new TaskDataIsolationError(
        'ROOT_INVALID',
        `0.5.0 独立数据目录不可用：${requestedPath}`,
        error,
      )
    }
    try {
      mkdirSync(requestedPath)
    } catch (mkdirError) {
      throw new TaskDataIsolationError(
        'ROOT_INVALID',
        `无法创建 0.5.0 独立数据目录：${requestedPath}`,
        mkdirError,
      )
    }
  }

  const requestedRoot = canonicalDirectory(requestedPath, 'ROOT_INVALID')
  if (!isInside(approvedRoot, requestedRoot) || requestedRoot === approvedRoot) {
    throw new TaskDataIsolationError(
      'ROOT_OUTSIDE_APPROVED',
      '0.5.0 默认数据目录解析后超出当前应用数据目录',
    )
  }

  const markerPath = join(requestedRoot, TASK_DATA_ISOLATION_MARKER)
  try {
    lstatSync(markerPath)
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw new TaskDataIsolationError('MARKER_INVALID', '无法检查 0.5.0 隔离标记', error)
    }
    let entries: string[]
    try {
      entries = readdirSync(requestedRoot)
    } catch (readError) {
      throw new TaskDataIsolationError('MARKER_INVALID', '无法检查 0.5.0 独立数据目录', readError)
    }
    if (entries.length !== 0) {
      throw new TaskDataIsolationError(
        'MARKER_INVALID',
        '0.5.0 独立数据目录已有未知内容，已停止启动且未修改其中任何文件',
      )
    }
    try {
      writeFileSync(
        markerPath,
        `${JSON.stringify({
          kind: 'whale-pet-isolated-data',
          schemaVersion: 1,
          tasksVersion: 4,
        } satisfies TaskDataIsolationMarker)}\n`,
        { encoding: 'utf8', flag: 'wx' },
      )
    } catch (writeError) {
      throw new TaskDataIsolationError('MARKER_INVALID', '无法创建 0.5.0 隔离标记', writeError)
    }
  }

  return assertTaskDataIsolation({ requestedRoot, approvedRoot })
}

/**
 * 开发/验收保持显式 fail closed；只有真正打包且两项隔离环境变量都未设置时，才使用
 * 当前 userData/tasks-v4。只设置其中一项仍按显式配置处理并拒绝缺项，避免配置错误被掩盖。
 */
export function resolveTaskDataIsolation(input: {
  isPackaged: boolean
  requestedRoot: string | undefined
  approvedRoot: string | undefined
  cwd: string
  userDataRoot: string
}): TaskDataIsolationResult {
  const hasExplicitConfiguration =
    input.requestedRoot !== undefined || input.approvedRoot !== undefined
  if (input.isPackaged && !hasExplicitConfiguration) {
    return preparePackagedDefaultRoot(input.userDataRoot)
  }
  return assertTaskDataIsolation({
    requestedRoot: input.requestedRoot,
    approvedRoot: resolveTaskDataApprovedRoot(input.approvedRoot, input.cwd),
  })
}
