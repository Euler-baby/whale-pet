import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const root = mkdtempSync(join(tmpdir(), 'whale-contract-'))
const files = [
  'scripts/check-state.mjs',
  'scripts/contract-baseline.json',
  'package.json',
  'src/shared/ipc-version.ts',
  'src/shared/ipc-channels.ts',
  'src/shared/ipc.ts',
  'src/main/ipc.ts',
  'src/main/services/task-store-v4.ts',
  'src/preload/index.ts',
  'src/renderer/src/App.tsx',
  'src/renderer/src/tasks/TaskApp.tsx',
  'src/renderer/src/settings/SettingsApp.tsx',
  'README.md',
  'AGENTS.md',
  'docs/NEXT-SESSION.md',
  'docs/qa-checklist.md',
]
function check(expected, label) {
  const result = spawnSync(process.execPath, [join(root, 'scripts/check-state.mjs')], {
    encoding: 'utf8',
  })
  assert.equal(result.status === 0, expected, `${label}: ${result.stdout}${result.stderr}`)
  console.log(`[contract-test] ${label}: ${expected ? 'accepted' : 'rejected'}`)
}
try {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    cpSync(join(repo, file), join(root, file))
  }
  check(true, 'baseline')
  for (const [file, before, after, label] of [
    ['src/main/ipc.ts', 'IPC.focusPause,', 'IPC.focusGet,', 'focus pet write substitution'],
    ['src/main/ipc.ts', 'IPC.focusGet,', 'IPC.tasksOpen,', 'focus tasks read substitution'],
    [
      'src/main/ipc.ts',
      'IPC.windowResetPosition,\n  IPC.backupCreate,',
      'IPC.windowGetPlacement,\n  IPC.backupCreate,',
      'role substitution',
    ],
    [
      'src/main/ipc.ts',
      'IPC.backupRestoreNew,\n])',
      'IPC.windowGetPlacement,\n])',
      'backup sender permission substitution',
    ],
    [
      'src/preload/index.ts',
      'invoke(IPC.tasksOpen',
      'invoke(IPC.tasksList',
      'same-count channel substitution',
    ],
    ['README.md', 'IPC **3.3.0（51 invoke', 'IPC **2.2.0（36 invoke', 'README stale contract'],
    ['AGENTS.md', '当前里程碑：', '当前里程碑：269 单测 ', 'AGENTS stale test count'],
    [
      'docs/NEXT-SESSION.md',
      'IPC **3.3.0（51 invoke',
      'IPC **2.2.0（36 invoke',
      'handoff stale contract',
    ],
  ]) {
    const path = join(root, file)
    const original = readFileSync(path, 'utf8')
    const normalized = original.replaceAll('\r\n', '\n')
    assert(normalized.includes(before), `fixture anchor missing: ${label}`)
    writeFileSync(path, normalized.replace(before, after))
    check(false, label)
    writeFileSync(path, original)
  }
  check(true, 'restored')
} finally {
  // Only the isolated directory returned by mkdtemp is removed.
  rmSync(root, { recursive: true, force: true })
}
