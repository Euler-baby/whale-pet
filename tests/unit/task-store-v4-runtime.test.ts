/** 0.5.0 B4 运行时接口、分类编辑、项目/打卡兼容与日志终态 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { IPC, IPC_INPUT_SCHEMAS } from '../../src/shared/ipc'
import { IPC_VERSION } from '../../src/shared/ipc-version'
import type { TaskCreateV4Input } from '../../src/shared/types'
import { createTaskStoreV4, type TaskStoreV4 } from '../../src/main/services/task-store-v4'

const roots: string[] = []
const NOW = new Date(2026, 10, 5, 10, 0, 0, 0).getTime()

function openStore(): { store: TaskStoreV4; filePath: string } {
  const root = mkdtempSync(join(tmpdir(), 'whale-pet-v4-runtime-'))
  roots.push(root)
  let sequence = 0
  const filePath = join(root, 'tasks.json')
  return {
    filePath,
    store: createTaskStoreV4({
      filePath,
      now: () => NOW,
      id: () => `runtime-${String(++sequence)}`,
    }),
  }
}

function createInput(
  request: string,
  overrides: Partial<TaskCreateV4Input> = {},
): TaskCreateV4Input {
  return {
    clientRequestId: request,
    addToToday: false,
    title: 'B4 任务',
    category: 'life',
    ...overrides,
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('TaskStoreV4 B4 runtime', () => {
  it('普通任务可修改三分类并追加 updated；项目任务拒绝分类修改', () => {
    const { store } = openStore()
    const task = store.create(createInput('request-b4-0001'))
    expect(store.update({ id: task.id, patch: { category: 'study' } })).toMatchObject({
      category: 'study',
    })
    expect(store.getData().taskEvents.map((event) => event.kind)).toEqual(['created', 'updated'])

    const project = store.createProject({ name: '锁定项目' })
    const projectTask = store.create(
      createInput('request-b4-0002', { category: null, projectId: project.id }),
    )
    expect(() => store.update({ id: projectTask.id, patch: { category: 'sport' } })).toThrow(
      'PROJECT_TASK_CATEGORY_LOCKED',
    )
  })

  it('列表与统计采用手动今日语义，过期任务不会自动进入今日', () => {
    const { store } = openStore()
    store.create(createInput('request-b4-0003', { title: '过期', dueAt: NOW - 1 }))
    store.create(createInput('request-b4-0004', { title: '今日', addToToday: true }))
    const today = store.getSnapshot({ scope: 'today', view: 'active', category: null }, NOW)
    expect(today.tasks.map((task) => task.title)).toEqual(['今日'])
    expect(today.stats).toMatchObject({ todayTotal: 1, todayDone: 0, overdue: 1, totalTodo: 2 })
    expect(today.viewCounts).toMatchObject({
      todayTotal: 1,
      todayDone: 0,
      deferredCount: 0,
    })
  })

  it('项目改名与受影响任务 updated 快照原子提交，历史 created 快照不改写', () => {
    const { store, filePath } = openStore()
    const project = store.createProject({ name: '旧项目' })
    const task = store.create(
      createInput('request-b4-0005', { category: null, projectId: project.id }),
    )
    store.updateProject({ id: project.id, patch: { name: '新项目' } })

    const events = store.getData().taskEvents.filter((event) => event.taskId === task.id)
    expect(events.map((event) => [event.kind, event.snapshot.projectName])).toEqual([
      ['created', '旧项目'],
      ['updated', '新项目'],
    ])
    const reopened = createTaskStoreV4({ filePath })
    expect(reopened.getProjects()[0]?.name).toBe('新项目')
  })

  it('既有项目 CRUD、提醒消费与独立打卡继续共用一次 v4 原子文件', () => {
    const { store, filePath } = openStore()
    const task = store.create(
      createInput('request-b4-0006', { dueAt: NOW + 60_000, reminderLeadMinOverride: 5 }),
    )
    expect(store.consumeReminder({ id: task.id, phase: 'soon', at: NOW })).toMatchObject({
      remindedAt: NOW,
      reminderState: { soonConsumedAt: NOW },
    })
    const habit = store.createHabit({
      name: '喝水',
      schedule: { frequency: 'daily', deadlineWeekday: null },
    })
    const checked = store.checkinHabit({
      habitId: habit.habit.id,
      cycleKey: habit.habit.currentCycle.key,
    })
    expect(checked.isNew).toBe(true)
    expect(store.listHabitHistory({ habitId: habit.habit.id }).records).toHaveLength(1)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      version: 4,
      tasks: [{ id: task.id }],
      habits: [{ id: habit.habit.id }],
      habitCheckins: [{ habitId: habit.habit.id }],
    })
  })

  it('日志归档仅接受已完成或逾期任务，终态不可修改且允许删除原项目', () => {
    const { store, filePath } = openStore()
    const project = store.createProject({ name: '可归档项目' })
    const active = store.create(
      createInput('request-b4-0007', { category: null, projectId: project.id }),
    )
    expect(() => store.log(active.id)).toThrow('TASK_LOG_INELIGIBLE')
    store.setDone({ id: active.id, done: true })
    const logged = store.log(active.id)
    expect(logged).toMatchObject({ loggedAt: NOW, loggedProjectName: '可归档项目' })
    expect(store.getTasks()).toEqual([])
    expect(() => store.update({ id: active.id, patch: { title: '不能改' } })).toThrow(
      'TASK_LOGGED_TERMINAL',
    )
    expect(() => store.removeProject(project.id)).not.toThrow()
    expect(() => createTaskStoreV4({ filePath }).getData()).not.toThrow()
  })

  it('逾期未完成可归档但不计完成，搁置任务拒绝且重复归档不追加事件', () => {
    const { store } = openStore()
    const overdue = store.create(
      createInput('request-b6-0001', { title: '逾期未完成', dueAt: NOW - 1, addToToday: true }),
    )
    const logged = store.log(overdue.id)
    expect(logged).toMatchObject({ status: 'todo', loggedAt: NOW, todaySelectedAt: null })
    expect(store.getStats(NOW)).toMatchObject({ totalTodo: 0, todayDone: 0, overdue: 0 })
    expect(store.log(overdue.id)).toEqual(logged)
    expect(
      store
        .getData()
        .taskEvents.filter((event) => event.taskId === overdue.id && event.kind === 'logged'),
    ).toHaveLength(1)

    const deferred = store.create(
      createInput('request-b6-0002', { title: '已搁置逾期', dueAt: NOW - 1 }),
    )
    store.setArchived(deferred.id, true)
    expect(() => store.log(deferred.id)).toThrow('TASK_NOT_ACTIVE')
  })

  it('只读日志终态拒绝全部任务写操作且项目名快照不受项目删除影响', () => {
    const { store } = openStore()
    const project = store.createProject({ name: '可删除原项目' })
    const task = store.create(
      createInput('request-b6-0003', { category: null, projectId: project.id, dueAt: NOW - 1 }),
    )
    const logged = store.log(task.id)
    expect(() => store.update({ id: task.id, patch: { title: '不能改' } })).toThrow(
      'TASK_LOGGED_TERMINAL',
    )
    expect(() => store.setToday({ id: task.id, selected: true })).toThrow('TASK_LOGGED_TERMINAL')
    expect(() => store.setDone({ id: task.id, done: true })).toThrow('TASK_LOGGED_TERMINAL')
    expect(() => store.setArchived(task.id, true)).toThrow('TASK_LOGGED_TERMINAL')
    expect(() => store.remove(task.id)).toThrow('TASK_LOGGED_TERMINAL')
    // restore 只接受当前进程的删除墓碑；只读日志任务从未生成墓碑，因此同样不可恢复。
    expect(() => store.restore(task.id)).toThrow('TASK_RESTORE_EXPIRED')
    store.removeProject(project.id)
    const loggedEvent = store
      .getData()
      .taskEvents.find((event) => event.taskId === task.id && event.kind === 'logged')
    expect(logged.loggedProjectName).toBe('可删除原项目')
    expect(loggedEvent?.snapshot.projectName).toBe('可删除原项目')
  })
})

describe('0.5.1 project order', () => {
  it('完整排列原子持久化，重启后任务和事件保留；重复或未知 ID 拒绝', () => {
    const { store, filePath } = openStore()
    const first = store.createProject({ name: '甲' })
    const second = store.createProject({ name: '乙' })
    const task = store.create(
      createInput('request-order-0001', { category: null, projectId: first.id }),
    )
    const before = store.getData()
    store.reorderProjects([second.id, first.id])
    const reordered = store.getData()
    expect(reordered).toEqual({ ...before, projects: [second, first] })
    expect(() => store.reorderProjects([first.id, first.id])).toThrow('PROJECT_ORDER_INVALID')
    expect(() => store.reorderProjects([first.id, 'unknown'])).toThrow('PROJECT_NOT_FOUND')
    expect(store.getData()).toEqual(reordered)
    const reopened = createTaskStoreV4({ filePath, now: () => NOW })
    expect(reopened.getProjects()).toEqual([second, first])
    expect(reopened.getTasks()).toContainEqual(task)
    expect(reopened.getData().taskEvents).toEqual(before.taskEvents)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({ version: 4 })
  })
})

describe('IPC 3.3 contract', () => {
  it('暴露 51 invoke + 1 event，创建必填幂等键与今日选择', () => {
    expect(IPC_VERSION).toBe('3.3.0')
    expect(Object.values(IPC)).toHaveLength(52)
    expect(() => IPC_INPUT_SCHEMAS[IPC.tasksCreate].parse({ title: '缺字段' })).toThrow()
    expect(
      IPC_INPUT_SCHEMAS[IPC.tasksCreate].parse({
        title: '有效',
        clientRequestId: 'request-valid-0001',
        addToToday: true,
      }),
    ).toMatchObject({ clientRequestId: 'request-valid-0001', addToToday: true })
  })
})
