/** 0.5.0 taskEvents 日历投影与索引单测（B2） */
import { performance } from 'node:perf_hooks'

import { describe, expect, it } from 'vitest'

import { dayKeyEnd, dayKeyStart } from '../../src/shared/rules'
import type { TaskEvent, TaskEventKind, TaskEventSnapshot } from '../../src/shared/types'
import { buildTaskJournalIndex, enumerateBusinessDays } from '../../src/main/services/task-journal'

function snapshot(overrides: Partial<TaskEventSnapshot> = {}): TaskEventSnapshot {
  return {
    title: '任务 A',
    category: 'study',
    projectId: null,
    projectName: null,
    importance: 'normal',
    dueAt: null,
    note: null,
    status: 'todo',
    completedAt: null,
    archivedAt: null,
    loggedAt: null,
    ...overrides,
  }
}

function event(input: {
  id: string
  taskId?: string
  kind: TaskEventKind
  dayKey: string
  planning: boolean
  snapshot?: TaskEventSnapshot
}): TaskEvent {
  const at = dayKeyStart(input.dayKey) + 5 * 60 * 60 * 1000
  return {
    id: input.id,
    taskId: input.taskId ?? 'task-a',
    kind: input.kind,
    at,
    dayKey: input.dayKey,
    dayStartAt: dayKeyStart(input.dayKey),
    dayEndAt: dayKeyEnd(input.dayKey),
    snapshot: input.snapshot ?? snapshot(),
    planning: input.planning,
    todayMemberDayKey: input.planning ? input.dayKey : null,
    clientRequestId: null,
    createRequest: null,
  }
}

