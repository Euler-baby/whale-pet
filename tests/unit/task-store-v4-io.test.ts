/** 0.5.0 v4 store 加载保护、原子写与索引重建单测（B2） */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { dayKeyEnd, dayKeyStart } from '../../src/shared/rules'
import type { TaskEvent } from '../../src/shared/types'
import { createTaskStoreV4, type TasksFileV4 } from '../../src/main/services/task-store-v4'

const roots: string[] = []
const NOW = new Date(2026, 10, 5, 9, 0, 0, 0).getTime()

function tempFile(): { root: string; filePath: string } {
  const root = mkdtempSync(join(tmpdir(), 'whale-pet-v4-store-'))
  roots.push(root)
  return { root, filePath: join(root, 'tasks.json') }
}

function createdEvent(id: string, dayKey = '2026-11-05'): TaskEvent {
  const at = dayKeyStart(dayKey) + 1000
  return {
    id: `event-${id}`,
    taskId: `deleted-task-${id}`,
    kind: 'created',
    at,
    dayKey,
    dayStartAt: dayKeyStart(dayKey),
    dayEndAt: dayKeyEnd(dayKey),
    snapshot: {
      title: `历史任务 ${id}`,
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
    },
    planning: false,
    todayMemberDayKey: null,
    clientRequestId: `request-${id.padStart(8, '0')}`,
    createRequest: {
      title: `历史任务 ${id}`,
      category: 'study',
      projectId: null,
      importance: 'normal',
      dueAt: null,
      note: null,
      reminderLeadMinOverride: null,
      addToToday: false,
    },
  }
}

function data(events: TaskEvent[] = []): TasksFileV4 {
  return {
    version: 4,
    tasks: [],
    projects: [],
    habits: [],
    habitCheckins: [],
    taskEvents: events,
    migration: null,
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('createTaskStoreV4', () => {
  it('文件不存在时只建立空内存态，首次成功提交才写盘', () => {
    const { filePath } = tempFile()
    const store = createTaskStoreV4({ filePath, now: () => NOW })
    expect(store.getData()).toEqual(data())
    expect(existsSync(filePath)).toBe(false)

    store.replace(data([createdEvent('1')]))
    expect(existsSync(filePath)).toBe(true)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({ version: 4 })
  })

  it.each([
    ['旧 v3', '{"version":3,"sentinel":"keep-v3"}\n'],
    ['坏 JSON', '{bad-json-and-keep-bytes}\n'],
  ])('%s 进入保护错误态，原字节不变且拒绝写入', (_label, original) => {
    const { filePath } = tempFile()
    writeFileSync(filePath, original, 'utf8')
    const store = createTaskStoreV4({ filePath, now: () => NOW })

    expect(() => store.getData()).toThrow('TASKS_V4_PROTECTED')
    expect(() => store.replace(data())).toThrow('TASKS_V4_PROTECTED')
    expect(readFileSync(filePath, 'utf8')).toBe(original)
  })

  it('临时文件写失败不污染内存或已提交原文件', () => {
    const { root, filePath } = tempFile()
    const first = data([createdEvent('1')])
    writeFileSync(filePath, `${JSON.stringify(first, null, 2)}\n`, 'utf8')
    const original = readFileSync(filePath, 'utf8')
    const store = createTaskStoreV4({ filePath, now: () => NOW })
    mkdirSync(`${filePath}.tmp`)

    expect(() => store.replace(data([createdEvent('2')]))).toThrow('TASKS_V4_SAVE_FAILED')
    expect(store.getData().taskEvents.map((item) => item.id)).toEqual(['event-1'])
    expect(readFileSync(filePath, 'utf8')).toBe(original)
    expect(existsSync(join(root, 'tasks.json.tmp'))).toBe(true)
  })

  it('预存临时路径 fail closed，不覆盖或删除未知文件', () => {
    const { filePath } = tempFile()
    const first = data([createdEvent('1')])
    writeFileSync(filePath, `${JSON.stringify(first, null, 2)}\n`, 'utf8')
    const original = readFileSync(filePath, 'utf8')
    const tmpPath = `${filePath}.tmp`
    writeFileSync(tmpPath, 'external-sentinel', 'utf8')
    const store = createTaskStoreV4({ filePath, now: () => NOW })

    expect(() => store.replace(data([createdEvent('2')]))).toThrow('TASKS_V4_SAVE_FAILED')
    expect(readFileSync(filePath, 'utf8')).toBe(original)
    expect(readFileSync(tmpPath, 'utf8')).toBe('external-sentinel')
    expect(store.getData().taskEvents.map((item) => item.id)).toEqual(['event-1'])
  })

  it('成功提交后重建索引，重启可读同一事件页', () => {
    const { filePath } = tempFile()
    const store = createTaskStoreV4({ filePath, now: () => NOW })
    store.replace(data([createdEvent('1')]))
    store.replace(data([createdEvent('1'), createdEvent('2')]))
    expect(store.getJournalMonth('2026-11').days[4]).toMatchObject({
      dayKey: '2026-11-05',
      eventCount: 2,
    })

    const reopened = createTaskStoreV4({ filePath, now: () => NOW })
    expect(reopened.getJournalDay({ dayKey: '2026-11-05', limit: 1 })).toMatchObject({
      events: [{ id: 'event-1' }],
      nextOffset: 1,
    })
  })

  it('replace 先整体校验，非法内存候选不会接触磁盘', () => {
    const { filePath } = tempFile()
    const store = createTaskStoreV4({ filePath, now: () => NOW })
    const invalid = { ...data(), version: 3 } as unknown as TasksFileV4
    expect(() => store.replace(invalid)).toThrow('TASKS_V4_INVALID_WRITE')
    expect(existsSync(filePath)).toBe(false)
    expect(store.getData()).toEqual(data())
  })
})
