// A turn and a session go on when a store, a client or a hook fails, and when a stop comes at a
// bad time.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LoopAgent } from '@foreman-ts/core'
import type { Provider } from '@foreman-ts/core'
import type { SessionEvent } from '@foreman-ts/protocol'
import { MemorySnapshotStore } from '../src/index.ts'
import { agentTurn, send, testServer, until } from './helpers.ts'
import type { TestServer } from './helpers.ts'

type Attributes = Record<string, unknown>

async function listOf(server: TestServer, path: string) {
  const sent = await send(server, 'GET', path)
  return (sent.body as { data: { id: string; attributes: Attributes }[] }).data
}

const down = () => new Error('The database is down')

/** Turns that end only when the test says so. */
function openRuns() {
  const ends: (() => void)[] = []
  return { ends, runTurn: () => new Promise<void>(resolve => ends.push(resolve)) }
}

describe('a store that fails', () => {
  afterEach(() => void vi.restoreAllMocks())

  it('loads the machine of a session again after a snapshot that failed', async () => {
    const snapshots = new MemorySnapshotStore()
    const server = testServer({ snapshots })
    vi.spyOn(snapshots, 'get').mockRejectedValueOnce(down())
    await expect(server.runtime.machineOf('s1')).rejects.toThrow('The database is down')
    expect((await server.runtime.machineOf('s1')).state.value).toBe('idle')
  })
})
