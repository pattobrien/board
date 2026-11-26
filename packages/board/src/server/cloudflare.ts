import { a2 } from './a2.ts'
import type { Backend, BoardBinding } from './backend.ts'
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
  let binding: BoardBinding | null = null
  const files = bucket
    ? r2Blob(bucket, {
        prefix: kept(storage, 'files', () => crypto.randomUUID()),
        secret: kept(storage, 'uploads', () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))),
        url: () => binding?.url() ?? null,
      })
    : null
  const scheduler = alarmScheduler(storage)
  const { scheduler: _callback, bind, ...backend } = a2({ store: durable(storage), scheduler, ...(files ? { blob: files.blob } : {}) })
  scheduler.resume().catch((error: unknown) => console.error("[board] the board's alarm isn't armed:", error))
  return {
    ...backend,
    routes: files ? [files.upload] : [],
    bind(given) {
      binding = given
      bind(given)
    },
    alarm: () => scheduler.alarm(),
  }
}
