/** tasks.json v4 严格 parser 单测（0.5.0 B2） */
import { describe, expect, it } from 'vitest'

import { dayKeyEnd, dayKeyStart } from '../../src/shared/rules'
import { createTask } from '../../src/shared/tasks'
import type { TaskEvent, TaskV4 } from '../../src/shared/types'
import { parseTasksFileV4 } from '../../src/main/services/task-store-v4'

const DAY_KEY = '2026-11-05'
const NOW = new Date(2026, 10, 5, 9, 0, 0, 0).getTime()

function task(overrides: Partial<TaskV4> = {}): TaskV4 {
  const base = createTask({ title: '隔离 v4 任务', category: 'study' }, NOW, 'task-1')
  return {
    ...base,
    todayPinnedDayKey: null,
    todaySelectedAt: NOW,
    todayMemberDayKey: DAY_KEY,
    loggedAt: null,
    loggedProjectName: null,
    ...overrides,
  }
}

function createdEvent(value: TaskV4, overrides: Partial<TaskEvent> = {}): TaskEvent {
  return {
    id: 'event-1',
    taskId: value.id,
    kind: 'created',
    at: NOW,
    dayKey: DAY_KEY,
    dayStartAt: dayKeyStart(DAY_KEY),
    dayEndAt: dayKeyEnd(DAY_KEY),
    snapshot: {
      title: value.title,
      category: value.category,
      projectId: value.projectId,
      projectName: null,
      importance: value.importance,
      dueAt: value.dueAt,
      note: value.note,
      status: value.status,
      completedAt: value.completedAt,
      archivedAt: value.archivedAt,
      loggedAt: value.loggedAt,
    },
    planning: value.todaySelectedAt !== null,
    todayMemberDayKey: value.todayMemberDayKey,
    clientRequestId: 'request-0001',
    createRequest: {
      title: value.title,
      category: value.category,
      projectId: value.projectId,
      importance: value.importance,
      dueAt: value.dueAt,
      note: value.note,
      reminderLeadMinOverride: value.reminderLeadMinOverride,
      addToToday: value.todaySelectedAt !== null,
    },
    ...overrides,
  }
}

function file(tasks: TaskV4[] = [], taskEvents: TaskEvent[] = []): Record<string, unknown> {
  return {
    version: 4,
    tasks,
    projects: [],
    habits: [],
    habitCheckins: [],
    taskEvents,
    migration: null,
  }
}

function parse(value: unknown) {
  return parseTasksFileV4(JSON.stringify(value))
}

