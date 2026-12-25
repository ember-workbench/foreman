import { describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { listen } from '../src/index.ts'
import { testServer } from './helpers.ts'

describe('listen', () => {
  it('serves the app on Node, on a free port of the loopback interface', async () => {
    const server = testServer()
    const listening = await listen(server, { port: 0, hostname: '127.0.0.1' })
    try {
      expect(listening.url).toBe(`http://127.0.0.1:${listening.port}`)
      const response = await fetch(`${listening.url}/foreman/version`)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ versions: [1] })
    } finally {
      await listening.close()
    }
  })

  it('rejects when the port is in use', async () => {
    const listening = await listen(testServer(), { port: 0, hostname: '127.0.0.1' })
    try {
      const second = listen(testServer(), { port: listening.port, hostname: '127.0.0.1' })
      await expect(second).rejects.toThrow('EADDRINUSE')
    } finally {
      await listening.close()
    }
  })
})

describe('listen with WebSocket', () => {
  it('makes its own WebSocket server, so a client can open the Dovetail ws route', async () => {
    const server = testServer()
    const listening = await listen(server, { port: 0, hostname: '127.0.0.1' })
    try {
      const url = `ws://127.0.0.1:${listening.port}/foreman/dovetail/ws`
      const opened = await new Promise<boolean>(resolve => {
        const socket = new WebSocket(url)
        socket.on('open', () => {
          socket.close()
          resolve(true)
        })
        socket.on('error', () => resolve(false))
      })
      expect(opened).toBe(true)
    } finally {
      await listening.close()
    }
  })
})
