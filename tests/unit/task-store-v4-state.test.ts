/** 0.5.0 B3 今日成员、创建幂等与删除恢复状态机 */
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { dayKeyOf } from '../../src/shared/rules'
import type { TaskCreateV4Input } from '../../src/shared/types'
import { createTaskStoreV4, type TaskStoreV4 } from '../../src/main/services/task-store-v4'

const roots: string[] = []

function at(day: number, hour: number, minute = 0, second = 0): number {
  return new Date(2026, 10, day, hour, minute, second, 0).getTime()
}

function openStore(now = at(5, 9)): { store: TaskStoreV4; filePath: string } {
  const root = mkdtempSync(join(tmpdir(), 'whale-pet-v4-state-'))
  roots.push(root)
  const filePath = join(root, 'tasks.json')
  let sequence = 0
  return {
    filePath,
    store: createTaskStoreV4({
      filePath,
      now: () => now,
      id: () => `generated-${String(++sequence)}`,
    }),
  }
}

function input(overrides: Partial<TaskCreateV4Input> = {}): TaskCreateV4Input {
  return {
    clientRequestId: 'request-00000001',
    addToToday: false,
    title: 'B3 任务',
    category: 'study',
    ...overrides,
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('TaskStoreV4 B3', () => {
  it('全部创建只写 created；今日创建原子写 created+planned', () => {
    const { store } = openStore()
    const all = store.create(input(), at(5, 9))
    const today = store.create(
      input({ clientRequestId: 'request-00000002', title: '今日任务', addToToday: true }),
      at(5, 10),
    )

    expect(all).toMatchObject({ todaySelectedAt: null, todayMemberDayKey: null })
    expect(today).toMatchObject({
      todaySelectedAt: at(5, 10),
      todayMemberDayKey: '2026-11-05',
    })
    expect(store.getData().taskEvents.map((event) => event.kind)).toEqual([
      'created',
      'created',
      'planned',
    ])
  })

  it('创建写失败无半任务/半事件，清除阻塞后可用同一请求重试', () => {
    const { store, filePath } = openStore()
    const tmpPath = `${filePath}.tmp`
    writeFileSync(tmpPath, 'blocker', 'utf8')

    expect(() => store.create(input({ addToToday: true }), at(5, 9))).toThrow(
      'TASKS_V4_SAVE_FAILED',
    )
    expect(store.getData()).toMatchObject({ tasks: [], taskEvents: [] })
    expect(existsSync(filePath)).toBe(false)
    expect(() => unlinkSync(tmpPath)).not.toThrow()

    const retried = store.create(input({ addToToday: true }), at(5, 9))
    expect(retried.todaySelectedAt).toBe(at(5, 9))
    expect(store.getData()).toMatchObject({
      tasks: [{ id: retried.id }],
      taskEvents: [{ kind: 'created' }, { kind: 'planned' }],
    })
  })

  it('创建请求同内容跨重启幂等；同 ID 不同内容拒绝', () => {
    const { store, filePath } = openStore()
    const createInput = input({ addToToday: true })
    const created = store.create(createInput, at(5, 9))
    expect(store.create(createInput, at(5, 9, 1))).toEqual(created)
    expect(store.getData().taskEvents).toHaveLength(2)

    const reopened = createTaskStoreV4({ filePath, id: () => 'unused-id' })
    expect(reopened.create(createInput, at(6, 9))).toEqual(created)
    expect(reopened.getData().taskEvents).toHaveLength(2)
    expect(() => reopened.create({ ...createInput, title: '冲突标题' }, at(6, 9))).toThrow(
      'TASK_CREATE_REQUEST_CONFLICT',
    )
  })

  it('请求对应任务已删除时不重建；同进程恢复后再次重试返回原任务', () => {
    const { store } = openStore()
    const createInput = input()
    const created = store.create(createInput, at(5, 9))
    store.remove(created.id, at(5, 9, 0, 10))
    expect(() => store.create(createInput, at(5, 9, 0, 11))).toThrow('TASK_CREATE_ALREADY_DELETED')

    const restored = store.restore(created.id, at(5, 9, 0, 20))
    expect(restored.id).toBe(created.id)
    expect(store.create(createInput, at(5, 9, 0, 21))).toEqual(restored)
  })

  it('截止、过期和紧急不自动加入今日', () => {
    const { store } = openStore()
    const task = store.create(
      input({ importance: 'urgent', dueAt: at(4, 9), addToToday: false }),
      at(5, 9),
    )
    expect(task).toMatchObject({ todaySelectedAt: null, todayMemberDayKey: null })
    expect(store.getTodayTasks(at(5, 9))).toEqual([])
    expect(store.getData().taskEvents.map((event) => event.kind)).toEqual(['created'])
  })

  it('活动今日任务跨 04:00 延续同一 ID且不追加 planned；完成后只留完成日成员', () => {
    const { store } = openStore()
    const beforeBoundary = at(5, 3, 59, 50)
    const afterBoundary = at(5, 4, 0, 10)
    expect(dayKeyOf(beforeBoundary)).toBe('2026-11-04')
    expect(dayKeyOf(afterBoundary)).toBe('2026-11-05')

    const created = store.create(input({ addToToday: true }), beforeBoundary)
    const eventCount = store.getData().taskEvents.length
    const continued = store.setToday({ id: created.id, selected: true }, afterBoundary)
    expect(continued.id).toBe(created.id)
    expect(continued.todaySelectedAt).toBe(beforeBoundary)
    expect(store.getData().taskEvents).toHaveLength(eventCount)
    expect(store.getTodayTasks(afterBoundary).map((task) => task.id)).toEqual([created.id])

    const done = store.setDone({ id: created.id, done: true }, afterBoundary)
    expect(done).toMatchObject({
      status: 'done',
      todaySelectedAt: null,
      todayMemberDayKey: '2026-11-05',
    })
    expect(store.getJournalDay({ dayKey: '2026-11-05' }, afterBoundary)).toMatchObject({
      plannedCount: 1,
      completedCount: 1,
    })
    expect(store.getTodayTasks(afterBoundary).map((task) => task.id)).toEqual([created.id])
    expect(store.getTodayTasks(at(6, 9))).toEqual([])
  })

  it('当日完成可取消并继续；移出后完成再取消不会偷偷回今日', () => {
    const { store } = openStore()
    const created = store.create(input({ addToToday: true }), at(5, 9))
    const done = store.setDone({ id: created.id, done: true }, at(5, 10))
    const reopened = store.setDone({ id: created.id, done: false }, at(5, 11))
    expect(done.todayMemberDayKey).toBe('2026-11-05')
    expect(reopened).toMatchObject({
      status: 'todo',
      todaySelectedAt: at(5, 11),
      todayMemberDayKey: '2026-11-05',
    })

    store.setToday({ id: created.id, selected: false }, at(5, 12))
    store.setDone({ id: created.id, done: true }, at(5, 13))
    const reopenedOutside = store.setDone({ id: created.id, done: false }, at(5, 14))
    expect(reopenedOutside).toMatchObject({
      todaySelectedAt: null,
      todayMemberDayKey: null,
    })
  })

  it('done 可手动加入当日但不延续；跨日后自然不属于今日', () => {
    const { store } = openStore()
    const created = store.create(input(), at(5, 9))
    store.setDone({ id: created.id, done: true }, at(5, 10))
    const selected = store.setToday({ id: created.id, selected: true }, at(5, 11))
    expect(selected).toMatchObject({
      todaySelectedAt: null,
      todayMemberDayKey: '2026-11-05',
    })

    const nextDay = store.setToday({ id: created.id, selected: false }, at(6, 9))
    expect(nextDay.todayMemberDayKey).toBe('2026-11-05')
    expect(store.setToday({ id: created.id, selected: true }, at(6, 10))).toMatchObject({
      todaySelectedAt: null,
      todayMemberDayKey: '2026-11-06',
    })
  })

  it('搁置结束今日延续；恢复只回全部且幂等不追加重复事件', () => {
    const { store } = openStore()
    const created = store.create(input({ addToToday: true }), at(5, 9))
    const deferred = store.setArchived(created.id, true, at(5, 10))
    expect(deferred).toMatchObject({
      archivedAt: at(5, 10),
      todaySelectedAt: null,
      todayMemberDayKey: null,
    })
    expect(() => store.setToday({ id: created.id, selected: true }, at(5, 11))).toThrow(
      'TASK_NOT_ACTIVE',
    )

    const resumed = store.setArchived(created.id, false, at(5, 12))
    const count = store.getData().taskEvents.length
    expect(resumed).toMatchObject({
      archivedAt: null,
      todaySelectedAt: null,
      todayMemberDayKey: null,
    })
    expect(store.setArchived(created.id, false, at(5, 13))).toEqual(resumed)
    expect(store.getData().taskEvents).toHaveLength(count)
    expect(store.getData().taskEvents.map((event) => event.kind)).toContain('deferred')
    expect(store.getData().taskEvents.map((event) => event.kind)).toContain('resumed')
  })

  it('同业务日撤销删除恢复成员；跨 04:00 虽在 30 秒内也只回全部', () => {
    const sameDay = openStore().store
    const first = sameDay.create(input({ addToToday: true }), at(5, 9))
    sameDay.remove(first.id, at(5, 9, 0, 10))
    expect(sameDay.restore(first.id, at(5, 9, 0, 20))).toMatchObject({
      todaySelectedAt: at(5, 9),
      todayMemberDayKey: '2026-11-05',
    })

    const crossBoundary = openStore().store
    const created = crossBoundary.create(input({ addToToday: true }), at(5, 3, 59, 40))
    crossBoundary.remove(created.id, at(5, 3, 59, 50))
    const restored = crossBoundary.restore(created.id, at(5, 4, 0, 10))
    expect(restored).toMatchObject({ todaySelectedAt: null, todayMemberDayKey: null })
    expect(crossBoundary.getData().taskEvents.at(-1)).toMatchObject({
      kind: 'restored',
      planning: false,
      todayMemberDayKey: null,
    })
  })

  it('撤销写失败保留缓存供重试；成功后重复恢复不追加事件', () => {
    const { store, filePath } = openStore()
    const created = store.create(input({ addToToday: true }), at(5, 9))
    store.remove(created.id, at(5, 9, 0, 10))
    const tmpPath = `${filePath}.tmp`
    writeFileSync(tmpPath, 'blocker', 'utf8')

    expect(() => store.restore(created.id, at(5, 9, 0, 20))).toThrow('TASKS_V4_SAVE_FAILED')
    expect(store.getData().tasks).toHaveLength(0)
    unlinkSync(tmpPath)
    expect(store.restore(created.id, at(5, 9, 0, 21)).id).toBe(created.id)
    const eventCount = store.getData().taskEvents.length
    expect(() => store.restore(created.id, at(5, 9, 0, 22))).toThrow('TASK_RESTORE_EXPIRED')
    expect(store.getData().taskEvents).toHaveLength(eventCount)
  })

  it('撤销缓存不跨进程，超过 30 秒也失效', () => {
    const { store, filePath } = openStore()
    const createInput = input()
    const created = store.create(createInput, at(5, 9))
    store.remove(created.id, at(5, 9, 0, 10))
    expect(() => store.restore(created.id, at(5, 9, 0, 41))).toThrow('TASK_RESTORE_EXPIRED')

    const restarted = createTaskStoreV4({ filePath })
    expect(() => restarted.restore(created.id, at(5, 9, 0, 20))).toThrow('TASK_RESTORE_EXPIRED')
    expect(() => restarted.create(createInput, at(5, 9, 0, 20))).toThrow(
      'TASK_CREATE_ALREADY_DELETED',
    )
  })

  it('完成→移出→重加→删除→撤销→重启后的成员证据可复读', () => {
    const { store, filePath } = openStore()
    const created = store.create(input({ addToToday: true }), at(5, 9))
    store.setDone({ id: created.id, done: true }, at(5, 10))
    store.setToday({ id: created.id, selected: false }, at(5, 11))
    store.setToday({ id: created.id, selected: true }, at(5, 12))
    store.remove(created.id, at(5, 13))
    const restored = store.restore(created.id, at(5, 13, 0, 10))
    expect(restored).toMatchObject({
      status: 'done',
      todaySelectedAt: null,
      todayMemberDayKey: '2026-11-05',
    })

    const restarted = createTaskStoreV4({ filePath })
    expect(restarted.getData().tasks[0]).toMatchObject({
      id: created.id,
      todayMemberDayKey: '2026-11-05',
    })
    expect(restarted.getData().taskEvents.map((event) => event.kind)).toEqual([
      'created',
      'planned',
      'completed',
      'unplanned',
      'planned',
      'deleted',
      'restored',
    ])
  })
})
