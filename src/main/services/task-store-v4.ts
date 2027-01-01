/** tasks.json v4 严格解析与原子 store（0.5.0 B2–B4；B4 已接入隔离运行时） */
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

import {
  advanceHabit,
  buildInitialHabitCycle,
  HABIT_HISTORY_DEFAULT_LIMIT,
  HABIT_HISTORY_MAX_LIMIT,
  isHabitSchedule,
  isSameSchedule,
  normalizeHabitCheckinNote,
  normalizeHabitName,
  normalizeHabitNote,
  planScheduleChange,
} from '@shared/habits'
import { dayKeyEnd, dayKeyOf, dayKeyStart, parseDayKey } from '@shared/rules'
import {
  applyTaskArchived,
  applyTaskPatch,
  computeViewCounts,
  createTask,
  isTaskCategory,
  isTaskImportance,
  isTaskOverdue,
  isValidReminderLeadMin,
  markReminderConsumed,
  matchesTaskView,
  normalizeProjectName,
  normalizeProjectNote,
  sortTasks,
  sortTasksForView,
  setTaskDone,
} from '@shared/tasks'
import type { TaskReminderPhase } from '@shared/tasks'
import type {
  DayKey,
  Habit,
  HabitCheckin,
  HabitCheckinInput,
  HabitCheckinResult,
  HabitCreateInput,
  HabitHistoryInput,
  HabitHistoryPage,
  HabitSnapshot,
  HabitUpdateInput,
  JournalDayPage,
  JournalMonth,
  NormalizedTaskCreateRequest,
  Project,
  ProjectCreateInput,
  ProjectUpdateInput,
  TaskEvent,
  TaskEventKind,
  TaskEventSnapshot,
  TaskCreateV4Input,
  TaskStats,
  TaskSetTodayInput,
  TaskToggleInput,
  TaskUpdateInput,
  TaskV4,
  TasksListInput,
  TasksSnapshot,
  Timestamp,
} from '@shared/types'

import {
  isNoteOrNull,
  isPlainObject,
  isTimestamp,
  isTimestampOrNull,
  parseHabitCheckinRecord,
  parseHabitRecord,
  parseProjectRecord,
  parseTaskV3Record,
  type TasksParseReason,
} from './task-store'
import { buildTaskJournalIndex, type TaskJournalIndex } from './task-journal'

export const TASKS_FILE_VERSION_V4 = 4

export interface TasksFileV4 {
  version: 4
  tasks: TaskV4[]
  projects: Project[]
  habits: Habit[]
  habitCheckins: HabitCheckin[]
  taskEvents: TaskEvent[]
  migration: null
}

export interface TasksParseResultV4 {
  data: TasksFileV4 | null
  ok: boolean
  reason: TasksParseReason
}

export interface TaskStoreV4Options {
  /** 必须是 assertTaskDataIsolation 成功返回的 filePath。 */
  filePath: string
  now?: () => Timestamp
  /** 任务/事件 ID；测试注入确定序列。 */
  id?: () => string
}

export interface TaskStoreV4 {
  getData(): TasksFileV4
  getSnapshot(input: TasksListInput, now?: Timestamp): TasksSnapshot
  getTasks(): readonly TaskV4[]
  /** 当前今日投影：todo 看持续 planning，done 只看当前业务日成员证据。 */
  getTodayTasks(now?: Timestamp): TaskV4[]
  /** B3 写操作的唯一提交点；整体校验、临时文件、原子替换成功后才更新内存和索引。 */
  replace(next: TasksFileV4): void
  create(input: TaskCreateV4Input, now?: Timestamp): TaskV4
  update(input: TaskUpdateInput, now?: Timestamp): TaskV4
  setToday(input: TaskSetTodayInput, now?: Timestamp): TaskV4
  setDone(input: TaskToggleInput, now?: Timestamp): TaskV4
  setArchived(id: string, archived: boolean, now?: Timestamp): TaskV4
  remove(id: string, now?: Timestamp): void
  restore(id: string, now?: Timestamp): TaskV4
  getStats(now?: Timestamp): TaskStats
  consumeReminder(input: { id: string; phase: TaskReminderPhase; at: Timestamp }): TaskV4
  getProjects(): readonly Project[]
  createProject(input: ProjectCreateInput, now?: Timestamp): Project
  updateProject(input: ProjectUpdateInput, now?: Timestamp): Project
  removeProject(id: string): void
  reorderProjects(ids: readonly string[]): void
  listHabits(now?: Timestamp): HabitSnapshot[]
  createHabit(input: HabitCreateInput, now?: Timestamp): HabitSnapshot
  updateHabit(input: HabitUpdateInput, now?: Timestamp): HabitSnapshot
  deleteHabit(id: string): void
  checkinHabit(input: HabitCheckinInput, now?: Timestamp): HabitCheckinResult
  listHabitHistory(input: HabitHistoryInput): HabitHistoryPage
  log(id: string, now?: Timestamp): TaskV4
  getJournalMonth(monthKey: string, now?: Timestamp): JournalMonth
  getJournalDay(
    input: { dayKey: DayKey; offset?: number; limit?: number },
    now?: Timestamp,
  ): JournalDayPage
  flush(): void
}

const EVENT_KINDS: ReadonlySet<TaskEventKind> = new Set([
  'created',
  'planned',
  'unplanned',
  'updated',
  'completed',
  'reopened',
  'deferred',
  'resumed',
  'logged',
  'deleted',
  'restored',
])

function invalid(reason: Exclude<TasksParseReason, null>): TasksParseResultV4 {
  return { data: null, ok: false, reason }
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  return (
    actual.length === sortedExpected.length &&
    actual.every((key, index) => key === sortedExpected[index])
  )
}

function parseDayKeyOrNull(value: unknown): DayKey | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string' || parseDayKey(value) === null) return undefined
  return value
}

