import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFile, rename } from 'node:fs/promises'

import { createDataBackup } from '../../src/main/services/data-backup'
import { createSettingsStore } from '../../src/main/services/settings-store'
import {
  assertTaskDataIsolation,
  TASK_DATA_ISOLATION_MARKER,
} from '../../src/main/services/task-data-isolation'
import { createTaskStoreV4 } from '../../src/main/services/task-store-v4'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename) }
})

const roots: string[] = []
const now = new Date(2026, 11, 23, 12).getTime()
const marker = { kind: 'whale-pet-isolated-data', schemaVersion: 1, tasksVersion: 4 }
const settingsName = 'settings.json'
const tasksName = 'tasks-v4/tasks.json'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'whale-backup-'))
  roots.push(root)
  const userData = join(root, 'active')
  const taskRoot = join(userData, 'tasks-v4')
  const output = join(root, 'output')
  mkdirSync(taskRoot, { recursive: true })
  mkdirSync(output)
  writeFileSync(join(taskRoot, TASK_DATA_ISOLATION_MARKER), JSON.stringify(marker))
  writeFileSync(join(userData, 'tasks.json'), 'legacy-sentinel')
  const taskData = assertTaskDataIsolation({ requestedRoot: taskRoot, approvedRoot: root })
  const store = createTaskStoreV4({ filePath: taskData.filePath, now: () => now })
  const settings = createSettingsStore(join(userData, settingsName))
  const backup = createDataBackup({
    taskData,
    userData,
    approvedRoot: root,
    appVersion: '0.5.2',
    getTasks: () => store.getData(),
    getSettings: () => settings.get(),
    getSettingsError: () => settings.getLoadError(),
  })
  return { root, userData, output, taskData, store, settings, backup }
}

