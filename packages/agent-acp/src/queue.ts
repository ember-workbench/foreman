// An async queue: callbacks push items, and the turn reads them in order.
export class AsyncQueue<T> {
  #items: T[] = []
  #wake: (() => void) | null = null

  push(item: T): void {
    this.#items.push(item)
    this.#wake?.()
    this.#wake = null
  }

  /** Takes the items that no one has read. */
  drain(): T[] {
    return this.#items.splice(0)
  }

  /** The next item. It waits until an item comes. */
  async next(): Promise<T> {
    for (;;) {
      const item = this.#items.shift()
      if (item !== undefined) return item
      await new Promise<void>(resolve => (this.#wake = resolve))
    }
  }
}
