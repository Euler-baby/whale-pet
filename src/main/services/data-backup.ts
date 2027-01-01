import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'

import { focusFileSchema } from '@shared/focus'
import { FOCUS_FILE } from './focus-store'
import { IPC_VERSION } from '@shared/ipc-version'
import type { BackupSummary, Settings } from '@shared/types'
import { isWindowPlacement } from '../platform/display'
import { parseSettingsFile, SETTINGS_FILE_VERSION } from './settings-store'
import { assertTaskDataIsolation, TASK_DATA_ISOLATION_MARKER } from './task-data-isolation'
import type { TaskDataIsolationResult } from './task-data-isolation'
import { parseTasksFileV4 } from './task-store-v4'
import type { TasksFileV4 } from './task-store-v4'

const TASKS = 'tasks-v4/tasks.json'
const MARKER = `tasks-v4/${TASK_DATA_ISOLATION_MARKER}`
const SETTINGS = 'settings.json'
const PLACEMENT = 'window-placement.json'
const MANIFEST = 'manifest.json'
const fileNames = [TASKS, MARKER, SETTINGS, PLACEMENT, FOCUS_FILE] as const
type FileName = (typeof fileNames)[number]
const countsSchema = z.strictObject({
  tasks: z.number().int().nonnegative(),
  projects: z.number().int().nonnegative(),
  habits: z.number().int().nonnegative(),
  checkins: z.number().int().nonnegative(),
  events: z.number().int().nonnegative(),
})
const manifestSchema = z.strictObject({
  kind: z.literal('whale-pet-backup'),
  formatVersion: z.union([z.literal(1), z.literal(2)]),
  backupId: z.uuid(),
  createdAt: z.number().int().nonnegative(),
  appVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  ipcVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  tasksVersion: z.literal(4),
  files: z
    .array(
      z.strictObject({
        path: z.enum(fileNames),
        bytes: z.number().int().nonnegative(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        generated: z.boolean(),
      }),
    )
    .min(3)
    .max(5),
  counts: countsSchema,
  warnings: z.array(z.string().max(500)).max(4),
})
type Manifest = z.infer<typeof manifestSchema>
interface Snapshot {
  manifest: Manifest
  files: Map<FileName, Buffer>
}

export interface DataBackupOptions {
  taskData: TaskDataIsolationResult
  focusRoot?: string
  userData: string
  approvedRoot?: string
  appVersion: string
  getTasks: () => TasksFileV4
  getSettings: () => Settings
  getSettingsError: () => Error | null
}

function sha(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}
function json(data: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(data, null, 2)}\n`)
}
function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}
function contained(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..') && !isAbsolute(path))
}
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b)
}
function checkedPath(path: string, directory: boolean): string {
  if (!isAbsolute(path)) throw new Error('需要绝对目录路径')
  if (process.platform === 'win32' && path.startsWith('\\\\'))
    throw new Error('请选择本机目录，备份不使用网络路径')
  const resolved = resolve(path)
  const stat = lstatSync(resolved)
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    (!directory && stat.nlink !== 1)
  )
    throw new Error('备份路径必须是普通目录或独占普通文件')
  const actual = realpathSync.native(resolved)
  if (process.platform === 'win32' && actual.startsWith('\\\\'))
    throw new Error('请选择本机目录，备份不使用网络路径')
  if (!samePath(resolved, actual)) throw new Error('备份路径不可经过链接或联接点')
  return actual
}

function read(path: string, optional = false): Buffer | null {
  try {
    return readFileSync(checkedPath(path, false))
  } catch (error) {
    if (optional && missing(error)) return null
    throw error
  }
}

function taskCounts(bytes: Buffer): z.infer<typeof countsSchema> {
  const result = parseTasksFileV4(bytes.toString('utf8'))
  if (!result.ok || !result.data) throw new Error('备份中的 v4 任务数据损坏或版本不支持')
  const data = result.data
  return {
    tasks: data.tasks.length,
    projects: data.projects.length,
    habits: data.habits.length,
    checkins: data.habitCheckins.length,
    events: data.taskEvents.length,
  }
}

function validateFiles(files: Map<FileName, Buffer>): z.infer<typeof countsSchema> {
  const tasks = files.get(TASKS),
    marker = files.get(MARKER),
    settings = files.get(SETTINGS)
  const focus = files.get(FOCUS_FILE)
  if (focus) focusFileSchema.parse(JSON.parse(focus.toString('utf8')))
  if (!tasks || !marker || !settings) throw new Error('备份缺少必需文件')
  const expected = z.strictObject({
    kind: z.literal('whale-pet-isolated-data'),
    schemaVersion: z.literal(1),
    tasksVersion: z.literal(4),
  })
  expected.parse(JSON.parse(marker.toString('utf8')))
  if (!parseSettingsFile(settings.toString('utf8')).ok)
    throw new Error('备份中的设置文件损坏或版本不支持')
  const placement = files.get(PLACEMENT)
  if (placement && !isWindowPlacement(JSON.parse(placement.toString('utf8'))))
    throw new Error('备份中的窗口位置无效')
  return taskCounts(tasks)
}

function summary(directory: string, manifest: Manifest): BackupSummary {
  return {
    directory,
    appVersion: manifest.appVersion,
    createdAt: manifest.createdAt,
    bytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0),
    ...manifest.counts,
    warnings: manifest.warnings,
  }
}

export function createDataBackup(options: DataBackupOptions) {
  const targetDirectory = (path: string): string => {
    const target = checkedPath(path, true)
    if (options.approvedRoot && !contained(checkedPath(options.approvedRoot, true), target))
      throw new Error('测试备份仅允许在批准隔离目录内操作')
    if (
      contained(resolve(options.userData), target) ||
      contained(resolve(options.taskData.root), target)
    )
      throw new Error('请选择当前数据目录之外的目录')
    return target
  }

  const capture = (): Snapshot => {
    // A synchronous read of committed files keeps the single-writer snapshot coherent.
    if (options.getSettingsError()) throw new Error('设置文件受保护，无法创建有效备份')
    const gate = assertTaskDataIsolation({
      requestedRoot: options.taskData.root,
      approvedRoot: dirname(options.taskData.root),
    })
    const files = new Map<FileName, Buffer>()
    const generated = new Set<FileName>()
    const warnings: string[] = []
    const tasks = read(gate.filePath, true)
    if (!tasks) generated.add(TASKS)
    files.set(TASKS, tasks ?? json(options.getTasks()))
    const marker = read(gate.markerPath)
    if (!marker) throw new Error('任务标记缺失')
    files.set(MARKER, marker)
    const focus = read(join(options.focusRoot ?? options.userData, FOCUS_FILE), true)
    if (focus) files.set(FOCUS_FILE, focus)
    const settings = read(join(options.userData, SETTINGS), true)
    if (!settings) generated.add(SETTINGS)
    files.set(
      SETTINGS,
      settings ?? json({ version: SETTINGS_FILE_VERSION, ...options.getSettings() }),
    )
    try {
      const placement = read(join(options.userData, PLACEMENT), true)
      if (placement && isWindowPlacement(JSON.parse(placement.toString('utf8'))))
        files.set(PLACEMENT, placement)
      else warnings.push('窗口位置缺失或无效，恢复时使用默认位置。')
    } catch {
      warnings.push('窗口位置无法读取，恢复时使用默认位置。')
    }
    const counts = validateFiles(files)
    const manifest = manifestSchema.parse({
      kind: 'whale-pet-backup',
      formatVersion: files.has(FOCUS_FILE) ? 2 : 1,
      backupId: randomUUID(),
      createdAt: Date.now(),
      appVersion: options.appVersion,
      ipcVersion: IPC_VERSION,
      tasksVersion: 4,
      files: [...files].map(([path, bytes]) => ({
        path,
        bytes: bytes.length,
        sha256: sha(bytes),
        generated: generated.has(path),
      })),
      counts,
      warnings,
    })
    return { manifest, files }
  }

  const publish = async (
    parent: string,
    snapshot: Snapshot,
    restore: boolean,
  ): Promise<BackupSummary> => {
    const prefix = restore ? 'whale-pet-restored' : 'whale-pet-backup'
    const destination = join(
      parent,
      `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`,
    )
    const temporary = await mkdtemp(join(parent, '.whale-pet-partial-'))
    try {
      const dataRoot = restore ? join(temporary, 'data') : temporary
      await mkdir(join(dataRoot, 'tasks-v4'), { recursive: true })
      for (const [name, bytes] of snapshot.files) {
        const path = join(dataRoot, name)
        await writeFile(path, bytes, { flag: 'wx' })
        if (!(await readFile(path)).equals(bytes)) throw new Error('备份读回校验失败')
      }
      if (!restore) {
        const manifest = json(snapshot.manifest)
        await writeFile(join(temporary, MANIFEST), manifest, { flag: 'wx' })
        if (!(await readFile(join(temporary, MANIFEST))).equals(manifest))
          throw new Error('备份清单校验失败')
      }
      checkedPath(parent, true)
      await rename(temporary, destination)
      return summary(destination, snapshot.manifest)
    } catch (error) {
      // Only this operation's exclusive staging directory is removed.
      try {
        const stage = checkedPath(temporary, true)
        if (contained(parent, stage) && !samePath(parent, stage))
          await rm(stage, { recursive: true, force: true })
      } catch {
        /* Preserve a staging path which has vanished or cannot be safely resolved. */
      }
      throw error
    }
  }

  return {
    async create(parent: string): Promise<BackupSummary> {
      return publish(targetDirectory(parent), capture(), false)
    },
    inspect(directory: string): { summary: BackupSummary; snapshot: Snapshot } {
      const root = targetDirectory(directory)
      if (root.split(/[\\/]/).at(-1)?.startsWith('.whale-pet-partial-'))
        throw new Error('备份尚未完成')
      const raw = read(join(root, MANIFEST))
      if (!raw) throw new Error('缺少备份清单')
      const manifest = manifestSchema.parse(JSON.parse(raw.toString('utf8')))
      checkedPath(join(root, 'tasks-v4'), true)
      const files = new Map<FileName, Buffer>()
      for (const entry of manifest.files) {
        if (files.has(entry.path)) throw new Error('备份文件重复')
        const bytes = read(join(root, entry.path))
        if (!bytes || bytes.length !== entry.bytes || sha(bytes) !== entry.sha256)
          throw new Error('备份文件哈希或长度不匹配')
        files.set(entry.path, bytes)
      }
      if ((manifest.formatVersion === 2) !== files.has(FOCUS_FILE))
        throw Error('专注记录与备份版本不一致')
      if (JSON.stringify(validateFiles(files)) !== JSON.stringify(manifest.counts))
        throw new Error('备份数据计数不匹配')
      return { summary: summary(root, manifest), snapshot: { manifest, files } }
    },
    async restore(parent: string, source: string, snapshot: Snapshot): Promise<BackupSummary> {
      const root = targetDirectory(parent)
      if (contained(source, root)) throw new Error('恢复目录不能位于源备份内部')
      validateFiles(snapshot.files)
      return publish(root, snapshot, true)
    },
  }
}

export type DataBackup = ReturnType<typeof createDataBackup>