function parseTaskV4(value: unknown): TaskV4 | null {
  if (!isPlainObject(value)) return null
  const base = parseTaskV3Record(value)
  if (base === null || base.todayPinnedDayKey !== null) return null

  const todaySelectedAt = value['todaySelectedAt']
  const todayMemberDayKey = parseDayKeyOrNull(value['todayMemberDayKey'])
  const loggedAt = value['loggedAt']
  const loggedProjectName = value['loggedProjectName']
  if (!isTimestampOrNull(todaySelectedAt) || todayMemberDayKey === undefined) return null
  if (!isTimestampOrNull(loggedAt)) return null
  if (loggedProjectName !== null && typeof loggedProjectName !== 'string') return null

  if (loggedAt !== null) {
    if (
      todaySelectedAt !== null ||
      todayMemberDayKey !== null ||
      base.archivedAt !== null ||
      (base.projectId === null
        ? loggedProjectName !== null
        : typeof loggedProjectName !== 'string' || loggedProjectName.trim() === '')
    ) {
      return null
    }
  } else if (loggedProjectName !== null) {
    return null
  }

  if (base.archivedAt !== null && (todaySelectedAt !== null || todayMemberDayKey !== null))
    return null
  if (base.status === 'done' && todaySelectedAt !== null) return null
  if (base.status === 'todo' && (todaySelectedAt === null) !== (todayMemberDayKey === null)) {
    return null
  }

  return {
    ...base,
    todayPinnedDayKey: null,
    todaySelectedAt,
    todayMemberDayKey,
    loggedAt,
    loggedProjectName,
  }
}

function parseSnapshot(value: unknown): TaskEventSnapshot | null {
  if (!isPlainObject(value)) return null
  const {
    title,
    category,
    projectId,
    projectName,
    importance,
    dueAt,
    note,
    status,
    completedAt,
    archivedAt,
    loggedAt,
  } = value
  if (typeof title !== 'string' || title.trim().length === 0) return null
  if (category !== null && !isTaskCategory(category)) return null
  if (projectId !== null && (typeof projectId !== 'string' || projectId.length === 0)) return null
  if ((category === null) === (projectId === null)) return null
  if (projectId === null ? projectName !== null : typeof projectName !== 'string') return null
  const projectNameValue = projectName as string | null
  if (!isTaskImportance(importance)) return null
  if (!isTimestampOrNull(dueAt) || !isNoteOrNull(note)) return null
  if (status !== 'todo' && status !== 'done') return null
  if (!isTimestampOrNull(completedAt) || !isTimestampOrNull(archivedAt)) return null
  if (!isTimestampOrNull(loggedAt)) return null
  if (status === 'done' && archivedAt !== null) return null
  return {
    title,
    category,
    projectId,
    projectName: projectNameValue,
    importance,
    dueAt,
    note,
    status,
    completedAt,
    archivedAt,
    loggedAt,
  }
}

function parseCreateRequest(value: unknown): NormalizedTaskCreateRequest | null {
  if (!isPlainObject(value)) return null
  if (
    !hasExactKeys(value, [
      'title',
      'category',
      'projectId',
      'importance',
      'dueAt',
      'note',
      'reminderLeadMinOverride',
      'addToToday',
    ])
  ) {
    return null
  }
  const {
    title,
    category,
    projectId,
    importance,
    dueAt,
    note,
    reminderLeadMinOverride,
    addToToday,
  } = value
  if (typeof title !== 'string' || title.trim().length === 0 || title !== title.trim()) return null
  if (category !== null && !isTaskCategory(category)) return null
  if (projectId !== null && (typeof projectId !== 'string' || projectId.length === 0)) return null
  if ((category === null) === (projectId === null)) return null
  if (!isTaskImportance(importance) || !isTimestampOrNull(dueAt) || !isNoteOrNull(note)) return null
  if (reminderLeadMinOverride !== null && !isValidReminderLeadMin(reminderLeadMinOverride)) {
    return null
  }
  if (typeof addToToday !== 'boolean') return null
  return {
    title,
    category,
    projectId,
    importance,
    dueAt,
    note,
    reminderLeadMinOverride,
    addToToday,
  }
}

function createRequestMatchesSnapshot(
  request: NormalizedTaskCreateRequest,
  snapshot: TaskEventSnapshot,
): boolean {
  return (
    request.title === snapshot.title &&
    request.category === snapshot.category &&
    request.projectId === snapshot.projectId &&
    request.importance === snapshot.importance &&
    request.dueAt === snapshot.dueAt &&
    request.note === snapshot.note &&
    snapshot.status === 'todo' &&
    snapshot.completedAt === null &&
    snapshot.archivedAt === null &&
    snapshot.loggedAt === null
  )
}

function parseEvent(value: unknown): TaskEvent | null {
  if (!isPlainObject(value)) return null
  const {
    id,
    taskId,
    kind,
    at,
    dayKey,
    dayStartAt,
    dayEndAt,
    snapshot,
    planning,
    todayMemberDayKey,
    clientRequestId,
    createRequest,
  } = value
  if (typeof id !== 'string' || id.length === 0) return null
  if (typeof taskId !== 'string' || taskId.length === 0) return null
  if (typeof kind !== 'string' || !EVENT_KINDS.has(kind as TaskEventKind)) return null
  if (!isTimestamp(at) || typeof dayKey !== 'string' || parseDayKey(dayKey) === null) return null
  if (!isTimestamp(dayStartAt) || !isTimestamp(dayEndAt) || dayStartAt >= dayEndAt) return null
  if (at < dayStartAt || at >= dayEndAt) return null
  const parsedSnapshot = parseSnapshot(snapshot)
  const parsedMemberDayKey = parseDayKeyOrNull(todayMemberDayKey)
  if (parsedSnapshot === null || typeof planning !== 'boolean') return null
  if (parsedMemberDayKey === undefined) return null

  let parsedRequest: NormalizedTaskCreateRequest | null = null
  if (kind === 'created') {
    if (
      typeof clientRequestId !== 'string' ||
      clientRequestId.length < 8 ||
      clientRequestId.length > 128
    ) {
      return null
    }
    parsedRequest = parseCreateRequest(createRequest)
    if (parsedRequest === null || !createRequestMatchesSnapshot(parsedRequest, parsedSnapshot)) {
      return null
    }
  } else if (clientRequestId !== null || createRequest !== null) {
    return null
  }

  return {
    id,
    taskId,
    kind: kind as TaskEventKind,
    at,
    dayKey,
    dayStartAt,
    dayEndAt,
    snapshot: parsedSnapshot,
    planning,
    todayMemberDayKey: parsedMemberDayKey,
    clientRequestId: kind === 'created' ? (clientRequestId as string) : null,
    createRequest: parsedRequest,
  }
}

