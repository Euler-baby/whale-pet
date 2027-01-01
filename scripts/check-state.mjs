import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const read = (path) => readFile(resolve(root, path), 'utf8')
const fail = (message) => {
  throw new Error(`[state] ${message}`)
}
const count = (text, pattern) => [...text.matchAll(pattern)].length

const [packageText, versionText, channelsText, contractText, mainText, preloadText] =
  await Promise.all([
    read('package.json'),
    read('src/shared/ipc-version.ts'),
    read('src/shared/ipc-channels.ts'),
    read('src/shared/ipc.ts'),
    read('src/main/ipc.ts'),
    read('src/preload/index.ts'),
  ])
const packageJson = JSON.parse(packageText)
const baseline = JSON.parse(await read('scripts/contract-baseline.json'))
const ipcVersion = versionText.match(/export const IPC_VERSION = '([^']+)'/)?.[1]
if (!ipcVersion) fail('无法读取 IPC_VERSION')

const channelValues = [...channelsText.matchAll(/:\s*'(pet:[^']+)'/g)].map((match) => match[1])
const eventCount = channelValues.filter((value) => value === 'pet:event').length
const invokeCount = channelValues.length - eventCount
const handlerCount = count(mainText, /\bhandle\(IPC\./g)
const mapBlock = contractText.match(/export interface IpcInvokeMap[\s\S]+?\n\}/)
if (!mapBlock) fail('无法读取 IpcInvokeMap')
const mapCount = count(mapBlock[0], /\[IPC\.[A-Za-z0-9]+\]:/g)
const schemaBlock = contractText.match(/export const IPC_INPUT_SCHEMAS[\s\S]+?satisfies\s*\{/)
if (!schemaBlock) fail('无法读取 IPC_INPUT_SCHEMAS')
const schemaCount = count(schemaBlock[0], /\[IPC\.[A-Za-z0-9]+\]:/g)
const preloadInvokeCount = count(preloadText, /invoke\(IPC\./g)
const keys = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]).sort()
const same = (label, actual, expected) => {
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...expected].sort())) {
    fail(`${label} 集合不一致: ${actual.join(', ')}`)
  }
}
const expectedKeys = keys(channelsText, /^\s*(\w+):\s*'pet:[^']+'/gm).filter(
  (key) => key !== 'event',
)
same('handler', keys(mainText, /\bhandle\(IPC\.(\w+)/g), expectedKeys)
same('map', keys(mapBlock[0], /\[IPC\.(\w+)\]:/g), expectedKeys)
same('schema', keys(schemaBlock[0], /\[IPC\.(\w+)\]:/g), expectedKeys)
same('preload', keys(preloadText, /invoke\(IPC\.(\w+)/g), expectedKeys)

if (packageJson.version !== baseline.app)
  fail(`应用版本应为 ${baseline.app}，实际 ${packageJson.version}`)
if (ipcVersion !== baseline.ipc) fail(`IPC 版本应为 ${baseline.ipc}，实际 ${ipcVersion}`)
if (invokeCount !== baseline.invoke || eventCount !== baseline.event) {
  fail(
    `通道数量应为 ${baseline.invoke} invoke + ${baseline.event} event，实际 ${invokeCount} + ${eventCount}`,
  )
}
const storeText = await read('src/main/services/task-store-v4.ts')
if (Number(storeText.match(/TASKS_FILE_VERSION_V4 = (\d+)/)?.[1]) !== baseline.tasks)
  fail('任务 schema 版本不一致')
if (handlerCount !== invokeCount) fail(`handler ${handlerCount} 与 invoke ${invokeCount} 不一致`)
if (mapCount !== invokeCount) fail(`IpcInvokeMap ${mapCount} 与 invoke ${invokeCount} 不一致`)
if (schemaCount !== invokeCount) fail(`schema ${schemaCount} 与 invoke ${invokeCount} 不一致`)
if (preloadInvokeCount !== invokeCount) {
  fail(`preload invoke ${preloadInvokeCount} 与契约 invoke ${invokeCount} 不一致`)
}

const petDeniedBlock = mainText.match(/export const PET_ROLE_DENIED_CHANNELS[\s\S]+?\n\]\)/)
if (!petDeniedBlock) fail('无法读取 pet 权限拒绝矩阵')
const settingsRoleBlock = mainText.match(/const SETTINGS_ROLE_CHANNELS[\s\S]+?\n\]\)/)
const taskRoleBlock = mainText.match(/const TASK_ROLE_CHANNELS[\s\S]+?\n\]\)/)
if (!settingsRoleBlock || count(settingsRoleBlock[0], /IPC\./g) !== 7) {
  fail('settings 权限白名单应为 7 条')
}
if (!taskRoleBlock || count(taskRoleBlock[0], /IPC\./g) !== 31) {
  fail('tasks 权限白名单应为 31 条')
}
const focusWrites = [
  'focusStart',
  'focusPause',
  'focusResume',
  'focusStop',
  'focusStartBreak',
  'focusUpdateDurations',
]
same('pet denied', keys(petDeniedBlock[0], /IPC\.(\w+)/g), [
  ...focusWrites,
  'tasksSetToday',
  'tasksLog',
  'journalMonth',
  'journalDay',
  'projectsReorder',
  'backupCreate',
  'backupInspect',
  'backupRestoreNew',
])
same('settings role', keys(settingsRoleBlock[0], /IPC\.(\w+)/g), [
  'appBootstrap',
  'settingsGet',
  'settingsUpdate',
  'windowResetPosition',
  'backupCreate',
  'backupInspect',
  'backupRestoreNew',
])
same('tasks role', keys(taskRoleBlock[0], /IPC\.(\w+)/g), [
  'appBootstrap',
  ...expectedKeys.filter(
    (key) => /^(tasks|projects|habits|journal|focus)/.test(key) && key !== 'tasksOpen',
  ),
])
for (const token of [
  'tasksSetToday',
  'tasksLog',
  'journalMonth',
  'journalDay',
  'projectsReorder',
  'backupCreate',
  'backupInspect',
  'backupRestoreNew',
]) {
  if (!petDeniedBlock[0].includes(`IPC.${token}`)) fail(`pet 权限拒绝矩阵缺少 ${token}`)
}
for (const method of [
  'getFocus',
  'startFocus',
  'pauseFocus',
  'resumeFocus',
  'stopFocus',
  'startBreak',
  'updateFocusDurations',
  'setTaskToday',
  'logTask',
  'getJournalMonth',
  'getJournalDay',
  'reorderProjects',
  'createBackup',
  'inspectBackup',
  'restoreBackupNew',
]) {
  if (!preloadText.includes(`${method}:`)) fail(`preload 缺少 ${method}`)
}

