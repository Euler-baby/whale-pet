/** 0.5.0 B5 只读日历日志：月索引 + 单日投影 + 事件分页。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { dayKeyOf } from '@shared/rules'
import type {
  JournalCompletedProjection,
  JournalDayPage,
  JournalMonth,
  JournalTaskProjection,
  TaskEvent,
  TaskEventSnapshot,
} from '@shared/types'

import { describeError } from './format'
import {
  buildMonthCalendar,
  formatBusinessWindow,
  formatDayTitle,
  formatJournalTime,
  formatMonthTitle,
  journalEventLabel,
  journalAttribution,
  journalImportance,
  monthKeyFromDayKey,
  shiftMonthKey,
} from './journal-view'

const DAY_PAGE_SIZE = 50
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'] as const

function SnapshotMeta({ snapshot }: { snapshot: TaskEventSnapshot }) {
  return (
    <span className="journal-task__meta">
      {journalAttribution(snapshot)} · {journalImportance(snapshot)}
    </span>
  )
}

function PlannedRow({ item }: { item: JournalTaskProjection }) {
  return (
    <li className="journal-task">
      <div className="journal-task__main">
        <strong>{item.snapshot.title}</strong>
        <SnapshotMeta snapshot={item.snapshot} />
      </div>
      <span className="journal-pill">{item.source === 'planned' ? '手动加入' : '昨日延续'}</span>
    </li>
  )
}

function CompletedRow({ item }: { item: JournalCompletedProjection }) {
  return (
    <li className="journal-task">
      <div className="journal-task__main">
        <strong>{item.snapshot.title}</strong>
        <SnapshotMeta snapshot={item.snapshot} />
      </div>
      <span className={item.planned ? 'journal-pill journal-pill--done' : 'journal-pill'}>
        {item.planned ? '计划内完成' : '未列计划完成'}
      </span>
    </li>
  )
}

function EventRow({ event }: { event: TaskEvent }) {
  return (
    <li className="journal-event">
      <time dateTime={new Date(event.at).toISOString()}>{formatJournalTime(event.at)}</time>
      <span className="journal-event__kind">{journalEventLabel(event.kind, event.snapshot)}</span>
      <span className="journal-event__title">{event.snapshot.title}</span>
      <span className="journal-event__meta">{journalAttribution(event.snapshot)}</span>
    </li>
  )
}

export default function JournalPage() {
  const [todayKey, setTodayKey] = useState(() => dayKeyOf(Date.now()))
  const [monthKey, setMonthKey] = useState(() => monthKeyFromDayKey(todayKey))
  const [selectedDayKey, setSelectedDayKey] = useState(todayKey)
  const [month, setMonth] = useState<JournalMonth | null>(null)
  const [day, setDay] = useState<JournalDayPage | null>(null)
  const [monthLoading, setMonthLoading] = useState(true)
  const [dayLoading, setDayLoading] = useState(true)
  const [moreLoading, setMoreLoading] = useState(false)
  const [monthError, setMonthError] = useState<string | null>(null)
  const [dayError, setDayError] = useState<string | null>(null)
  const monthRequest = useRef(0)
  const dayRequest = useRef(0)

  const loadMonth = useCallback(async (targetMonth: string): Promise<void> => {
    const pet = window.pet
    if (!pet) {
      setMonthError('window.pet 未注入（preload 未生效），请重启应用')
      setMonthLoading(false)
      return
    }
    const request = monthRequest.current + 1
    monthRequest.current = request
    setMonthLoading(true)
    setMonthError(null)
    try {
      const result = await pet.getJournalMonth(targetMonth)
      if (monthRequest.current !== request) return
      setMonth(result)
    } catch (error: unknown) {
      if (monthRequest.current !== request) return
      setMonthError(`月历加载失败：${describeError(error)}`)
    } finally {
      if (monthRequest.current === request) setMonthLoading(false)
    }
  }, [])

  const loadDay = useCallback(async (targetDay: string): Promise<void> => {
    const pet = window.pet
    if (!pet) {
      setDayError('window.pet 未注入（preload 未生效），请重启应用')
      setDayLoading(false)
      return
    }
    const request = dayRequest.current + 1
    dayRequest.current = request
    setDayLoading(true)
    setDayError(null)
    try {
      const result = await pet.getJournalDay({ dayKey: targetDay, offset: 0, limit: DAY_PAGE_SIZE })
      if (dayRequest.current !== request) return
      setDay(result)
    } catch (error: unknown) {
      if (dayRequest.current !== request) return
      setDayError(`单日日志加载失败：${describeError(error)}`)
    } finally {
      if (dayRequest.current === request) setDayLoading(false)
    }
  }, [])

  const refresh = useCallback((): void => {
    void loadMonth(monthKey)
    void loadDay(selectedDayKey)
  }, [loadDay, loadMonth, monthKey, selectedDayKey])

  useEffect(() => {
    void loadMonth(monthKey)
  }, [loadMonth, monthKey])

  useEffect(() => {
    void loadDay(selectedDayKey)
  }, [loadDay, selectedDayKey])

  useEffect(() => {
    const pet = window.pet
    if (!pet) return
    return pet.onEvent((event) => {
      if (event.type === 'tasks-changed') refresh()
    })
  }, [refresh])

  // 日志页只在当前 tab 挂载；30 秒只读刷新让跨 04:00 的延续投影及时进入新业务日。
  useEffect(() => {
    const timer = window.setInterval(() => {
      setTodayKey(dayKeyOf(Date.now()))
      refresh()
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const calendar = useMemo(() => (month === null ? [] : buildMonthCalendar(month)), [month])

  const moveMonth = (delta: number): void => {
    const next = shiftMonthKey(monthKey, delta)
    setMonthKey(next)
    setSelectedDayKey(next === monthKeyFromDayKey(todayKey) ? todayKey : `${next}-01`)
  }

  const returnToday = (): void => {
    setMonthKey(monthKeyFromDayKey(todayKey))
    setSelectedDayKey(todayKey)
  }

  const loadMore = async (): Promise<void> => {
    const pet = window.pet
    if (!pet || day === null || day.nextOffset === null || moreLoading) return
    const targetDay = day.dayKey
    const offset = day.nextOffset
    setMoreLoading(true)
    setDayError(null)
    try {
      const next = await pet.getJournalDay({
        dayKey: targetDay,
        offset,
        limit: DAY_PAGE_SIZE,
      })
      setDay((current) =>
        current === null || current.dayKey !== targetDay
          ? current
          : { ...next, events: [...current.events, ...next.events] },
      )
    } catch (error: unknown) {
      setDayError(`更多事件加载失败：${describeError(error)}`)
    } finally {
      setMoreLoading(false)
    }
  }

  return (
    <section className="journal" aria-label="任务日志">
      <div className="journal__calendar-panel">
        <div className="journal__month-nav">
          <button type="button" className="btn" aria-label="上个月" onClick={() => moveMonth(-1)}>
            ←
          </button>
          <h2>{formatMonthTitle(monthKey)}</h2>
          <button type="button" className="btn" aria-label="下个月" onClick={() => moveMonth(1)}>
            →
          </button>
          <button type="button" className="btn journal__today" onClick={returnToday}>
            回到今天
          </button>
        </div>

        {monthError !== null ? (
          <div className="tasks__state tasks__state--error" role="alert">
            <p>{monthError}</p>
            <button type="button" className="btn" onClick={() => void loadMonth(monthKey)}>
              重试月历
            </button>
          </div>
        ) : (
          <div className="journal-calendar" aria-busy={monthLoading}>
            <div className="journal-calendar__weekdays" aria-hidden="true">
              {WEEKDAYS.map((weekday) => (
                <span key={weekday}>{weekday}</span>
              ))}
            </div>
            <div className="journal-calendar__grid">
              {calendar.map((entry, index) =>
                entry === null ? (
                  <span key={`blank-${String(index)}`} className="journal-day journal-day--blank" />
                ) : (
                  <button
                    key={entry.dayKey}
                    type="button"
                    className={[
                      'journal-day',
                      entry.dayKey === selectedDayKey ? 'journal-day--selected' : '',
                      entry.dayKey === todayKey ? 'journal-day--today' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    aria-label={`${entry.dayKey}，计划 ${entry.plannedCount}，完成 ${entry.completedCount}，事件 ${entry.eventCount}`}
                    aria-pressed={entry.dayKey === selectedDayKey}
                    onClick={() => setSelectedDayKey(entry.dayKey)}
                  >
                    <span className="journal-day__number">{Number(entry.dayKey.slice(-2))}</span>
                    {entry.plannedCount + entry.completedCount + entry.eventCount === 0 ? (
                      <span className="journal-day__empty">无记录</span>
                    ) : (
                      <span className="journal-day__counts">
                        计划 {entry.plannedCount}
                        <br />
                        完成 {entry.completedCount}
                      </span>
                    )}
                  </button>
                ),
              )}
            </div>
          </div>
        )}
      </div>

      <div className="journal__detail" aria-live="polite">
        <div className="journal__detail-head">
          <div>
            <h2>{formatDayTitle(selectedDayKey)}</h2>
            {day !== null && day.dayKey === selectedDayKey ? (
              <p>业务日 {formatBusinessWindow(day.dayStartAt, day.dayEndAt)}</p>
            ) : null}
          </div>
          {day !== null && day.dayKey === selectedDayKey ? (
            <div className="journal__summary" aria-label="当日日志统计">
              <span>计划 {day.plannedCount}</span>
              <span>实际完成 {day.completedCount}</span>
            </div>
          ) : null}
        </div>

        {dayLoading ? (
          <p className="tasks__state">正在加载单日日志…</p>
        ) : dayError !== null && (day === null || day.dayKey !== selectedDayKey) ? (
          <div className="tasks__state tasks__state--error" role="alert">
            <p>{dayError}</p>
            <button type="button" className="btn" onClick={() => void loadDay(selectedDayKey)}>
              重试单日日志
            </button>
          </div>
        ) : day === null || day.dayKey !== selectedDayKey ? null : (
          <div className="journal__sections">
            {day.plannedCount === 0 && day.completedCount === 0 && day.events.length === 0 ? (
              <div className="tasks__state journal__empty">
                <p className="tasks__state-title">当日无记录</p>
                <p>日志只读，不会为了查看空日期而补写过去计划。</p>
              </div>
            ) : null}

            <section className="journal-section" aria-labelledby="journal-planned-title">
              <h3 id="journal-planned-title">当日计划 · {day.plannedCount}</h3>
              {day.plannedTasks.length === 0 ? (
                <p className="journal-section__empty">没有计划任务</p>
              ) : (
                <ul>
                  {day.plannedTasks.map((item) => (
                    <PlannedRow key={item.taskId} item={item} />
                  ))}
                </ul>
              )}
            </section>

            <section className="journal-section" aria-labelledby="journal-completed-title">
              <h3 id="journal-completed-title">当日实际完成 · {day.completedCount}</h3>
              <p className="journal-section__hint">可能包含未列入当日计划的任务，不作为完成率。</p>
              {day.completedTasks.length === 0 ? (
                <p className="journal-section__empty">没有完成记录</p>
              ) : (
                <ul>
                  {day.completedTasks.map((item) => (
                    <CompletedRow key={item.taskId} item={item} />
                  ))}
                </ul>
              )}
            </section>

            <section className="journal-section" aria-labelledby="journal-events-title">
              <h3 id="journal-events-title">当日事件</h3>
              {day.events.length === 0 ? (
                <p className="journal-section__empty">没有事件</p>
              ) : (
                <ol className="journal-events">
                  {day.events.map((event) => (
                    <EventRow key={event.id} event={event} />
                  ))}
                </ol>
              )}
              {dayError !== null ? <p className="journal-section__error">{dayError}</p> : null}
              {day.nextOffset !== null ? (
                <button
                  type="button"
                  className="btn journal__more"
                  disabled={moreLoading}
                  onClick={() => void loadMore()}
                >
                  {moreLoading ? '加载中…' : '加载更多事件'}
                </button>
              ) : null}
            </section>
          </div>
        )}
      </div>
    </section>
  )
}
