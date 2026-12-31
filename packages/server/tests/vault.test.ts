import { createCipheriv, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MemoryVaultStore, Vault, VaultError } from '../src/index.ts'
import type { KeyWrapper } from '../src/index.ts'

const key = randomBytes(32)

describe('Vault', () => {
  it('keeps a secret encrypted and gives it back', async () => {
    const store = new MemoryVaultStore()
    const vault = new Vault({ key, store })
    await vault.put('anthropic', 'sk-ant-secret')
    expect(await vault.reveal('anthropic')).toBe('sk-ant-secret')
    expect(await vault.has('anthropic')).toBe(true)
    expect(await vault.list()).toEqual(['anthropic'])
    const sealed = await store.get('anthropic')
    expect(sealed).not.toBeNull()
    expect(sealed).not.toContain('sk-ant-secret')
    expect(JSON.parse(sealed ?? '{}')).toMatchObject({ v: 1, alg: 'A256GCM' })
  })

  it('gives null for a secret that it does not have', async () => {
    expect(await new Vault({ key }).reveal('missing')).toBeNull()
  })

  it('uses a new IV for each secret and for each data key', async () => {
    const store = new MemoryVaultStore()
    const vault = new Vault({ key, store })
    /** The IV of the secret, and the IV of its wrapped data key. */
    const ivsOf = async (name: string) => {
      const sealed = JSON.parse((await store.get(name)) ?? '{}') as { iv: string; key: string }
      return [sealed.iv, (JSON.parse(sealed.key) as { iv: string }).iv]
    }
    await vault.put('a', 'same')
    await vault.put('b', 'same')
    const ivs = [...(await ivsOf('a')), ...(await ivsOf('b'))]
    expect(ivs.map(iv => Buffer.from(iv, 'base64').byteLength)).toEqual([12, 12, 12, 12])
    expect(new Set(ivs).size).toBe(4)
  })

  it('refuses a sealed value that was changed', async () => {
    const store = new MemoryVaultStore()
    const vault = new Vault({ key, store })
    await vault.put('a', 'secret')
    const sealed = JSON.parse((await store.get('a')) ?? '{}') as { data: string }
    const bytes = Buffer.from(sealed.data, 'base64')
    bytes[0] = (bytes[0] ?? 0) ^ 1
    await store.set('a', JSON.stringify({ ...sealed, data: bytes.toString('base64') }))
    await expect(vault.reveal('a')).rejects.toBeInstanceOf(VaultError)
  })

  it('refuses a sealed value that was moved to another name', async () => {
    const store = new MemoryVaultStore()
    const vault = new Vault({ key, store })
    await vault.put('a', 'secret')
    await store.set('b', (await store.get('a')) ?? '')
    await expect(vault.reveal('b')).rejects.toBeInstanceOf(VaultError)
  })

  it('refuses a secret that another key sealed', async () => {
    const store = new MemoryVaultStore()
    await new Vault({ key, store }).put('a', 'secret')
    await expect(new Vault({ key: randomBytes(32), store }).reveal('a')).rejects.toBeInstanceOf(
      VaultError,
    )
  })

  it('needs a key of 32 bytes', () => {
    expect(() => new Vault({ key: randomBytes(16) })).toThrow(VaultError)
  })

  it('wraps each data key with the KMS hook of the host', async () => {
    const wrapped: string[] = []
    const kms: KeyWrapper = {
      async wrap(dataKey) {
        const text = Buffer.from(dataKey).toString('base64')
        wrapped.push(text)
        return `kms:${text}`
      },
      async unwrap(text) {
        return Buffer.from(text.replace(/^kms:/, ''), 'base64')
      },
    }
    const vault = new Vault({ kms })
    await vault.put('a', 'secret')
    expect(wrapped).toHaveLength(1)
    expect(await vault.reveal('a')).toBe('secret')
  })

  it('resolves a credential reference', async () => {
    const vault = new Vault({ key, env: { OPENAI_API_KEY: 'sk-env' } })
    await vault.put('anthropic', 'sk-ant')
    expect(await vault.resolve('vault:anthropic')).toBe('sk-ant')
    expect(await vault.resolve('env:OPENAI_API_KEY')).toBe('sk-env')
    expect(await vault.resolve('vault:missing')).toBeNull()
    await expect(vault.resolve('kv:other')).rejects.toBeInstanceOf(VaultError)
  })

  it('deletes a secret', async () => {
    const vault = new Vault({ key })
    await vault.put('a', 'secret')
    expect(await vault.delete('a')).toBe(true)
    expect(await vault.reveal('a')).toBeNull()
  })
})

