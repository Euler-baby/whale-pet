/** 0.5.0 taskEvents 只读索引与日历投影（B2；无 IO、查询不写状态） */
import { addDays, dayKeyEnd, dayKeyStart, daysBetween, parseDayKey } from '@shared/rules'
import type {
  DayKey,
  JournalCompletedProjection,
  JournalDayPage,
  JournalMonth,
  JournalTaskProjection,
  TaskEvent,
  TaskEventSnapshot,
} from '@shared/types'

interface PlanningSegment {
  taskId: string
  startDayKey: DayKey
  endDayKey: DayKey | null
  snapshot: TaskEventSnapshot
}

interface PlanningState {
  planning: boolean
  startDayKey: DayKey | null
  snapshot: TaskEventSnapshot | null
}

function cloneSnapshot(snapshot: TaskEventSnapshot): TaskEventSnapshot {
  return { ...snapshot }
}

function cloneEvent(event: TaskEvent): TaskEvent {
  return {
    ...event,
    snapshot: cloneSnapshot(event.snapshot),
    createRequest: event.createRequest === null ? null : { ...event.createRequest },
  }
}

function taskDayKey(taskId: string, dayKey: DayKey): string {
  return `${taskId}\u0000${dayKey}`
}

function segmentIncludes(segment: PlanningSegment, dayKey: DayKey, throughDayKey: DayKey): boolean {
  if (daysBetween(segment.startDayKey, dayKey) < 0) return false
  if (daysBetween(dayKey, throughDayKey) < 0) return false
  return segment.endDayKey === null || daysBetween(dayKey, segment.endDayKey) >= 0
}

function parseMonthKey(monthKey: string): { year: number; month: number } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey)
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  if (!Number.isInteger(year) || month < 1 || month > 12) return null
  return { year, month }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export interface TaskJournalIndex {
  getMonth(monthKey: string, throughDayKey: DayKey): JournalMonth
  getDay(input: {
    dayKey: DayKey
    offset?: number
    limit?: number
    throughDayKey: DayKey
  }): JournalDayPage
}

/**
 * 单次遍历事件构建索引。数组顺序就是提交顺序；同毫秒不按 id/at 重排。
 * planning segment 在关闭事件发生日仍为“当天曾计划”，因此 endDayKey 为闭区间。
 */
