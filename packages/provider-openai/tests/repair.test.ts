import { describe, expect, it } from 'vitest'
import { TextToolCallScanner, parseToolCallsInText, repairJson } from '../src/index.ts'

describe('repairJson', () => {
  it('parses valid JSON as it is, and an empty text as an empty object', () => {
    expect(repairJson('{"a": [1, "x"]}')).toEqual({ a: [1, 'x'] })
    expect(repairJson('  ')).toEqual({})
  })

  it('removes a code fence and the text around the object', () => {
    expect(repairJson('```json\n{"a": 1}\n```')).toEqual({ a: 1 })
    expect(repairJson('Here: {"a": 1} done')).toEqual({ a: 1 })
  })

  it('removes trailing commas and closes open brackets', () => {
    expect(repairJson('{"a": [1, 2,], "b": {"c": 3,},}')).toEqual({ a: [1, 2], b: { c: 3 } })
    expect(repairJson('{"a": {"b": [1')).toEqual({ a: { b: [1] } })
    expect(repairJson('{"a": "open')).toEqual({ a: 'open' })
  })

  it('reads Python values and single quotes', () => {
    expect(repairJson(`{'a': 'it"s', "b": True, 'c': None, 'd': False}`)).toEqual({
      a: 'it"s',
      b: true,
      c: null,
      d: false,
    })
  })

  it('keeps the escapes of a string, and ends a string that is not closed', () => {
    expect(repairJson(String.raw`{'a': 'it\'s \n \"x\"', "b": "c\\",}`)).toEqual({
      a: 'it\'s \n "x"',
      b: 'c\\',
    })
    expect(repairJson(String.raw`{'a': '\\'}`)).toEqual({ a: '\\' })
    // A single backslash at the end is not an escape, so the text stays broken.
    expect(repairJson(String.raw`{"a": "b\ `.trimEnd())).toBeUndefined()
    expect(repairJson('{"a": nothing}')).toBeUndefined()
  })

  it('parses JSON that is in a JSON string', () => {
    expect(repairJson('"{\\"zone\\": \\"UTC\\"}"')).toEqual({ zone: 'UTC' })
  })

  it('gives undefined for text that it cannot repair', () => {
    expect(repairJson('no json here')).toBeUndefined()
  })
})

describe('parseToolCallsInText', () => {
  const tools = new Set(['weather', 'time'])

  it('reads <tool_call> tags and keeps the text around them', () => {
    expect(
      parseToolCallsInText(
        'Wait.\n<tool_call>\n{"name": "weather", "arguments": {"city": "X"}}\n</tool_call>\n<tool_call>{"name": "time", "arguments": {}}',
        tools,
      ),
    ).toEqual({
      text: 'Wait.',
      calls: [
        { name: 'weather', arguments: { city: 'X' } },
        { name: 'time', arguments: {} },
      ],
    })
  })

  it('reads a call as a JSON object or a list, with arguments, parameters or input', () => {
    expect(parseToolCallsInText('{"name": "time", "parameters": {"zone": "UTC"}}', tools)).toEqual({
      text: '',
      calls: [{ name: 'time', arguments: { zone: 'UTC' } }],
    })
    expect(
      parseToolCallsInText(
        '[TOOL_CALLS][{"name": "time", "input": {}}, {"name": "weather", "arguments": "{\\"city\\": \\"Y\\"}"}]',
        tools,
      ),
    ).toEqual({
      text: '',
      calls: [
        { name: 'time', arguments: {} },
        { name: 'weather', arguments: { city: 'Y' } },
      ],
    })
  })

  it('gives null for JSON that does not call a known tool', () => {
    expect(parseToolCallsInText('{"name": "Ann", "age": 3}', tools)).toBeNull()
    expect(parseToolCallsInText('{"result": 1}', tools)).toBeNull()
    expect(parseToolCallsInText('<tool_call>not json</tool_call>', tools)).toBeNull()
  })
})

describe('TextToolCallScanner', () => {
  const tools = new Set(['weather'])
  const run = (pieces: string[]) => {
    const scanner = new TextToolCallScanner(tools)
    const out = pieces.map(piece => scanner.push(piece))
    return { out, end: scanner.end() }
  }

  it('lets plain text through at once', () => {
    expect(run(['Hello', ' there.'])).toEqual({
      out: ['Hello', ' there.'],
      end: { text: '', calls: [] },
    })
  })

  it('holds a part that can be the start of a tag, and lets it go when it is not', () => {
    expect(run(['a <tool', '_x> b'])).toEqual({
      out: ['a ', '<tool_x> b'],
      end: { text: '', calls: [] },
    })
  })

  it('holds the text from a tag to the end, and gives the calls', () => {
    expect(
      run(['Look.', ' <tool_', 'call>{"name": "weather", "arguments": {}}</tool_call>']),
    ).toEqual({
      out: ['Look.', ' ', ''],
      end: { text: '', calls: [{ name: 'weather', arguments: {} }] },
    })
  })

  it('holds an answer that starts with JSON, and gives it as text when it is not a call', () => {
    expect(run(['  {"answer"', ': 42}'])).toEqual({
      out: ['', ''],
      end: { text: '  {"answer": 42}', calls: [] },
    })
  })

  it('gives the held text when a tag has no valid call', () => {
    expect(run(['<tool_call>oops'])).toEqual({
      out: [''],
      end: { text: '<tool_call>oops', calls: [] },
    })
  })
})