/** A KMS hook that does not encrypt, so a test can seal a value with its own data key. */
const plainKms: KeyWrapper = {
  async wrap(dataKey) {
    return Buffer.from(dataKey).toString('base64')
  },
  async unwrap(text) {
    return Buffer.from(text, 'base64')
  },
}

/** The secret `secret` with the name `a` and an IV of `size` bytes, in the format of the vault. */
function sealWithIv(size: number): string {
  const iv = randomBytes(size)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from('foreman-vault:v1:a'))
  const data = Buffer.concat([cipher.update('secret'), cipher.final()])
  const parts = { iv, tag: cipher.getAuthTag(), data, key }
  const texts = Object.entries(parts).map(([name, part]) => [name, part.toString('base64')])
  return JSON.stringify({ v: 1, alg: 'A256GCM', ...Object.fromEntries(texts) })
}

/** The first `size` bytes of a tag. A zero follows when `size` is 17. */
function resize(tag: string, size: number): string {
  return Buffer.concat([Buffer.from(tag, 'base64'), Buffer.alloc(1)], size).toString('base64')
}

const sizes = Array.from({ length: 17 }, (_, index) => index + 1)

/** The sizes whose sealed value opens. Each other size gives a VaultError. */
async function sizesThatOpen(vault: Vault, store: MemoryVaultStore, seal: (n: number) => string) {
  const open: number[] = []
  for (const size of sizes) {
    await store.set('a', seal(size))
    const result = await vault.reveal('a').catch((error: unknown) => error)
    if (result === 'secret') open.push(size)
    else expect(result).toBeInstanceOf(VaultError)
  }
  return open
}

describe('the format of a sealed value', () => {
  it('opens a secret that the vault sealed before', async () => {
    // The vault of commit 5094a0d sealed it with a host key of 32 bytes of 7.
    const sealed = String.raw`{"v":1,"alg":"A256GCM","key":"{\"iv\":\"AqwjKHGvFDx/DJHG\",\"tag\":\"I8+gm+sD/UqlUb0pLgKjIQ==\",\"data\":\"p0kpK7X79wSANY2OgoTIqdMkFO14aS2dkEox9sbb8dw=\"}","iv":"QTqp4Nl/sSEJWHNy","tag":"IrVjw2MmovLggSBiJmF7iQ==","data":"kEQ5xcYrO8swW0uDilM="}`
    const store = new MemoryVaultStore()
    await store.set('anthropic', sealed)
    const vault = new Vault({ key: Buffer.alloc(32, 7), store })
    expect(await vault.reveal('anthropic')).toBe('sk-test-secret')
  })

  it('has a tag of 16 bytes for the secret and for the data key', async () => {
    const store = new MemoryVaultStore()
    const vault = new Vault({ key, store })
    await vault.put('a', 'secret')
    const sealed = JSON.parse((await store.get('a')) ?? '{}') as { key: string; tag: string }
    const wrapped = JSON.parse(sealed.key) as { tag: string }
    const secretTag = (size: number) => JSON.stringify({ ...sealed, tag: resize(sealed.tag, size) })
    const keyTag = (size: number) =>
      JSON.stringify({
        ...sealed,
        key: JSON.stringify({ ...wrapped, tag: resize(wrapped.tag, size) }),
      })
    expect(await sizesThatOpen(vault, store, secretTag)).toEqual([16])
    expect(await sizesThatOpen(vault, store, keyTag)).toEqual([16])
  })

  it('has an IV of 12 bytes', async () => {
    const store = new MemoryVaultStore()
    const vault = new Vault({ kms: plainKms, store })
    expect(await sizesThatOpen(vault, store, sealWithIv)).toEqual([12])
  })
})
