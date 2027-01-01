/** 0.5.0 B5 月历布局与只读日志文案纯函数。 */
import { describe, expect, it } from 'vitest'

import type { JournalMonth, TaskEventSnapshot } from '../../src/shared/types'
import {
  buildMonthCalendar,
  formatBusinessWindow,
  formatDayTitle,
  formatMonthTitle,
  JOURNAL_EVENT_LABELS,
  journalEventLabel,
  monthKeyFromDayKey,
  shiftMonthKey,
} from '../../src/renderer/src/tasks/journal-view'

describe('journal view helpers', () => {
  it('月份切换可跨年且 dayKey 提取月份稳定', () => {
    expect(monthKeyFromDayKey('2026-11-05')).toBe('2026-11')
    expect(shiftMonthKey('2026-12', 1)).toBe('2027-01')
    expect(shiftMonthKey('2026-01', -1)).toBe('2025-12')
    expect(shiftMonthKey('bad', 1)).toBe('bad')
    expect(formatMonthTitle('2026-11')).toBe('2026年11月')
    expect(formatDayTitle('2026-11-05')).toBe('2026年11月5日')
  })

  it('月历以周一开头并保留全部日期格', () => {
    const month: JournalMonth = {
      monthKey: '2026-11',
      days: Array.from({ length: 30 }, (_, index) => ({
        dayKey: `2026-11-${String(index + 1).padStart(2, '0')}`,
        plannedCount: index === 0 ? 2 : 0,
        completedCount: index === 0 ? 1 : 0,
        eventCount: index === 0 ? 4 : 0,
      })),
    }
    const cells = buildMonthCalendar(month)
    // 2026-11-01 是周日，因此周一起始月历有 6 个前置空格。
    expect(cells.slice(0, 6)).toEqual([null, null, null, null, null, null])
    expect(cells[6]?.dayKey).toBe('2026-11-01')
    expect(cells.at(-1)?.dayKey).toBe('2026-11-30')
  })

  it('业务日窗口和全部事件类型都有明确文案', () => {
    const start = new Date(2026, 10, 5, 4, 0, 0).getTime()
    const end = new Date(2026, 10, 6, 4, 0, 0).getTime()
    expect(formatBusinessWindow(start, end)).toBe('11-05 04:00—11-06 04:00')
    expect(Object.keys(JOURNAL_EVENT_LABELS)).toHaveLength(11)
    expect(JOURNAL_EVENT_LABELS.logged).toBe('移入只读日志')
    expect(JOURNAL_EVENT_LABELS.reopened).toBe('取消完成')
  })

  it('日志归档明确区分已完成与逾期未完成', () => {
    const snapshot = {
      title: '测试任务',
      status: 'todo',
    } as TaskEventSnapshot
    expect(journalEventLabel('logged', snapshot)).toBe('逾期未完成归档')
    expect(journalEventLabel('logged', { ...snapshot, status: 'done' })).toBe('已完成归档')
    expect(journalEventLabel('completed', { ...snapshot, status: 'done' })).toBe('完成任务')
  })
})