describe('parseTasksFileV4', () => {
  it('区分缺失、坏 JSON、旧版本，并接受严格空 v4', () => {
    expect(parseTasksFileV4(null)).toMatchObject({ ok: false, reason: 'missing' })
    expect(parseTasksFileV4('{bad')).toMatchObject({ ok: false, reason: 'invalid-json' })
    expect(parse({ ...file(), version: 3 })).toMatchObject({
      ok: false,
      reason: 'unsupported-version',
    })
    expect(parse(file())).toEqual({ data: file(), ok: true, reason: null })
  })

  it('接受带 created 幂等证据的活动任务', () => {
    const value = task()
    const result = parse(file([value], [createdEvent(value)]))
    expect(result.ok).toBe(true)
    expect(result.data?.tasks[0]).toMatchObject({
      todaySelectedAt: NOW,
      todayMemberDayKey: DAY_KEY,
      loggedAt: null,
    })
    expect(result.data?.taskEvents[0]?.createRequest?.addToToday).toBe(true)
  })

  it('拒绝额外顶层字段、非 null migration 和缺失 created 事件', () => {
    expect(parse({ ...file(), extra: true })).toMatchObject({ ok: false, reason: 'invalid-shape' })
    expect(parse({ ...file(), migration: { fromVersion: 3 } })).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })
    expect(parse(file([task()], []))).toMatchObject({ ok: false, reason: 'invalid-shape' })
  })

  it('拒绝活动成员半状态、完成任务持续 planning 和终态残留', () => {
    const missingMember = task({ todayMemberDayKey: null })
    expect(parse(file([missingMember], [createdEvent(missingMember)]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })

    const donePlanning = task({ status: 'done', completedAt: NOW, todaySelectedAt: NOW })
    expect(parse(file([donePlanning], [createdEvent(donePlanning)]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })

    const badLogged = task({ loggedAt: NOW, archivedAt: NOW, todaySelectedAt: null })
    expect(parse(file([badLogged], [createdEvent(badLogged)]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })
  })

  it('活项目任务必须有外键；日志终态允许只保留项目名快照', () => {
    const active = task({
      category: null,
      projectId: 'deleted-project',
    })
    expect(parse(file([active], [createdEvent(active)]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })

    const logged = task({
      category: null,
      projectId: 'deleted-project',
      status: 'done',
      completedAt: NOW,
      todaySelectedAt: null,
      todayMemberDayKey: null,
      loggedAt: NOW,
      loggedProjectName: '已删除项目',
    })
    const created = createdEvent(logged, {
      planning: false,
      todayMemberDayKey: null,
      snapshot: {
        ...createdEvent(logged).snapshot,
        projectName: '已删除项目',
        status: 'todo',
        completedAt: null,
        loggedAt: null,
      },
    })
    const loggedEvent = createdEvent(logged, {
      id: 'event-2',
      kind: 'logged',
      planning: false,
      todayMemberDayKey: null,
      clientRequestId: null,
      createRequest: null,
      snapshot: {
        ...createdEvent(logged).snapshot,
        projectName: '已删除项目',
      },
    })
    expect(parse(file([logged], [created, loggedEvent])).ok).toBe(true)
  })

  it('拒绝 created 缺少/重复幂等键、其他事件夹带创建请求', () => {
    const first = task()
    const second = task({ id: 'task-2' })
    const duplicateRequest = createdEvent(second, {
      id: 'event-2',
      taskId: second.id,
    })
    expect(parse(file([first, second], [createdEvent(first), duplicateRequest]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })

    const updated = createdEvent(first, {
      kind: 'updated',
      clientRequestId: 'request-0001',
    })
    expect(parse(file([first], [updated]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })
  })

  it('拒绝 created 请求/快照不一致，以及现存任务与最后事件状态分叉', () => {
    const value = task()
    const mismatchedCreate = createdEvent(value, {
      createRequest: {
        ...createdEvent(value).createRequest!,
        title: '不同的规范化标题',
      },
    })
    expect(parse(file([value], [mismatchedCreate]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })

    const wrongPlanning = createdEvent(value, {
      planning: false,
      todayMemberDayKey: null,
    })
    expect(parse(file([value], [wrongPlanning]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })

    const staleSnapshot = createdEvent(value, {
      snapshot: { ...createdEvent(value).snapshot, title: '旧标题' },
      createRequest: { ...createdEvent(value).createRequest!, title: '旧标题' },
    })
    expect(parse(file([value], [staleSnapshot]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })
  })

  it('保留事件写入时的边界快照，但拒绝倒置边界和业务日外事件时间', () => {
    const value = task()
    const preservedBoundary = createdEvent(value, {
      dayStartAt: dayKeyStart(DAY_KEY) + 1,
      dayEndAt: dayKeyEnd(DAY_KEY) + 1,
    })
    expect(parse(file([value], [preservedBoundary])).ok).toBe(true)

    const reversedBoundary = createdEvent(value, { dayEndAt: dayKeyStart(DAY_KEY) })
    expect(parse(file([value], [reversedBoundary]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })
    const outsideDay = createdEvent(value, { at: dayKeyEnd(DAY_KEY) })
    expect(parse(file([value], [outsideDay]))).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    })
  })
})
