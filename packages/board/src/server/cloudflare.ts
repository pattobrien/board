import { a2 } from './a2.ts'
import type { Backend } from './backend.ts'
import { r2Blob, type R2 } from './r2-blob.ts'
import { alarmScheduler, type AlarmStorage } from '../scheduler/alarm.ts'
import { durable } from '../store/durable.ts'

export type CloudflareStorage = AlarmStorage

export type CloudflareBucket = R2

export type CloudflareOptions = {
  storage: CloudflareStorage
  bucket?: CloudflareBucket
}

export type CloudflareBackend = Backend & {
  alarm(): Promise<void>
}

const SCHEMA = `
create table if not exists board_cloudflare (
  key   text not null primary key,
  value text not null
) strict;
`

function kept(storage: CloudflareStorage, key: string, make: () => string): string {
  storage.sql.exec('insert into board_cloudflare (key, value) values (?, ?) on conflict (key) do nothing', key, make())
  return String(storage.sql.exec('select value from board_cloudflare where key = ?', key).toArray()[0]?.value)
}

export function cloudflare(options: CloudflareOptions): CloudflareBackend {
  const { storage, bucket } = options
  storage.sql.exec(SCHEMA)
  const scheduler = alarmScheduler(storage)
  const { scheduler: _callback, ...backend } = a2({
    store: durable(storage),
    scheduler,
    ...(bucket ? { blob: r2Blob(bucket, kept(storage, 'files', () => crypto.randomUUID())) } : {}),
  })
  scheduler.resume().catch((error: unknown) => console.error("[board] the board's alarm isn't armed:", error))
  return { ...backend, alarm: () => scheduler.alarm() }
}
