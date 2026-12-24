// A view of the Marquetry markdown tree for the templates (ADR 0032). `@ember-marquetry/markdown`
// parses the text into blocks with no HTML. This file gives each node all the fields that a
// template reads, so the template needs no type narrowing.
import { parseMarkdown } from '@ember-marquetry/markdown'
import type { Align, Block, Inline } from '@ember-marquetry/markdown'

export interface InlineView {
  kind: Inline['type']
  text: string
  children: InlineView[]
  href: string
  src: string
}

export interface BlockView {
  kind: Block['type']
  inlines: InlineView[]
  /** The heading level, from 1 to 6. */
  level: number
  /** The text of a code block. */
  text: string
  lang: string
  ordered: boolean
  start: number | undefined
  items: BlockView[][]
  children: BlockView[]
  head: InlineView[][]
  rows: InlineView[][][]
  align: Align[]
}

/** The inline nodes that have no children. */
type InlineLeaf = Exclude<Inline, { type: 'strong' | 'emphasis' | 'delete' | 'link' }>

function fillInlineLeaf(view: InlineView, node: InlineLeaf): void {
  if (node.type === 'text' || node.type === 'code') view.text = node.text
  else if (node.type === 'image') {
    view.src = node.src
    view.text = node.alt
  }
}

function inlineView(node: Inline): InlineView {
  const view: InlineView = { kind: node.type, text: '', children: [], href: '', src: '' }
  switch (node.type) {
    case 'strong':
    case 'emphasis':
    case 'delete':
      view.children = node.children.map(inlineView)
      break
    case 'link':
      view.href = node.href
      view.children = node.children.map(inlineView)
      break
    default:
      fillInlineLeaf(view, node)
  }
  return view
}

const inlines = (nodes: Inline[]) => nodes.map(inlineView)

const emptyBlock = (kind: Block['type']): BlockView => ({
  kind,
  inlines: [],
  level: 0,
  text: '',
  lang: '',
  ordered: false,
  start: undefined,
  items: [],
  children: [],
  head: [],
  rows: [],
  align: [],
})

/** The blocks that have no blocks in them. */
type BlockLeaf = Exclude<Block, { type: 'list' | 'blockquote' }>

function fillBlockLeaf(view: BlockView, node: BlockLeaf): void {
  switch (node.type) {
    case 'paragraph':
      view.inlines = inlines(node.children)
      break
    case 'heading':
      view.level = node.level
      view.inlines = inlines(node.children)
      break
    case 'code':
      view.text = node.text
      view.lang = node.lang ?? ''
      break
    case 'table':
      view.align = node.align
      view.head = node.head.map(inlines)
      view.rows = node.rows.map(row => row.map(inlines))
      break
    case 'rule':
      break
  }
}

function blockView(node: Block): BlockView {
  const view = emptyBlock(node.type)
  switch (node.type) {
    case 'list':
      view.ordered = node.ordered
      view.start = node.start
      view.items = node.items.map(item => item.map(blockView))
      break
    case 'blockquote':
      view.children = node.children.map(blockView)
      break
    default:
      fillBlockLeaf(view, node)
  }
  return view
}

/** The blocks of a markdown text. */
export function markdownBlocks(text: string): BlockView[] {
  return parseMarkdown(text).map(blockView)
}
