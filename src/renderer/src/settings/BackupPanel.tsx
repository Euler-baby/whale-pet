import { useRef, useState } from 'react'
import type { BackupSummary } from '@shared/types'

export default function BackupPanel({ disabled }: { disabled: boolean }) {
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const [inspection, setInspection] = useState<{ token: string; summary: BackupSummary } | null>(
    null,
  )
  const [result, setResult] = useState<{
    kind: 'backup' | 'restore'
    summary: BackupSummary
  } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const run = async (action: () => Promise<void>): Promise<void> => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      await action()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const create = (): void =>
    void run(async () => {
      setInspection(null)
      const response = await window.pet.createBackup()
      if (response.status === 'ok') setResult({ kind: 'backup', summary: response.summary })
    })
  const inspect = (): void =>
    void run(async () => {
      setInspection(null)
      const response = await window.pet.inspectBackup()
      if (response.status === 'ok') setInspection(response)
    })
  const restore = (): void =>
    void run(async () => {
      if (!inspection) return
      const token = inspection.token
      setInspection(null)
      const response = await window.pet.restoreBackupNew(token)
      if (response.status === 'ok') setResult({ kind: 'restore', summary: response.summary })
    })
  const cancelInspection = (): void =>
    void run(async () => {
      if (!inspection) return
      const token = inspection.token
      setInspection(null)
      await window.pet.restoreBackupNew(token, true)
    })

  const details = (entry: BackupSummary) => (
    <div className="backup-details">
      <small>
        {new Date(entry.createdAt).toLocaleString()} · 版本 {entry.appVersion}
      </small>
      <small>
        {entry.tasks} 项任务 · {entry.projects} 个项目 · {entry.habits} 个习惯 · {entry.checkins}{' '}
        次打卡 · {entry.events} 条事件
      </small>
      <small>{Math.ceil(entry.bytes / 1024)} KB</small>
      <span className="backup-path">{entry.directory}</span>
      {entry.warnings.map((warning) => (
        <small key={warning}>{warning}</small>
      ))}
    </div>
  )

  return (
    <section className="card backup-card" aria-label="数据与备份">
      <strong>数据与备份</strong>
      <small>
        备份任务、项目、打卡、日志、设置、有效窗口位置及已保存的专注记录。恢复到独立便携目录后，运行中的计时将暂停。
      </small>
      <div className="backup-actions">
        <button type="button" disabled={disabled || busy} onClick={create}>
          创建备份
        </button>
        <button type="button" disabled={disabled || busy} onClick={inspect}>
          选择备份恢复
        </button>
      </div>
      {busy ? <small role="status">正在处理，请稍候…</small> : null}
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      {inspection ? (
        <div className="backup-preview" aria-label="备份预检">
          <strong>备份校验通过</strong>
          {details(inspection.summary)}
          <div className="backup-actions">
            <button type="button" disabled={busy} onClick={restore}>
              确认恢复到新目录
            </button>
            <button type="button" disabled={busy} onClick={cancelInspection}>
              取消
            </button>
          </div>
        </div>
      ) : null}
      {result ? (
        <div className="backup-preview" role="status">
          <strong>{result.kind === 'backup' ? '备份成功' : '恢复目录已生成'}</strong>
          {details(result.summary)}
          {result.kind === 'restore' ? (
            <small>将兼容的便携版 EXE 放入上述目录，退出旧程序后启动即可使用恢复的数据。</small>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