/** 纯函数：解析隔离 tasks.json v4；绝不迁移或修复输入。 */
export function parseTasksFileV4(text: string | null): TasksParseResultV4 {
  if (text === null) return invalid('missing')
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    return invalid('invalid-json')
  }
  if (!isPlainObject(raw)) return invalid('invalid-shape')
  if (raw['version'] !== TASKS_FILE_VERSION_V4) return invalid('unsupported-version')
  if (
    !hasExactKeys(raw, [
      'version',
      'tasks',
      'projects',
      'habits',
      'habitCheckins',
      'taskEvents',
      'migration',
    ]) ||
    raw['migration'] !== null
  ) {
    return invalid('invalid-shape')
  }

  const rawTasks = raw['tasks']
  const rawProjects = raw['projects']
  const rawHabits = raw['habits']
  const rawCheckins = raw['habitCheckins']
  const rawEvents = raw['taskEvents']
  if (
    !Array.isArray(rawTasks) ||
    !Array.isArray(rawProjects) ||
    !Array.isArray(rawHabits) ||
    !Array.isArray(rawCheckins) ||
    !Array.isArray(rawEvents)
  ) {
    return invalid('invalid-shape')
  }

  const projects: Project[] = []
  const projectIds = new Set<string>()
  const projectNames = new Set<string>()
  for (const item of rawProjects) {
    const project = parseProjectRecord(item)
    if (project === null || projectIds.has(project.id)) return invalid('invalid-shape')
    const nameKey = project.name.toLowerCase()
    if (projectNames.has(nameKey)) return invalid('invalid-shape')
    projectIds.add(project.id)
    projectNames.add(nameKey)
    projects.push(project)
  }

  const tasks: TaskV4[] = []
  const taskIds = new Set<string>()
  for (const item of rawTasks) {
    const task = parseTaskV4(item)
    if (task === null || taskIds.has(task.id)) return invalid('invalid-shape')
    if (task.loggedAt === null && task.projectId !== null && !projectIds.has(task.projectId)) {
      return invalid('invalid-shape')
    }
    taskIds.add(task.id)
    tasks.push(task)
  }

  const habits: Habit[] = []
  const habitIds = new Set<string>()
  const habitNames = new Set<string>()
  for (const item of rawHabits) {
    const habit = parseHabitRecord(item)
    if (habit === null || habitIds.has(habit.id)) return invalid('invalid-shape')
    const nameKey = habit.name.toLowerCase()
    if (habitNames.has(nameKey)) return invalid('invalid-shape')
    habitIds.add(habit.id)
    habitNames.add(nameKey)
    habits.push(habit)
  }
  const habitsById = new Map(habits.map((habit) => [habit.id, habit]))
  const habitCheckins: HabitCheckin[] = []
  const checkinIds = new Set<string>()
  const cycleKeys = new Set<string>()
  for (const item of rawCheckins) {
    const record = parseHabitCheckinRecord(item, habitsById)
    if (record === null || checkinIds.has(record.id) || cycleKeys.has(record.cycleKey)) {
      return invalid('invalid-shape')
    }
    checkinIds.add(record.id)
    cycleKeys.add(record.cycleKey)
    habitCheckins.push(record)
  }

  const taskEvents: TaskEvent[] = []
  const eventIds = new Set<string>()
  const createRequestIds = new Set<string>()
  const createdTaskIds = new Set<string>()
  const lastEventByTask = new Map<string, TaskEvent>()
  for (const item of rawEvents) {
    const event = parseEvent(item)
    if (event === null || eventIds.has(event.id)) return invalid('invalid-shape')
    eventIds.add(event.id)
    if (event.kind === 'created') {
      const requestId = event.clientRequestId as string
      if (createRequestIds.has(requestId) || createdTaskIds.has(event.taskId)) {
        return invalid('invalid-shape')
      }
      createRequestIds.add(requestId)
      createdTaskIds.add(event.taskId)
    }
    taskEvents.push(event)
    lastEventByTask.set(event.taskId, event)
  }
  for (const task of tasks) {
    if (!createdTaskIds.has(task.id)) return invalid('invalid-shape')
    const lastEvent = lastEventByTask.get(task.id)
    if (
      lastEvent === undefined ||
      lastEvent.planning !== (task.todaySelectedAt !== null) ||
      lastEvent.todayMemberDayKey !== task.todayMemberDayKey ||
      JSON.stringify(lastEvent.snapshot) !== JSON.stringify(taskEventSnapshot(task, projects))
    ) {
      return invalid('invalid-shape')
    }
  }

  return {
    data: {
      version: 4,
      tasks,
      projects,
      habits,
      habitCheckins,
      taskEvents,
      migration: null,
    },
    ok: true,
    reason: null,
  }
}

function emptyTasksFileV4(): TasksFileV4 {
  return {
    version: 4,
    tasks: [],
    projects: [],
    habits: [],
    habitCheckins: [],
    taskEvents: [],
    migration: null,
  }
}

function cloneTasksFileV4(data: TasksFileV4): TasksFileV4 {
  return structuredClone(data)
}

function validateNextData(next: TasksFileV4): { data: TasksFileV4; text: string } {
  const text = `${JSON.stringify(next, null, 2)}\n`
  const parsed = parseTasksFileV4(text)
  if (!parsed.ok || parsed.data === null) {
    throw new Error(`TASKS_V4_INVALID_WRITE: ${String(parsed.reason)}`)
  }
  return { data: parsed.data, text }
}

export const TASK_DELETE_UNDO_MS_V4 = 30_000

function normalizeCreateRequest(
  input: TaskCreateV4Input,
  now: Timestamp,
): NormalizedTaskCreateRequest {
  if (
    typeof input.clientRequestId !== 'string' ||
    input.clientRequestId.length < 8 ||
    input.clientRequestId.length > 128
  ) {
    throw new Error('TASK_CREATE_REQUEST_ID_INVALID: clientRequestId 必须为 8–128 字符')
  }
  if (typeof input.addToToday !== 'boolean') {
    throw new Error('TASK_CREATE_ADD_TO_TODAY_INVALID: addToToday 必须是 boolean')
  }
  const normalized = createTask(input, now, '__normalize__')
  return {
    title: normalized.title,
    category: normalized.category,
    projectId: normalized.projectId,
    importance: normalized.importance,
    dueAt: normalized.dueAt,
    note: normalized.note,
    reminderLeadMinOverride: normalized.reminderLeadMinOverride,
    addToToday: input.addToToday,
  }
}

