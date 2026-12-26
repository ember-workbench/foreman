import { describe, expect, it } from 'vitest'
import { markdownBlocks } from '../../src/chat/markdown-view.ts'

describe('markdownBlocks', () => {
  it('gives a view of each block, with every field', () => {
    const [heading, paragraph, list, code] = markdownBlocks(
      '## Plan\n\nUse **Ember** and [docs](https://example.com).\n\n1. one\n2. two\n\n```ts\nx\n```\n',
    )
    expect(heading).toMatchObject({ kind: 'heading', level: 2 })
    expect(heading?.inlines[0]).toMatchObject({ kind: 'text', text: 'Plan' })
    expect(paragraph?.inlines.map(node => node.kind)).toEqual([
      'text',
      'strong',
      'text',
      'link',
      'text',
    ])
    expect(paragraph?.inlines[3]).toMatchObject({ href: 'https://example.com' })
    expect(list).toMatchObject({ kind: 'list', ordered: true, start: 1 })
    expect(list?.items).toHaveLength(2)
    expect(code).toMatchObject({ kind: 'code', text: 'x', lang: 'ts' })
  })

  it('keeps a link with a URL that is not safe as text', () => {
    const [paragraph] = markdownBlocks('[click](javascript:alert(1))')
    expect(paragraph?.inlines.map(node => node.kind)).not.toContain('link')
  })

  it('reads a table and a quote', () => {
    const [table, quote] = markdownBlocks('| a | b |\n| - | -: |\n| 1 | 2 |\n\n> said\n')
    expect(table).toMatchObject({ kind: 'table', align: [null, 'end'] })
    expect(table?.rows[0]?.[1]?.[0]).toMatchObject({ text: '2' })
    expect(quote?.children[0]?.kind).toBe('paragraph')
  })

  it('gives the text and the URL of each inline node', () => {
    const [paragraph] = markdownBlocks('*a* ~~b~~ `c` ![d](/e/g.png)  \nh')
    const views = paragraph?.inlines ?? []
    expect(views.find(view => view.kind === 'emphasis')?.children[0]?.text).toBe('a')
    expect(views.find(view => view.kind === 'delete')?.children[0]?.text).toBe('b')
    expect(views.find(view => view.kind === 'code')).toMatchObject({ text: 'c', src: '' })
    expect(views.find(view => view.kind === 'image')).toEqual({
      kind: 'image',
      text: 'd',
      children: [],
      href: '',
      src: '/e/g.png',
    })
  })

  it('gives empty fields to a rule, and to code with no language', () => {
    const [rule, code] = markdownBlocks('---\n\n```\nx\n```\n')
    expect(rule).toMatchObject({ kind: 'rule', inlines: [], text: '', items: [], rows: [] })
    expect(code).toMatchObject({ kind: 'code', text: 'x', lang: '' })
  })
})
