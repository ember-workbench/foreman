// The secrets vault (ADR 0009): provider keys and tool secrets, encrypted at rest with
// AES-256-GCM. Each secret has its own data key. The host key (or the KMS hook of the host)
// wraps the data key. The name of the secret is the additional data of the cipher, so a sealed
// value does not open under another name. The server never sends a secret to a client.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export class VaultError extends Error {
  override readonly name = 'VaultError'
}

/** Where the sealed secrets stay. The values are JSON text, never the secret. */
export interface VaultStore {
  get(name: string): Promise<string | null>
  set(name: string, sealed: string): Promise<void>
  delete(name: string): Promise<boolean>
  list(): Promise<string[]>
}

export class MemoryVaultStore implements VaultStore {
  readonly #values = new Map<string, string>()

  async get(name: string): Promise<string | null> {
    return this.#values.get(name) ?? null
  }

  async set(name: string, sealed: string): Promise<void> {
    this.#values.set(name, sealed)
  }

  async delete(name: string): Promise<boolean> {
    return this.#values.delete(name)
  }

  async list(): Promise<string[]> {
    return [...this.#values.keys()].sort()
  }
}

/** The KMS hook of the host: it wraps and unwraps the data key of each secret. */
export interface KeyWrapper {
  wrap(dataKey: Uint8Array): Promise<string>
  unwrap(wrapped: string): Promise<Uint8Array>
}

export interface VaultOptions {
  /** The host key: 32 bytes. Give this or `kms`. */
  key?: Uint8Array
  /** The KMS hook of the host. */
  kms?: KeyWrapper
  store?: VaultStore
  /** The values of `env:<NAME>` references. Default: none. */
  env?: Record<string, string | undefined>
}

interface Sealed {
  v: 1
  alg: 'A256GCM'
  /** The wrapped data key. */
  key: string
  iv: string
  tag: string
  data: string
}

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const bytes = (text: string) => Buffer.from(text, 'base64')

function seal(key: Uint8Array, plain: Uint8Array, aad: string) {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const data = Buffer.concat([cipher.update(plain), cipher.final()])
  return { iv: b64(iv), tag: b64(cipher.getAuthTag()), data: b64(data) }
}

function open(key: Uint8Array, sealed: { iv: string; tag: string; data: string }, aad: string) {
  try {
    const iv = bytes(sealed.iv)
    const tag = bytes(sealed.tag)
    if (iv.byteLength !== IV_BYTES || tag.byteLength !== TAG_BYTES)
      throw new RangeError('The IV or the tag does not have the size of the format.')
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(bytes(sealed.data)), decipher.final()])
  } catch {
    throw new VaultError('The vault cannot open the secret: the key or the value is wrong.')
  }
}

/** A KeyWrapper on a host key, with AES-256-GCM. */
function hostKeyWrapper(key: Uint8Array): KeyWrapper {
  if (key.byteLength !== KEY_BYTES)
    throw new VaultError(`The vault key must have ${KEY_BYTES} bytes.`)
  const hostKey = Uint8Array.from(key)
  return {
    async wrap(dataKey) {
      return JSON.stringify(seal(hostKey, dataKey, 'foreman-vault:data-key'))
    },
    async unwrap(wrapped) {
      const parsed: unknown = JSON.parse(wrapped)
      if (!isSealedPart(parsed)) throw new VaultError('The wrapped key is not valid.')
      return open(hostKey, parsed, 'foreman-vault:data-key')
    },
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function isSealedPart(
  value: unknown,
): value is Record<string, unknown> & { iv: string; tag: string; data: string } {
  return (
    isRecord(value) &&
    typeof value['iv'] === 'string' &&
    typeof value['tag'] === 'string' &&
    typeof value['data'] === 'string'
  )
}

function parseSealed(text: string): Sealed {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new VaultError('The sealed value is not JSON.')
  }
  if (
    !isSealedPart(value) ||
    value['v'] !== 1 ||
    value['alg'] !== 'A256GCM' ||
    typeof value['key'] !== 'string'
  )
    throw new VaultError('The sealed value is not valid.')
  return { v: 1, alg: 'A256GCM', key: value['key'], iv: value.iv, tag: value.tag, data: value.data }
}

const aadOf = (name: string) => `foreman-vault:v1:${name}`

export class Vault {
  readonly #wrapper: KeyWrapper
  readonly #store: VaultStore
  readonly #env: Record<string, string | undefined>

  constructor(options: VaultOptions) {
    if (options.kms !== undefined) this.#wrapper = options.kms
    else if (options.key !== undefined) this.#wrapper = hostKeyWrapper(options.key)
    else throw new VaultError('The vault needs a key or a KMS hook.')
    this.#store = options.store ?? new MemoryVaultStore()
    this.#env = options.env ?? {}
  }

  /** Encrypts and keeps a secret. It replaces a secret with the same name. */
  async put(name: string, secret: string): Promise<void> {
    const dataKey = randomBytes(KEY_BYTES)
    const sealed: Sealed = {
      v: 1,
      alg: 'A256GCM',
      key: await this.#wrapper.wrap(dataKey),
      ...seal(dataKey, Buffer.from(secret, 'utf8'), aadOf(name)),
    }
    dataKey.fill(0)
    await this.#store.set(name, JSON.stringify(sealed))
  }

  /** The secret, or null when the vault does not have it. Only for the server. */
  async reveal(name: string): Promise<string | null> {
    const text = await this.#store.get(name)
    if (text === null) return null
    const sealed = parseSealed(text)
    const dataKey = await this.#wrapper.unwrap(sealed.key)
    if (dataKey.byteLength !== KEY_BYTES) throw new VaultError('The data key is not valid.')
    return open(dataKey, sealed, aadOf(name)).toString('utf8')
  }

  async has(name: string): Promise<boolean> {
    return (await this.#store.get(name)) !== null
  }

  /** The names of the secrets. Never the secrets. */
  list(): Promise<string[]> {
    return this.#store.list()
  }

  delete(name: string): Promise<boolean> {
    return this.#store.delete(name)
  }

  /**
   * The secret of a credential reference: `vault:<name>` or `env:<NAME>`. Null when there is
   * no such secret.
   */
  async resolve(ref: string): Promise<string | null> {
    const colon = ref.indexOf(':')
    const scheme = ref.slice(0, colon)
    const name = ref.slice(colon + 1)
    if (colon > 0 && scheme === 'vault') return this.reveal(name)
    if (colon > 0 && scheme === 'env') return this.#env[name] ?? null
    throw new VaultError(`The vault cannot resolve the reference ${ref}.`)
  }
}
