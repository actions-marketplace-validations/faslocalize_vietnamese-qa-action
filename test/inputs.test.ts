import { describe, expect, it } from 'vitest'
import { ConfigError } from '../src/errors.js'
import {
  DEFAULT_API_URL,
  DEFAULT_MAX_ANNOTATIONS,
  DEFAULT_MAX_CHARS,
  parseApiUrl,
  parseBoolean,
  parseInteger,
  parsePatterns,
  parseSource,
  parseSourceLocale,
  readInputs,
} from '../src/inputs.js'
import { DUMMY_KEY } from './helpers.js'

const get = (inputs: Record<string, string>) => (name: string) => inputs[name] ?? ''

describe('input parsing', () => {
  it('reads defaults', () => {
    const i = readInputs(get({ files: 'locales/vi/*.json' }))
    expect(i).toEqual({
      apiKey: '',
      requireApiKey: true,
      patterns: ['locales/vi/*.json'],
      sourceLocale: 'en',
      source: { mode: 'auto' },
      failOn: 'error',
      maxAnnotations: DEFAULT_MAX_ANNOTATIONS,
      maxChars: DEFAULT_MAX_CHARS,
      reportPath: '',
      apiUrl: DEFAULT_API_URL,
    })
  })

  it('splits files on newlines and commas, keeps {a,b} together, drops comments and repeats', () => {
    expect(parsePatterns('locales/vi/*.json, app/vi.po\n# comment\n\n  src/**/vi.{json,arb}\nlocales/vi/*.json')).toEqual([
      'locales/vi/*.json',
      'app/vi.po',
      'src/**/vi.{json,arb}',
    ])
    expect(() => parsePatterns(Array.from({ length: 101 }, (_, i) => `f${i}.json`).join('\n'))).toThrow(ConfigError)
  })

  it('parses booleans strictly', () => {
    expect(parseBoolean('', 'x', true)).toBe(true)
    expect(parseBoolean('TRUE', 'x', false)).toBe(true)
    expect(parseBoolean('off', 'x', true)).toBe(false)
    expect(() => parseBoolean('maybe', 'x', false)).toThrow(/true or false/)
  })

  it('parses integers within bounds', () => {
    expect(parseInteger('', 'n', 7, 1, 10)).toBe(7)
    expect(parseInteger('200,000', 'n', 7, 1, 1_000_000)).toBe(200000)
    expect(parseInteger('1_000', 'n', 7, 1, 1_000_000)).toBe(1000)
    expect(() => parseInteger('-1', 'n', 7, 0, 10)).toThrow(/whole number/)
    expect(() => parseInteger('1e9', 'n', 7, 0, 10)).toThrow(/whole number/)
    expect(() => parseInteger('11', 'n', 7, 0, 10)).toThrow(/between 0 and 10/)
  })

  it('checks fail-on, max-annotations and max-chars', () => {
    expect(readInputs(get({ files: 'a.json', 'fail-on': 'Warning' })).failOn).toBe('warning')
    expect(() => readInputs(get({ files: 'a.json', 'fail-on': 'never' }))).toThrow(/fail-on must be one of/)
    expect(() => readInputs(get({ files: 'a.json', 'max-annotations': '51' }))).toThrow(/between 0 and 50/)
    expect(() => readInputs(get({ files: 'a.json', 'max-chars': '0' }))).toThrow(/max-chars/)
  })

  it('requires files', () => {
    expect(() => readInputs(get({ files: ' \n# only a comment' }))).toThrow(/files is empty/)
  })

  it('checks the source locale', () => {
    expect(parseSourceLocale('')).toBe('en')
    expect(parseSourceLocale('en-US')).toBe('en-US')
    expect(() => parseSourceLocale('vi')).toThrow(/cannot be vi/)
    expect(() => parseSourceLocale('en;rm -rf')).toThrow(/language tag/)
  })

  it('parses the source mode and templates', () => {
    expect(parseSource('auto')).toEqual({ mode: 'auto' })
    expect(parseSource('locales/{source-locale}/{file}')).toEqual({ mode: 'template', template: 'locales/{source-locale}/{file}' })
    expect(() => parseSource('locales/{lang}/{file}')).toThrow(/unknown placeholder/)
    expect(() => parseSource('locales/*/x.json')).toThrow(/not a pattern/)
    expect(() => parseSource('/etc/passwd')).toThrow(/relative/)
    expect(() => parseSource('C:\\x\\{file}')).toThrow(/relative/)
  })

  it('pins the API URL to https *.faslocalize.com unless allowed', () => {
    expect(parseApiUrl('', false)).toBe(DEFAULT_API_URL)
    expect(parseApiUrl('https://api.faslocalize.com/', false)).toBe(DEFAULT_API_URL)
    expect(parseApiUrl('https://staging.faslocalize.com', false)).toBe('https://staging.faslocalize.com')
    for (const bad of [
      'http://api.faslocalize.com',
      'https://evil.example',
      'https://faslocalize.com.evil.example',
      'https://evilfaslocalize.com',
      'https://api.faslocalize.com:8443',
      'https://user:pw@api.faslocalize.com',
      'https://api.faslocalize.com/?x=1',
      'not a url',
    ]) {
      expect(() => parseApiUrl(bad, false), bad).toThrow(ConfigError)
    }
    expect(parseApiUrl('https://example.workers.dev', true)).toBe('https://example.workers.dev')
    expect(() => parseApiUrl('http://example.test', true)).toThrow(/https/)
  })

  it('checks the key format without quoting the key', () => {
    expect(readInputs(get({ files: 'a.json', 'api-key': ` ${DUMMY_KEY} ` })).apiKey).toBe(DUMMY_KEY)
    const bad = 'vl_live_not-a-real-key-but-secret-ish'
    try {
      readInputs(get({ files: 'a.json', 'api-key': bad }))
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError)
      expect(String((err as Error).message)).not.toContain('not-a-real-key')
    }
  })

  it('rejects control characters in report-path', () => {
    expect(() => readInputs(get({ files: 'a.json', 'report-path': 'r\n.json' }))).toThrow(/control/)
    expect(() => readInputs(get({ files: 'a.json', 'report-path': 'r\u0007.json' }))).toThrow(/control/)
  })
})