const rendererPaths = [
  'src/renderer/src/App.tsx',
  'src/renderer/src/settings/SettingsApp.tsx',
  'src/renderer/src/tasks/TaskApp.tsx',
]
for (const path of rendererPaths) {
  const text = await read(path)
  if (!text.includes('.then(assertCompatibleBootstrap)')) fail(`${path} 未执行精确版本握手`)
}

const currentDocs = ['AGENTS.md', 'README.md', 'docs/NEXT-SESSION.md', 'docs/qa-checklist.md']
for (const path of currentDocs) {
  const text = await read(path)
  if (!text.includes(baseline.app)) fail(`${path} 缺少当前应用版本`)
  if (!text.includes(baseline.ipc)) fail(`${path} 缺少当前 IPC 版本`)
}

// Explicit historical boundaries; current sections must use the active contract.
const oldFacts =
  /\b(?:3\.2\.0|44\s+invoke)\b|\b(?:2\.2\.0|36\s+invoke)\b|269\s*单测|tasks(?:\.json)?\s+\*?\*?v3\b/u
for (const path of currentDocs.slice(0, 3)) {
  const text = await read(path)
  const current = path === 'docs/NEXT-SESSION.md' ? text.split(/^---\s*$/m)[0] : text
  for (const line of current.split(/\r?\n/u)) {
    if (path === 'README.md' && /^> 一只常驻|^- 0\.4\.3 历史基线/u.test(line)) continue
    if (path === 'AGENTS.md' && /^> \*\*0\.4\.3 条件性内部验收通过/u.test(line)) continue
    if (oldFacts.test(line)) fail(`${path} 当前口径含历史数字: ${line.slice(0, 120)}`)
  }
}

console.log(
  `[state] OK app=${packageJson.version} ipc=${ipcVersion} channels=${invokeCount}+${eventCount} map=${mapCount} schemas=${schemaCount} preload=${preloadInvokeCount} handlers=${handlerCount} roles=pet-deny:14/settings:7/tasks:31`,
)