afterEach(() => {
  vi.mocked(writeFile).mockReset()
  vi.mocked(rename).mockReset()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

import { createFocusTimer } from '../../src/main/services/focus-timer'
import { createFocusStore } from '../../src/main/services/focus-store'
import { targetOf } from '../../src/shared/focus'

describe('data backup and restore to independent folder', () => {
  it('旧备份恢复为空闲，新备份保留运行记录且在独立目录暂停恢复', async () => {
    const h = fixture()
    const legacy = await h.backup.create(h.output)
    const old = h.backup.inspect(legacy.directory)
    const restore = await h.backup.restore(h.output, legacy.directory, old.snapshot)
    expect(createFocusStore(join(restore.directory, 'data')).read()).toBeNull()
    const timer = createFocusTimer(createFocusStore(h.userData), vi.fn(), () => 0)
    timer.command('start', targetOf(timer.snapshot()))
    const created = await h.backup.create(h.output)
    const check = h.backup.inspect(created.directory)
    const restored = await h.backup.restore(h.output, created.directory, check.snapshot)
    const recovered = createFocusTimer(createFocusStore(join(restored.directory, 'data')), vi.fn())
    expect(recovered.snapshot()).toMatchObject({
      phase: 'paused-focus',
      remainingMs: 1500000,
      interrupted: true,
    })
    expect(createFocusStore(h.userData).read()?.phase).toBe('focusing')
    writeFileSync(join(created.directory, 'focus.json'), '{}')
    expect(() => h.backup.inspect(created.directory)).toThrow()
    writeFileSync(join(h.userData, 'focus.json'), '{}')
    await expect(h.backup.create(h.output)).rejects.toThrow()
  })

  it('copies committed bytes including events and unknown settings; separately restores and opens data', async () => {
    const h = fixture()
    const first = h.store.createProject({ name: '项目甲' })
    const second = h.store.createProject({ name: '项目乙' })
    h.store.reorderProjects([second.id, first.id])
    const task = h.store.create(
      {
        title: '学习任务',
        category: 'study',
        clientRequestId: 'backup-request-1',
        addToToday: true,
      },
      now,
    )
    h.store.setDone({ id: task.id, done: true }, now)
    const habit = h.store.createHabit(
      { name: '复盘', schedule: { frequency: 'daily', deadlineWeekday: null } },
      now,
    )
    h.store.checkinHabit({ habitId: habit.habit.id, cycleKey: habit.habit.currentCycle.key }, now)
    h.settings.update({ hudScope: 'today', muted: true })
    const settingsFile = join(h.userData, settingsName)
    const settingsPayload = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<
      string,
      unknown
    >
    writeFileSync(settingsFile, JSON.stringify({ ...settingsPayload, extension: 'preserved' }))
    const sourceTasks = readFileSync(h.taskData.filePath)
    const sourceSettings = readFileSync(settingsFile)
    const created = await h.backup.create(h.output)
    expect(created).toMatchObject({ tasks: 1, projects: 2, habits: 1, checkins: 1 })
    expect(readFileSync(join(created.directory, tasksName))).toEqual(sourceTasks)
    expect(readFileSync(join(created.directory, settingsName))).toEqual(sourceSettings)
    expect(readdirSync(created.directory)).not.toContain('tasks.json')
    const checked = h.backup.inspect(created.directory)
    const restored = await h.backup.restore(h.output, created.directory, checked.snapshot)
    const data = join(restored.directory, 'data')
    expect(readFileSync(join(data, tasksName))).toEqual(sourceTasks)
    expect(readFileSync(join(data, settingsName))).toEqual(sourceSettings)
    const gate = assertTaskDataIsolation({
      requestedRoot: join(data, 'tasks-v4'),
      approvedRoot: data,
    })
    expect(createTaskStoreV4({ filePath: gate.filePath, now: () => now }).getData()).toEqual(
      h.store.getData(),
    )
    expect(createSettingsStore(join(data, settingsName)).get().hudScope).toBe('today')
    expect(readFileSync(h.taskData.filePath)).toEqual(sourceTasks)
    expect(readFileSync(settingsFile)).toEqual(sourceSettings)
    expect(readFileSync(join(h.userData, 'tasks.json'), 'utf8')).toBe('legacy-sentinel')
  })

  it('generates valid empty files while leaving absent source files absent', async () => {
    const h = fixture()
    const created = await h.backup.create(h.output)
    expect(created).toMatchObject({ tasks: 0, projects: 0, habits: 0, checkins: 0, events: 0 })
    expect(created.warnings).toHaveLength(1)
    expect(() => readFileSync(h.taskData.filePath)).toThrow()
    expect(() => readFileSync(join(h.userData, settingsName))).toThrow()
    const manifest = JSON.parse(readFileSync(join(created.directory, 'manifest.json'), 'utf8')) as {
      files: { path: string; generated: boolean }[]
    }
    expect(manifest.files.filter((file) => file.generated).map((file) => file.path)).toEqual([
      tasksName,
      settingsName,
    ])
    expect(h.backup.inspect(created.directory).summary.tasks).toBe(0)
  })

  it('rejects altered bytes, invalid paths, duplicate entries and counts', async () => {
    const h = fixture()
    const created = await h.backup.create(h.output)
    const manifestPath = join(created.directory, 'manifest.json')
    const initial = readFileSync(manifestPath, 'utf8')
    const data = JSON.parse(initial) as {
      files: { path: string }[]
      counts: { tasks: number }
      tasksVersion: number
    }
    for (const changed of [
      { ...data, tasksVersion: 3 },
      {
        ...data,
        files: data.files.map((file, index) =>
          index === 0 ? { ...file, path: '../tasks.json' } : file,
        ),
      },
      { ...data, files: [...data.files, data.files[0]] },
      { ...data, counts: { ...data.counts, tasks: 999 } },
    ]) {
      writeFileSync(manifestPath, JSON.stringify(changed))
      expect(() => h.backup.inspect(created.directory)).toThrow()
    }
    writeFileSync(manifestPath, initial)
    writeFileSync(join(created.directory, tasksName), '{}')
    expect(() => h.backup.inspect(created.directory)).toThrow(/哈希或长度/)
    expect(readdirSync(h.output)).toHaveLength(1)
  })

  it('protects source and rejects unauthorized, linked and in-source output directories', async () => {
    const h = fixture()
    await expect(h.backup.create(h.userData)).rejects.toThrow(/数据目录之外/)
    await expect(h.backup.create(dirname(h.root))).rejects.toThrow(/批准隔离/)
    if (process.platform === 'win32')
      await expect(h.backup.create('\\\\not-a-real-server\\share')).rejects.toThrow(/本机目录/)
    const linked = join(h.root, 'link')
    symlinkSync(h.output, linked, 'junction')
    await expect(h.backup.create(linked)).rejects.toThrow()
    writeFileSync(h.taskData.filePath, 'broken')
    await expect(h.backup.create(h.output)).rejects.toThrow(/损坏/)
    expect(readFileSync(h.taskData.filePath, 'utf8')).toBe('broken')
    expect(readdirSync(h.output)).toHaveLength(0)
  })

  it('removes incomplete staging on write/rename failure and permits retry; uses verified snapshot bytes', async () => {
    const h = fixture()
    vi.mocked(writeFile).mockRejectedValueOnce(new Error('disk full'))
    await expect(h.backup.create(h.output)).rejects.toThrow('disk full')
    expect(readdirSync(h.output)).toEqual([])
    vi.mocked(rename).mockRejectedValueOnce(new Error('rename failed'))
    await expect(h.backup.create(h.output)).rejects.toThrow('rename failed')
    expect(readdirSync(h.output)).toEqual([])
    const created = await h.backup.create(h.output)
    const inspected = h.backup.inspect(created.directory)
    const original = readFileSync(join(created.directory, tasksName))
    writeFileSync(join(created.directory, tasksName), 'changed after inspection')
    const restored = await h.backup.restore(h.output, created.directory, inspected.snapshot)
    expect(readFileSync(join(restored.directory, 'data', tasksName))).toEqual(original)
  })

  it('captures a complete commit before concurrent task changes', async () => {
    const h = fixture()
    const task = h.store.create(
      {
        title: '已提交',
        category: 'study',
        clientRequestId: 'snapshot-before-1',
        addToToday: false,
      },
      now,
    )
    const before = readFileSync(h.taskData.filePath)
    const operation = h.backup.create(h.output)
    h.store.update({ id: task.id, patch: { title: '后续提交' } }, now)
    const created = await operation
    expect(readFileSync(join(created.directory, tasksName))).toEqual(before)
    expect(readFileSync(h.taskData.filePath)).not.toEqual(before)
  })

  it('copies and validates 1,000 tasks, 10,000 events and 100 projects/habits', async () => {
    const h = fixture()
    const task = h.store.create(
      {
        title: '原始任务',
        category: 'study',
        clientRequestId: 'large-sample-0001',
        addToToday: false,
      },
      now,
    )
    h.store.update({ id: task.id, patch: { title: '当前任务' } }, now)
    h.store.createProject({ name: '项目模板' }, now)
    const habit = h.store.createHabit(
      { name: '习惯模板', schedule: { frequency: 'daily', deadlineWeekday: null } },
      now,
    )
    h.store.checkinHabit({ habitId: habit.habit.id, cycleKey: habit.habit.currentCycle.key }, now)
    const sample = h.store.getData()
    const [created, updated] = sample.taskEvents
    const baseTask = sample.tasks[0],
      project = sample.projects[0],
      baseHabit = sample.habits[0],
      checkin = sample.habitCheckins[0]
    if (!created || !updated || !baseTask || !project || !baseHabit || !checkin)
      throw new Error('测试样本缺失')
    const indices = Array.from({ length: 1000 }, (_, index) => index)
    const hundreds = indices.slice(0, 100)
    const habits = hundreds.map((index) => {
      const id = `habit-${index}`
      return {
        ...baseHabit,
        id,
        name: `习惯${index}`,
        currentCycle: {
          ...baseHabit.currentCycle,
          key: baseHabit.currentCycle.key.replace(baseHabit.id, id),
        },
      }
    })
    h.store.replace({
      ...sample,
      tasks: indices.map((index) => ({ ...baseTask, id: `task-${index}` })),
      taskEvents: indices.flatMap((index) => [
        {
          ...created,
          id: `event-${index}-0`,
          taskId: `task-${index}`,
          clientRequestId: `request-large-${index}`,
        },
        ...Array.from({ length: 9 }, (_, offset) => ({
          ...updated,
          id: `event-${index}-${offset + 1}`,
          taskId: `task-${index}`,
        })),
      ]),
      projects: hundreds.map((index) => ({
        ...project,
        id: `project-${index}`,
        name: `项目${index}`,
      })),
      habits,
      habitCheckins: habits.map((entry, index) => ({
        ...checkin,
        id: `checkin-${index}`,
        habitId: entry.id,
        cycleKey: entry.currentCycle.key,
        cycle: entry.currentCycle,
      })),
    })
    const timings: { captureMs: number; totalMs: number; bytes: number }[] = []
    for (let round = 0; round < 3; round++) {
      const start = performance.now()
      const pending = h.backup.create(h.output)
      const captureMs = performance.now() - start
      const result = await pending
      const totalMs = performance.now() - start
      expect(h.backup.inspect(result.directory).summary).toMatchObject({
        tasks: 1000,
        events: 10000,
        projects: 100,
        habits: 100,
        checkins: 100,
      })
      timings.push({ captureMs, totalMs, bytes: result.bytes })
    }
    console.info('[backup-large-sample]', JSON.stringify(timings))
  })
})
