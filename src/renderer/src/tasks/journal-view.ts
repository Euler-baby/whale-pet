/** 0.5.0 B5 日历日志纯展示辅助；不参与业务投影或写入。 */
import { TASK_CATEGORY_LABELS, TASK_IMPORTANCE_LABELS } from '@shared/tasks'
import type { JournalMonth, JournalMonthDay, TaskEventKind, TaskEventSnapshot } from '@shared/types'

export const JOURNAL_EVENT_LABELS: Readonly<Record<TaskEventKind, string>> = {
  created: '创建任务',
  planned: '加入今日',
  unplanned: '移出今日',
  updated: '编辑任务',
  completed: '完成任务',
  reopened: '取消完成',
  deferred: '搁置任务',
  resumed: '恢复任务',
  logged: '移入只读日志',
  deleted: '删除任务',
  restored: '撤销删除',
}

/** 日志归档必须保留“已完成/逾期未完成”的业务语义，不能把后者伪装成完成。 */
export function journalEventLabel(kind: TaskEventKind, snapshot: TaskEventSnapshot): string {
  if (kind === 'logged') {
    return snapshot.status === 'todo' ? '逾期未完成归档' : '已完成归档'
  }
  return JOURNAL_EVENT_LABELS[kind]
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function monthKeyFromDayKey(dayKey: string): string {
  return dayKey.slice(0, 7)
}

export function shiftMonthKey(monthKey: string, delta: number): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthKey)
  if (match === null || !Number.isInteger(delta)) return monthKey
  const date = new Date(Number(match[1]), Number(match[2]) - 1 + delta, 1)
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad2(date.getMonth() + 1)}`
}

export function formatMonthTitle(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey)
  return match === null ? monthKey : `${match[1]}年${String(Number(match[2]))}月`
}

/** 周一起始；前置空格用 null 表示。 */
export function buildMonthCalendar(month: JournalMonth): Array<JournalMonthDay | null> {
  const match = /^(\d{4})-(\d{2})$/.exec(month.monthKey)
  if (match === null) return [...month.days]
  const firstWeekday = new Date(Number(match[1]), Number(match[2]) - 1, 1).getDay()
  const mondayOffset = (firstWeekday + 6) % 7
  return [...Array.from<null>({ length: mondayOffset }).fill(null), ...month.days]
}

export function formatDayTitle(dayKey: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey)
  return match === null
    ? dayKey
    : `${match[1]}年${String(Number(match[2]))}月${String(Number(match[3]))}日`
}

export function formatJournalTime(timestamp: number): string {
  const date = new Date(timestamp)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export function formatBusinessWindow(startAt: number, endAt: number): string {
  const format = (timestamp: number): string => {
    const date = new Date(timestamp)
    return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(
      date.getMinutes(),
    )}`
  }
  return `${format(startAt)}—${format(endAt)}`
}

export function journalAttribution(snapshot: TaskEventSnapshot): string {
  if (snapshot.projectId !== null) {
    return snapshot.projectName === null ? '项目' : `项目：${snapshot.projectName}`
  }
  return snapshot.category === null ? '未分类' : TASK_CATEGORY_LABELS[snapshot.category]
}

export function journalImportance(snapshot: TaskEventSnapshot): string {
  return TASK_IMPORTANCE_LABELS[snapshot.importance]
}