export function buildTaskJournalIndex(events: readonly TaskEvent[]): TaskJournalIndex {
  const eventsByDay = new Map<DayKey, TaskEvent[]>()
  const completionByDay = new Map<DayKey, Map<string, TaskEventSnapshot>>()
  const directPlanned = new Set<string>()
  const planningStates = new Map<string, PlanningState>()
  const segments: PlanningSegment[] = []

  for (const event of events) {
    const dayEvents = eventsByDay.get(event.dayKey) ?? []
    dayEvents.push(event)
    eventsByDay.set(event.dayKey, dayEvents)

    if (event.kind === 'planned') directPlanned.add(taskDayKey(event.taskId, event.dayKey))

    const completed = completionByDay.get(event.dayKey) ?? new Map<string, TaskEventSnapshot>()
    if (event.kind === 'completed') completed.set(event.taskId, event.snapshot)
    if (event.kind === 'reopened') completed.delete(event.taskId)
    completionByDay.set(event.dayKey, completed)

    const state = planningStates.get(event.taskId) ?? {
      planning: false,
      startDayKey: null,
      snapshot: null,
    }
    if (state.planning && state.startDayKey !== null && state.snapshot !== null) {
      segments.push({
        taskId: event.taskId,
        startDayKey: state.startDayKey,
        endDayKey: event.dayKey,
        snapshot: state.snapshot,
      })
    }
    planningStates.set(event.taskId, {
      planning: event.planning,
      startDayKey: event.planning ? event.dayKey : null,
      snapshot: event.planning ? event.snapshot : null,
    })
  }

  for (const [taskId, state] of planningStates) {
    if (state.planning && state.startDayKey !== null && state.snapshot !== null) {
      segments.push({
        taskId,
        startDayKey: state.startDayKey,
        endDayKey: null,
        snapshot: state.snapshot,
      })
    }
  }

  const projectDay = (
    dayKey: DayKey,
    throughDayKey: DayKey,
  ): {
    plannedTasks: JournalTaskProjection[]
    completedTasks: JournalCompletedProjection[]
    events: TaskEvent[]
  } => {
    const planned = new Map<string, JournalTaskProjection>()
    for (const segment of segments) {
      if (!segmentIncludes(segment, dayKey, throughDayKey)) continue
      planned.set(segment.taskId, {
        taskId: segment.taskId,
        source: directPlanned.has(taskDayKey(segment.taskId, dayKey)) ? 'planned' : 'continued',
        snapshot: cloneSnapshot(segment.snapshot),
      })
    }

    const completedTasks: JournalCompletedProjection[] = []
    for (const [taskId, snapshot] of completionByDay.get(dayKey) ?? []) {
      completedTasks.push({
        taskId,
        planned: planned.has(taskId),
        snapshot: cloneSnapshot(snapshot),
      })
    }
    return {
      plannedTasks: [...planned.values()],
      completedTasks,
      events: eventsByDay.get(dayKey) ?? [],
    }
  }

  return {
    getMonth(monthKey: string, throughDayKey: DayKey): JournalMonth {
      const parsed = parseMonthKey(monthKey)
      if (parsed === null) throw new Error('JOURNAL_MONTH_INVALID: 月份必须是 YYYY-MM')
      if (parseDayKey(throughDayKey) === null) throw new Error('JOURNAL_DAY_INVALID: dayKey 不合法')
      const dayCount = new Date(parsed.year, parsed.month, 0).getDate()
      const days = Array.from({ length: dayCount }, (_, index) => {
        const dayKey = `${String(parsed.year).padStart(4, '0')}-${pad2(parsed.month)}-${pad2(index + 1)}`
        const projection = projectDay(dayKey, throughDayKey)
        return {
          dayKey,
          plannedCount: projection.plannedTasks.length,
          completedCount: projection.completedTasks.length,
          eventCount: projection.events.length,
        }
      })
      return { monthKey, days }
    },

    getDay(input): JournalDayPage {
      if (parseDayKey(input.dayKey) === null || parseDayKey(input.throughDayKey) === null) {
        throw new Error('JOURNAL_DAY_INVALID: dayKey 不合法')
      }
      const offset = input.offset ?? 0
      const limit = input.limit ?? 100
      if (!Number.isInteger(offset) || offset < 0) {
        throw new Error('JOURNAL_OFFSET_INVALID: offset 必须是非负整数')
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new Error('JOURNAL_LIMIT_INVALID: limit 必须在 1..200')
      }
      const projection = projectDay(input.dayKey, input.throughDayKey)
      const page = projection.events.slice(offset, offset + limit).map(cloneEvent)
      const nextOffset =
        offset + page.length < projection.events.length ? offset + page.length : null
      return {
        dayKey: input.dayKey,
        dayStartAt: projection.events[0]?.dayStartAt ?? dayKeyStart(input.dayKey),
        dayEndAt: projection.events[0]?.dayEndAt ?? dayKeyEnd(input.dayKey),
        plannedCount: projection.plannedTasks.length,
        completedCount: projection.completedTasks.length,
        plannedTasks: projection.plannedTasks,
        completedTasks: projection.completedTasks,
        events: page,
        nextOffset,
      }
    },
  }
}

/** 便于测试持续计划跨多日的明确枚举，不参与 store 写入。 */
export function enumerateBusinessDays(from: DayKey, to: DayKey): DayKey[] {
  if (parseDayKey(from) === null || parseDayKey(to) === null || daysBetween(from, to) < 0) return []
  const result: DayKey[] = []
  for (let dayKey = from; daysBetween(dayKey, to) >= 0; dayKey = addDays(dayKey, 1)) {
    result.push(dayKey)
  }
  return result
}