function sameCreateRequest(
  left: NormalizedTaskCreateRequest,
  right: NormalizedTaskCreateRequest,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function isCurrentTodayMember(task: TaskV4, now: Timestamp): boolean {
  if (task.loggedAt !== null || task.archivedAt !== null) return false
  const todayKey = dayKeyOf(now)
  if (task.status === 'done') return task.todayMemberDayKey === todayKey
  return task.todaySelectedAt !== null
}

function projectNameForTask(task: TaskV4, projects: readonly Project[]): string | null {
  if (task.projectId === null) return null
  if (task.loggedAt !== null) return task.loggedProjectName
  const project = projects.find((item) => item.id === task.projectId)
  if (project === undefined) throw new Error('PROJECT_NOT_FOUND: 任务所属项目不存在')
  return project.name
}

function taskEventSnapshot(task: TaskV4, projects: readonly Project[]): TaskEventSnapshot {
  return {
    title: task.title,
    category: task.category,
    projectId: task.projectId,
    projectName: projectNameForTask(task, projects),
    importance: task.importance,
    dueAt: task.dueAt,
    note: task.note,
    status: task.status,
    completedAt: task.completedAt,
    archivedAt: task.archivedAt,
    loggedAt: task.loggedAt,
  }
}

function makeTaskEvent(input: {
  id: string
  task: TaskV4
  projects: readonly Project[]
  kind: TaskEventKind
  now: Timestamp
  planning: boolean
  todayMemberDayKey: DayKey | null
  clientRequestId?: string
  createRequest?: NormalizedTaskCreateRequest
}): TaskEvent {
  const dayKey = dayKeyOf(input.now)
  return {
    id: input.id,
    taskId: input.task.id,
    kind: input.kind,
    at: input.now,
    dayKey,
    dayStartAt: dayKeyStart(dayKey),
    dayEndAt: dayKeyEnd(dayKey),
    snapshot: taskEventSnapshot(input.task, input.projects),
    planning: input.planning,
    todayMemberDayKey: input.todayMemberDayKey,
    clientRequestId: input.clientRequestId ?? null,
    createRequest: input.createRequest ?? null,
  }
}

function assertTaskMutable(task: TaskV4): void {
  if (task.loggedAt !== null) {
    throw new Error('TASK_LOGGED_TERMINAL: 日志归档任务不可修改、删除或恢复')
  }
}

/**
 * 创建 v4 store。调用方必须先通过隔离门禁；本函数不会回退到 userData，也不做 v3 迁移。
 */
export function createTaskStoreV4(options: TaskStoreV4Options): TaskStoreV4 {
  const clock = options.now ?? Date.now
  const nextId = options.id ?? randomUUID
  let data = emptyTasksFileV4()
  let journal: TaskJournalIndex = buildTaskJournalIndex(data.taskEvents)
  let loadError: Error | null = null
  const deleted = new Map<string, { task: TaskV4; deletedDayKey: DayKey; expiresAt: Timestamp }>()

  try {
    const text = readFileSync(options.filePath, 'utf8')
    const parsed = parseTasksFileV4(text)
    if (!parsed.ok || parsed.data === null) {
      loadError = new Error(
        'TASKS_V4_PROTECTED: 隔离任务文件版本不受支持或结构损坏，已停止读写并保留原文件',
        { cause: new Error(String(parsed.reason)) },
      )
    } else {
      data = parsed.data
      journal = buildTaskJournalIndex(data.taskEvents)
    }
  } catch (error) {
    if (!(isPlainObject(error) && error['code'] === 'ENOENT')) {
      loadError = new Error('TASKS_V4_PROTECTED: 无法读取隔离任务文件，已停止读写', {
        cause: error,
      })
    }
  }

  const assertReadable = (): void => {
    if (loadError !== null) throw loadError
  }

  const commitData = (next: TasksFileV4): void => {
    assertReadable()
    const validated = validateNextData(next)
    const tmpPath = `${options.filePath}.tmp`
    let createdTmp = false
    try {
      writeFileSync(tmpPath, validated.text, { encoding: 'utf8', flag: 'wx' })
      createdTmp = true
      renameSync(tmpPath, options.filePath)
    } catch (error) {
      if (createdTmp) {
        try {
          unlinkSync(tmpPath)
        } catch {
          // 只清理由本次进程独占创建的普通临时文件；绝不递归删除未知路径。
        }
      }
      throw new Error('TASKS_V4_SAVE_FAILED: 本次修改未保存，内存与原文件保持不变', {
        cause: error,
      })
    }
    data = validated.data
    journal = buildTaskJournalIndex(data.taskEvents)
  }

  const findTask = (id: string): TaskV4 => {
    assertReadable()
    const task = data.tasks.find((item) => item.id === id)
    if (task === undefined) throw new Error('TASK_NOT_FOUND: 任务不存在')
    return task
  }

  const taskId = (): string => {
    const id = nextId()
    if (
      data.tasks.some((task) => task.id === id) ||
      data.taskEvents.some((event) => event.kind === 'created' && event.taskId === id)
    ) {
      throw new Error('TASK_ID_CONFLICT: 任务 ID 冲突，请重试')
    }
    return id
  }

  const eventId = (pending: readonly TaskEvent[] = []): string => {
    const id = nextId()
    if (
      data.taskEvents.some((event) => event.id === id) ||
      pending.some((event) => event.id === id)
    ) {
      throw new Error('TASK_EVENT_ID_CONFLICT: 事件 ID 冲突，请重试')
    }
    return id
  }

  const replaceTaskAndAppend = (task: TaskV4, event: TaskEvent): void => {
    commitData({
      ...data,
      tasks: data.tasks.map((item) => (item.id === task.id ? task : item)),
      taskEvents: [...data.taskEvents, event],
    })
  }

  const pruneDeleted = (now: Timestamp): void => {
    for (const [id, entry] of deleted) {
      if (now >= entry.expiresAt) deleted.delete(id)
    }
  }

  const findProject = (id: string): Project => {
    assertReadable()
    const project = data.projects.find((item) => item.id === id)
    if (project === undefined) throw new Error('PROJECT_NOT_FOUND: 项目不存在')
    return project
  }

  const findHabit = (id: string): Habit => {
    assertReadable()
    const habit = data.habits.find((item) => item.id === id)
    if (habit === undefined) throw new Error('HABIT_NOT_FOUND: 习惯不存在')
    return habit
  }

  const hasProjectName = (name: string, excludeId?: string): boolean =>
    data.projects.some(
      (project) => project.id !== excludeId && project.name.toLowerCase() === name.toLowerCase(),
    )

  const advanceAllHabits = (now: Timestamp): Habit[] => {
    let changed = false
    const next = data.habits.map((habit) => {
      const advanced = advanceHabit(habit, now)
      if (advanced !== habit) changed = true
      return advanced
    })
    return changed ? next : data.habits
  }

  const buildHabitSnapshot = (habit: Habit): HabitSnapshot => {
    const currentCheckin =
      data.habitCheckins.find(
        (record) => record.habitId === habit.id && record.cycleKey === habit.currentCycle.key,
      ) ?? null
    return {
      habit: structuredClone(habit),
      currentCheckin: currentCheckin === null ? null : structuredClone(currentCheckin),
    }
  }

  const nextEntityId = (kind: 'project' | 'habit' | 'checkin'): string => {
    const id = nextId()
    const conflict =
      kind === 'project'
        ? data.projects.some((item) => item.id === id)
        : kind === 'habit'
          ? data.habits.some((item) => item.id === id)
          : data.habitCheckins.some((item) => item.id === id)
    if (conflict) throw new Error(`${kind.toUpperCase()}_ID_CONFLICT: ID 冲突，请重试`)
    return id
  }

  const encodeHistoryCursor = (record: HabitCheckin): string =>
    Buffer.from(JSON.stringify({ startAt: record.cycle.startAt, id: record.id }), 'utf8').toString(
      'base64url',
    )

  const decodeHistoryCursor = (cursor: string): { startAt: Timestamp; id: string } | null => {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
      if (!isPlainObject(parsed)) return null
      const startAt = parsed['startAt']
      const id = parsed['id']
      if (!isTimestamp(startAt) || typeof id !== 'string' || id.length === 0) return null
      return { startAt, id }
    } catch {
      return null
    }
  }

  return {
    getData(): TasksFileV4 {
      assertReadable()
      return cloneTasksFileV4(data)
    },

    getSnapshot(input: TasksListInput, now: Timestamp = clock()): TasksSnapshot {
      assertReadable()
      if (
        input.scope === 'project' &&
        (input.projectId === undefined ||
          !data.projects.some((project) => project.id === input.projectId))
      ) {
        throw new Error('PROJECT_NOT_FOUND: 项目不存在')
      }
      let selected = data.tasks.filter((task) => task.loggedAt === null)
      if (input.scope === 'today') {
        selected = selected.filter((task) => isCurrentTodayMember(task, now))
      } else if (input.scope === 'project') {
        selected = selected.filter((task) => task.projectId === input.projectId)
        if (input.viewScope === 'today') {
          selected = selected.filter((task) => isCurrentTodayMember(task, now))
        }
      }
      if (input.category !== undefined && input.category !== null) {
        selected =
          input.category === 'project'
            ? selected.filter((task) => task.projectId !== null)
            : selected.filter((task) => task.category === input.category)
      }
      const viewCounts =
        input.view === undefined
          ? undefined
          : {
              ...computeViewCounts(selected, now),
              todayTotal: selected.filter((task) => isCurrentTodayMember(task, now)).length,
              todayDone: selected.filter(
                (task) => isCurrentTodayMember(task, now) && task.status === 'done',
              ).length,
              deferredCount: data.tasks.filter(
                (task) =>
                  task.loggedAt === null && task.status === 'todo' && task.archivedAt !== null,
              ).length,
            }
      const visible =
        input.view === undefined
          ? sortTasks(selected, now)
          : sortTasksForView(
              selected.filter((task) => matchesTaskView(task, input.view!)),
              input.view,
              now,
            )
      return {
        tasks: visible.map((task) => structuredClone(task) as TaskV4),
        stats: this.getStats(now),
        ...(viewCounts === undefined ? {} : { viewCounts }),
      }
    },

    getTasks(): readonly TaskV4[] {
      assertReadable()
      return data.tasks
        .filter((task) => task.loggedAt === null)
        .map((task) => structuredClone(task))
    },

    getTodayTasks(now: Timestamp = clock()): TaskV4[] {
      assertReadable()
      return data.tasks
        .filter((task) => isCurrentTodayMember(task, now))
        .map((task) => structuredClone(task))
    },

    replace(next: TasksFileV4): void {
      commitData(next)
      deleted.clear()
    },

    create(input: TaskCreateV4Input, now: Timestamp = clock()): TaskV4 {
      assertReadable()
      const normalized = normalizeCreateRequest(input, now)
      const previous = data.taskEvents.find(
        (event) => event.kind === 'created' && event.clientRequestId === input.clientRequestId,
      )
      if (previous !== undefined) {
        if (
          previous.createRequest === null ||
          !sameCreateRequest(previous.createRequest, normalized)
        ) {
          throw new Error('TASK_CREATE_REQUEST_CONFLICT: 同一 clientRequestId 的创建内容不同')
        }
        const existing = data.tasks.find((task) => task.id === previous.taskId)
        if (existing === undefined) {
          throw new Error('TASK_CREATE_ALREADY_DELETED: 该创建请求已完成，但任务已经删除')
        }
        return structuredClone(existing)
      }

      if (
        normalized.projectId !== null &&
        !data.projects.some((project) => project.id === normalized.projectId)
      ) {
        throw new Error('PROJECT_NOT_FOUND: 项目不存在')
      }
      const id = taskId()
      const base = createTask(input, now, id)
      const todayKey = dayKeyOf(now)
      const task: TaskV4 = {
        ...base,
        todayPinnedDayKey: null,
        todaySelectedAt: input.addToToday ? now : null,
        todayMemberDayKey: input.addToToday ? todayKey : null,
        loggedAt: null,
        loggedProjectName: null,
      }
      const pending: TaskEvent[] = []
      pending.push(
        makeTaskEvent({
          id: eventId(pending),
          task,
          projects: data.projects,
          kind: 'created',
          now,
          planning: false,
          todayMemberDayKey: null,
          clientRequestId: input.clientRequestId,
          createRequest: normalized,
        }),
      )
      if (input.addToToday) {
        pending.push(
          makeTaskEvent({
            id: eventId(pending),
            task,
            projects: data.projects,
            kind: 'planned',
            now,
            planning: true,
            todayMemberDayKey: todayKey,
          }),
        )
      }
      commitData({
        ...data,
        tasks: [...data.tasks, task],
        taskEvents: [...data.taskEvents, ...pending],
      })
      return structuredClone(task)
    },

    update(input: TaskUpdateInput, now: Timestamp = clock()): TaskV4 {
      const current = findTask(input.id)
      assertTaskMutable(current)
      if (current.projectId !== null && input.patch.category !== undefined) {
        throw new Error('PROJECT_TASK_CATEGORY_LOCKED: 项目任务不支持修改分类')
      }
      const patched = applyTaskPatch(current, input.patch, now)
      const next: TaskV4 = {
        ...patched,
        todayPinnedDayKey: null,
        todaySelectedAt: current.todaySelectedAt,
        todayMemberDayKey: current.todayMemberDayKey,
        loggedAt: null,
        loggedProjectName: null,
      }
      const changed = JSON.stringify(next) !== JSON.stringify(current)
      if (!changed) return structuredClone(current)
      const event = makeTaskEvent({
        id: eventId(),
        task: next,
        projects: data.projects,
        kind: 'updated',
        now,
        planning: next.todaySelectedAt !== null,
        todayMemberDayKey: next.todayMemberDayKey,
      })
      replaceTaskAndAppend(next, event)
      return structuredClone(next)
    },

    setToday(input: TaskSetTodayInput, now: Timestamp = clock()): TaskV4 {
      const current = findTask(input.id)
      assertTaskMutable(current)
      if (current.archivedAt !== null) {
        throw new Error('TASK_NOT_ACTIVE: 搁置任务需先恢复再加入今日')
      }
      const selected = isCurrentTodayMember(current, now)
      if (selected === input.selected) return structuredClone(current)
      const todayKey = dayKeyOf(now)
      const next: TaskV4 = input.selected
        ? {
            ...current,
            todaySelectedAt: current.status === 'todo' ? now : null,
            todayMemberDayKey: todayKey,
            updatedAt: now,
          }
        : {
            ...current,
            todaySelectedAt: null,
            todayMemberDayKey: null,
            updatedAt: now,
          }
      const event = makeTaskEvent({
        id: eventId(),
        task: next,
        projects: data.projects,
        kind: input.selected ? 'planned' : 'unplanned',
        now,
        planning: next.todaySelectedAt !== null,
        todayMemberDayKey: next.todayMemberDayKey,
      })
      replaceTaskAndAppend(next, event)
      return structuredClone(next)
    },

    setDone(input: TaskToggleInput, now: Timestamp = clock()): TaskV4 {
      const current = findTask(input.id)
      assertTaskMutable(current)
      if (current.archivedAt !== null) {
        throw new Error('TASK_NOT_ACTIVE: 搁置任务需先恢复再完成')
      }
      const done = input.done ?? current.status !== 'done'
      if ((current.status === 'done') === done) return structuredClone(current)
      const todayKey = dayKeyOf(now)
      const memberToday = isCurrentTodayMember(current, now)
      const base = setTaskDone(current, done, now)
      const next: TaskV4 = {
        ...base,
        todayPinnedDayKey: null,
        todaySelectedAt: done ? null : memberToday ? now : null,
        todayMemberDayKey: memberToday ? todayKey : null,
        loggedAt: null,
        loggedProjectName: null,
      }
      const event = makeTaskEvent({
        id: eventId(),
        task: next,
        projects: data.projects,
        kind: done ? 'completed' : 'reopened',
        now,
        planning: next.todaySelectedAt !== null,
        todayMemberDayKey: next.todayMemberDayKey,
      })
      replaceTaskAndAppend(next, event)
      return structuredClone(next)
    },

    setArchived(id: string, archived: boolean, now: Timestamp = clock()): TaskV4 {
      const current = findTask(id)
      assertTaskMutable(current)
      const base = applyTaskArchived(current, archived, now)
      if (base === current) return structuredClone(current)
      const next: TaskV4 = {
        ...base,
        todayPinnedDayKey: null,
        todaySelectedAt: null,
        todayMemberDayKey: null,
        loggedAt: null,
        loggedProjectName: null,
      }
      const event = makeTaskEvent({
        id: eventId(),
        task: next,
        projects: data.projects,
        kind: archived ? 'deferred' : 'resumed',
        now,
        planning: false,
        todayMemberDayKey: null,
      })
      replaceTaskAndAppend(next, event)
      return structuredClone(next)
    },

    remove(id: string, now: Timestamp = clock()): void {
      const current = findTask(id)
      assertTaskMutable(current)
      const event = makeTaskEvent({
        id: eventId(),
        task: current,
        projects: data.projects,
        kind: 'deleted',
        now,
        planning: false,
        todayMemberDayKey: null,
      })
      commitData({
        ...data,
        tasks: data.tasks.filter((task) => task.id !== id),
        taskEvents: [...data.taskEvents, event],
      })
      pruneDeleted(now)
      deleted.set(id, {
        task: structuredClone(current),
        deletedDayKey: dayKeyOf(now),
        expiresAt: now + TASK_DELETE_UNDO_MS_V4,
      })
    },

    restore(id: string, now: Timestamp = clock()): TaskV4 {
      assertReadable()
      pruneDeleted(now)
      const entry = deleted.get(id)
      if (entry === undefined) {
        throw new Error('TASK_RESTORE_EXPIRED: 删除已超过 30 秒、进程已重启或任务已恢复')
      }
      if (data.tasks.some((task) => task.id === id)) {
        throw new Error('TASK_RESTORE_CONFLICT: 任务已存在，无法重复恢复')
      }
      if (
        entry.task.projectId !== null &&
        !data.projects.some((project) => project.id === entry.task.projectId)
      ) {
        throw new Error('PROJECT_NOT_FOUND: 任务所属项目已删除，无法恢复')
      }
      const sameDay = entry.deletedDayKey === dayKeyOf(now)
      const restored: TaskV4 = sameDay
        ? structuredClone(entry.task)
        : {
            ...entry.task,
            todaySelectedAt: null,
            todayMemberDayKey: null,
          }
      const event = makeTaskEvent({
        id: eventId(),
        task: restored,
        projects: data.projects,
        kind: 'restored',
        now,
        planning: restored.todaySelectedAt !== null,
        todayMemberDayKey: restored.todayMemberDayKey,
      })
      commitData({
        ...data,
        tasks: [...data.tasks, restored],
        taskEvents: [...data.taskEvents, event],
      })
      deleted.delete(id)
      return structuredClone(restored)
    },

    getStats(now: Timestamp = clock()): TaskStats {
      assertReadable()
      const active = data.tasks.filter((task) => task.loggedAt === null && task.archivedAt === null)
      const today = active.filter((task) => isCurrentTodayMember(task, now))
      return {
        todayKey: dayKeyOf(now),
        todayTotal: today.length,
        todayDone: today.filter((task) => task.status === 'done').length,
        overdue: active.filter((task) => isTaskOverdue(task, now)).length,
        totalTodo: active.filter((task) => task.status === 'todo').length,
      }
    },

    consumeReminder(input): TaskV4 {
      const current = findTask(input.id)
      assertTaskMutable(current)
      if (current.status !== 'todo' || current.archivedAt !== null || current.dueAt === null) {
        throw new Error('TASK_NOT_ACTIVE: 任务当前不可提醒')
      }
      const state = { ...current.reminderState, dueAt: current.dueAt }
      if (input.phase === 'soon' && state.soonConsumedAt !== null) {
        return structuredClone(current)
      }
      if (input.phase === 'due' && state.dueConsumedAt !== null) {
        return structuredClone(current)
      }
      const next: TaskV4 = {
        ...current,
        remindedAt: input.at,
        reminderState: markReminderConsumed(state, input.phase, input.at),
      }
      commitData({
        ...data,
        tasks: data.tasks.map((task) => (task.id === next.id ? next : task)),
      })
      return structuredClone(next)
    },

    getProjects(): readonly Project[] {
      assertReadable()
      return structuredClone(data.projects)
    },

    createProject(input: ProjectCreateInput, now: Timestamp = clock()): Project {
      assertReadable()
      const name = normalizeProjectName(input.name)
      if (name === null) throw new Error('项目名称不能为空')
      if (hasProjectName(name)) throw new Error('项目名称已存在')
      const project: Project = {
        id: nextEntityId('project'),
        name,
        note: normalizeProjectNote(input.note),
        createdAt: now,
        updatedAt: now,
      }
      commitData({ ...data, projects: [...data.projects, project] })
      return structuredClone(project)
    },

    updateProject(input: ProjectUpdateInput, now: Timestamp = clock()): Project {
      const current = findProject(input.id)
      let name = current.name
      if (input.patch.name !== undefined) {
        const normalized = normalizeProjectName(input.patch.name)
        if (normalized === null) throw new Error('项目名称不能为空')
        if (hasProjectName(normalized, current.id)) throw new Error('项目名称已存在')
        name = normalized
      }
      const note =
        input.patch.note === undefined ? current.note : normalizeProjectNote(input.patch.note)
      const next: Project = { ...current, name, note, updatedAt: now }
      const nextProjects = data.projects.map((project) => (project.id === next.id ? next : project))
      const pending: TaskEvent[] = []
      if (name !== current.name) {
        for (const task of data.tasks) {
          if (task.projectId !== current.id || task.loggedAt !== null) continue
          pending.push(
            makeTaskEvent({
              id: eventId(pending),
              task,
              projects: nextProjects,
              kind: 'updated',
              now,
              planning: task.todaySelectedAt !== null,
              todayMemberDayKey: task.todayMemberDayKey,
            }),
          )
        }
      }
      commitData({
        ...data,
        projects: nextProjects,
        taskEvents: [...data.taskEvents, ...pending],
      })
      return structuredClone(next)
    },

    reorderProjects(ids: readonly string[]): void {
      assertReadable()
      if (ids.length !== data.projects.length || new Set(ids).size !== ids.length) {
        throw new Error('PROJECT_ORDER_INVALID: 项目顺序已变化，请刷新后重试')
      }
      const next = ids.map(findProject)
      if (next.every((project, index) => project.id === data.projects[index]?.id)) return
      commitData({ ...data, projects: next })
    },

    removeProject(id: string): void {
      const project = findProject(id)
      if (data.tasks.some((task) => task.projectId === id && task.loggedAt === null)) {
        throw new Error('PROJECT_NOT_EMPTY: 项目下仍有任务，无法删除')
      }
      commitData({
        ...data,
        projects: data.projects.filter((item) => item.id !== project.id),
      })
    },

    listHabits(now: Timestamp = clock()): HabitSnapshot[] {
      assertReadable()
      const next = advanceAllHabits(now)
      if (next !== data.habits) commitData({ ...data, habits: next })
      return data.habits.map((habit) => buildHabitSnapshot(habit))
    },

    createHabit(input: HabitCreateInput, now: Timestamp = clock()): HabitSnapshot {
      assertReadable()
      const name = normalizeHabitName(input.name)
      if (name === null) throw new Error('习惯名称不能为空')
      if (!isHabitSchedule(input.schedule)) throw new Error('习惯周期不合法')
      if (data.habits.some((habit) => habit.name.toLowerCase() === name.toLowerCase())) {
        throw new Error('习惯名称已存在')
      }
      const id = nextEntityId('habit')
      const { revision, cycle } = buildInitialHabitCycle(id, input.schedule, now)
      const habit: Habit = {
        id,
        name,
        note: normalizeHabitNote(input.note),
        createdAt: now,
        updatedAt: now,
        scheduleRevisions: [revision],
        currentCycle: cycle,
        pendingSchedule: null,
      }
      commitData({ ...data, habits: [...data.habits, habit] })
      return buildHabitSnapshot(habit)
    },

    updateHabit(input: HabitUpdateInput, now: Timestamp = clock()): HabitSnapshot {
      assertReadable()
      const advanced = advanceAllHabits(now)
      const current = advanced.find((habit) => habit.id === input.id)
      if (current === undefined) throw new Error('HABIT_NOT_FOUND: 习惯不存在')
      let name = current.name
      if (input.patch.name !== undefined) {
        const normalized = normalizeHabitName(input.patch.name)
        if (normalized === null) throw new Error('习惯名称不能为空')
        if (
          advanced.some(
            (habit) =>
              habit.id !== current.id && habit.name.toLowerCase() === normalized.toLowerCase(),
          )
        ) {
          throw new Error('习惯名称已存在')
        }
        name = normalized
      }
      const note =
        input.patch.note === undefined ? current.note : normalizeHabitNote(input.patch.note)
      let pendingSchedule = current.pendingSchedule
      if (input.patch.schedule !== undefined) {
        if (!isHabitSchedule(input.patch.schedule)) throw new Error('习惯周期不合法')
        pendingSchedule = planScheduleChange(current, input.patch.schedule, now)
        if (isSameSchedule(current.currentCycle.schedule, input.patch.schedule)) {
          pendingSchedule = null
        }
      }
      const next: Habit = {
        ...current,
        name,
        note,
        updatedAt: now,
        pendingSchedule,
      }
      commitData({
        ...data,
        habits: advanced.map((habit) => (habit.id === next.id ? next : habit)),
      })
      return buildHabitSnapshot(next)
    },

    deleteHabit(id: string): void {
      const habit = findHabit(id)
      if (data.habitCheckins.some((record) => record.habitId === habit.id)) {
        throw new Error('HABIT_HAS_HISTORY: 习惯已有打卡记录，不能删除')
      }
      commitData({ ...data, habits: data.habits.filter((item) => item.id !== habit.id) })
    },

    checkinHabit(input: HabitCheckinInput, now: Timestamp = clock()): HabitCheckinResult {
      assertReadable()
      const advanced = advanceAllHabits(now)
      const habit = advanced.find((item) => item.id === input.habitId)
      if (habit === undefined) throw new Error('HABIT_NOT_FOUND: 习惯不存在')
      const existing = data.habitCheckins.find(
        (record) => record.habitId === habit.id && record.cycleKey === input.cycleKey,
      )
      if (existing !== undefined) {
        if (advanced !== data.habits) commitData({ ...data, habits: advanced })
        return {
          record: structuredClone(existing),
          habit: buildHabitSnapshot(habit),
          isNew: false,
        }
      }
      if (input.cycleKey !== habit.currentCycle.key) {
        throw new Error('CYCLE_CHANGED: 打卡周期已变化，请刷新后重试')
      }
      if (now < habit.createdAt) {
        throw new Error('CLOCK_BEFORE_CURRENT_CYCLE: 系统时间早于习惯创建时间，暂不可打卡')
      }
      const record: HabitCheckin = {
        id: nextEntityId('checkin'),
        habitId: habit.id,
        cycleKey: habit.currentCycle.key,
        cycle: structuredClone(habit.currentCycle),
        checkedAt: now,
        note: normalizeHabitCheckinNote(input.note),
      }
      commitData({
        ...data,
        habits: advanced,
        habitCheckins: [...data.habitCheckins, record],
      })
      return { record: structuredClone(record), habit: buildHabitSnapshot(habit), isNew: true }
    },

    listHabitHistory(input: HabitHistoryInput): HabitHistoryPage {
      const habit = findHabit(input.habitId)
      const limit = Math.min(
        HABIT_HISTORY_MAX_LIMIT,
        Math.max(1, input.limit ?? HABIT_HISTORY_DEFAULT_LIMIT),
      )
      const sorted = data.habitCheckins
        .filter((record) => record.habitId === habit.id)
        .sort((left, right) => {
          if (left.cycle.startAt !== right.cycle.startAt) {
            return right.cycle.startAt - left.cycle.startAt
          }
          return left.id.localeCompare(right.id)
        })
      let offset = 0
      if (input.cursor !== undefined) {
        const cursor = decodeHistoryCursor(input.cursor)
        if (cursor === null) throw new Error('历史游标无效')
        const index = sorted.findIndex(
          (record) => record.cycle.startAt === cursor.startAt && record.id === cursor.id,
        )
        if (index < 0) throw new Error('历史游标无效')
        offset = index + 1
      }
      const page = sorted.slice(offset, offset + limit)
      const last = page.at(-1)
      return {
        records: structuredClone(page),
        nextCursor:
          last !== undefined && offset + page.length < sorted.length
            ? encodeHistoryCursor(last)
            : null,
      }
    },

    log(id: string, now: Timestamp = clock()): TaskV4 {
      const current = findTask(id)
      if (current.loggedAt !== null) return structuredClone(current)
      if (current.archivedAt !== null) {
        throw new Error('TASK_NOT_ACTIVE: 搁置任务不可归档到日志')
      }
      if (current.status !== 'done' && (current.dueAt === null || current.dueAt >= now)) {
        throw new Error('TASK_LOG_INELIGIBLE: 仅已完成或已逾期任务可归档到日志')
      }
      const next: TaskV4 = {
        ...current,
        todaySelectedAt: null,
        todayMemberDayKey: null,
        archivedAt: null,
        loggedAt: now,
        loggedProjectName: projectNameForTask(current, data.projects),
        updatedAt: now,
      }
      const event = makeTaskEvent({
        id: eventId(),
        task: next,
        projects: data.projects,
        kind: 'logged',
        now,
        planning: false,
        todayMemberDayKey: null,
      })
      replaceTaskAndAppend(next, event)
      return structuredClone(next)
    },

    getJournalMonth(monthKey: string, now: Timestamp = clock()) {
      assertReadable()
      return journal.getMonth(monthKey, dayKeyOf(now))
    },

    getJournalDay(input, now: Timestamp = clock()) {
      assertReadable()
      return journal.getDay({ ...input, throughDayKey: dayKeyOf(now) })
    },

    flush(): void {},
  }
}