describe('task journal index', () => {
  const events: TaskEvent[] = [
    event({ id: 'e1', kind: 'planned', dayKey: '2026-11-01', planning: true }),
    event({ id: 'e2', kind: 'unplanned', dayKey: '2026-11-01', planning: false }),
    event({ id: 'e3', kind: 'planned', dayKey: '2026-11-01', planning: true }),
    event({
      id: 'e4',
      kind: 'updated',
      dayKey: '2026-11-02',
      planning: true,
      snapshot: snapshot({ title: '任务 A（新标题）' }),
    }),
    event({
      id: 'e5',
      kind: 'completed',
      dayKey: '2026-11-03',
      planning: false,
      snapshot: snapshot({ status: 'done', completedAt: dayKeyStart('2026-11-03') + 1000 }),
    }),
    event({
      id: 'e6',
      kind: 'reopened',
      dayKey: '2026-11-03',
      planning: true,
      snapshot: snapshot({ title: '任务 A（新标题）' }),
    }),
    event({
      id: 'e7',
      kind: 'completed',
      dayKey: '2026-11-03',
      planning: false,
      snapshot: snapshot({
        title: '任务 A（新标题）',
        status: 'done',
        completedAt: dayKeyStart('2026-11-03') + 2000,
      }),
    }),
    event({
      id: 'e8',
      taskId: 'task-b',
      kind: 'completed',
      dayKey: '2026-11-03',
      planning: false,
      snapshot: snapshot({
        title: '未计划完成',
        status: 'done',
        completedAt: dayKeyStart('2026-11-03'),
      }),
    }),
    event({
      id: 'e9',
      kind: 'reopened',
      dayKey: '2026-11-05',
      planning: false,
      snapshot: snapshot({ title: '任务 A（新标题）' }),
    }),
  ]

  it('同日加入移出再加入只计一次，并按提交顺序保留全部事件', () => {
    const index = buildTaskJournalIndex(events)
    const day = index.getDay({ dayKey: '2026-11-01', throughDayKey: '2026-11-05' })
    expect(day.plannedCount).toBe(1)
    expect(day.plannedTasks[0]).toMatchObject({ taskId: 'task-a', source: 'planned' })
    expect(day.events.map((item) => item.id)).toEqual(['e1', 'e2', 'e3'])
  })

  it('持续计划跨日不复制任务，更新事件只影响此后快照', () => {
    const index = buildTaskJournalIndex(events)
    const first = index.getDay({ dayKey: '2026-11-01', throughDayKey: '2026-11-05' })
    const second = index.getDay({ dayKey: '2026-11-02', throughDayKey: '2026-11-05' })
    expect(first.plannedTasks[0]?.snapshot.title).toBe('任务 A')
    expect(second.plannedTasks[0]).toMatchObject({
      source: 'continued',
      snapshot: { title: '任务 A（新标题）' },
    })
  })

  it('同日完成撤销再完成按 taskId 去重；未计划完成独立标记', () => {
    const index = buildTaskJournalIndex(events)
    const day = index.getDay({ dayKey: '2026-11-03', throughDayKey: '2026-11-05' })
    expect(day.plannedCount).toBe(1)
    expect(day.completedCount).toBe(2)
    expect(day.completedTasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: 'task-a', planned: true }),
        expect.objectContaining({ taskId: 'task-b', planned: false }),
      ]),
    )
    expect(day.events.map((item) => item.id)).toEqual(['e5', 'e6', 'e7', 'e8'])
  })

  it('后续业务日取消完成不改早先日期结算，未来不虚构持续计划', () => {
    const index = buildTaskJournalIndex(events)
    expect(index.getDay({ dayKey: '2026-11-03', throughDayKey: '2026-11-05' }).completedCount).toBe(
      2,
    )
    expect(index.getDay({ dayKey: '2026-11-06', throughDayKey: '2026-11-05' }).plannedCount).toBe(0)
  })

  it('月查询含空日期格，日事件分页保持提交顺序', () => {
    const index = buildTaskJournalIndex(events)
    const month = index.getMonth('2026-11', '2026-11-05')
    expect(month.days).toHaveLength(30)
    expect(month.days[2]).toMatchObject({
      dayKey: '2026-11-03',
      plannedCount: 1,
      completedCount: 2,
      eventCount: 4,
    })
    expect(month.days[29]).toEqual({
      dayKey: '2026-11-30',
      plannedCount: 0,
      completedCount: 0,
      eventCount: 0,
    })

    const page1 = index.getDay({
      dayKey: '2026-11-03',
      throughDayKey: '2026-11-05',
      limit: 2,
    })
    const page2 = index.getDay({
      dayKey: '2026-11-03',
      throughDayKey: '2026-11-05',
      offset: page1.nextOffset ?? 0,
      limit: 2,
    })
    expect(page1.events.map((item) => item.id)).toEqual(['e5', 'e6'])
    expect(page1.nextOffset).toBe(2)
    expect(page2.events.map((item) => item.id)).toEqual(['e7', 'e8'])
    expect(page2.nextOffset).toBeNull()
  })

  it('1 万事件只在建索引时遍历，分页查询保持有界', () => {
    const many = Array.from({ length: 10_000 }, (_, index) =>
      event({
        id: `bulk-${String(index)}`,
        taskId: `task-${String(index % 100)}`,
        kind: index % 2 === 0 ? 'planned' : 'unplanned',
        dayKey: '2026-11-04',
        planning: index % 2 === 0,
      }),
    )
    const startedAt = performance.now()
    const index = buildTaskJournalIndex(many)
    const month = index.getMonth('2026-11', '2026-11-05')
    const page = index.getDay({
      dayKey: '2026-11-04',
      throughDayKey: '2026-11-05',
      offset: 9_900,
      limit: 100,
    })
    expect(month.days[3]?.plannedCount).toBe(50)
    expect(page.events).toHaveLength(100)
    expect(page.nextOffset).toBeNull()
    expect(performance.now() - startedAt).toBeLessThan(5_000)
  })

  it('按日历日枚举跨月和闰日，不使用固定 24 小时相加', () => {
    expect(enumerateBusinessDays('2024-02-28', '2024-03-01')).toEqual([
      '2024-02-28',
      '2024-02-29',
      '2024-03-01',
    ])
  })
})
