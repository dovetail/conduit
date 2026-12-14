import { describe, it, expect } from 'vitest'
import { builtInSkillId, isBuiltInSkillId, isValidSkillSlug, parseSkillDocument } from './skills'

describe('isValidSkillSlug', () => {
  it('accepts lowercase letters, digits, and inner hyphens', () => {
    expect(isValidSkillSlug('publish-output')).toBe(true)
    expect(isValidSkillSlug('a1')).toBe(true)
  })

  it('rejects slugs that are unsafe as directory names', () => {
    expect(isValidSkillSlug('')).toBe(false)
    expect(isValidSkillSlug('-leading')).toBe(false)
    expect(isValidSkillSlug('Upper')).toBe(false)
    expect(isValidSkillSlug('../escape')).toBe(false)
    expect(isValidSkillSlug('a'.repeat(65))).toBe(false)
  })
})

describe('built-in ids', () => {
  it('prefixes the slug and recognises the prefix', () => {
    expect(builtInSkillId('publish-output')).toBe('builtin:publish-output')
    expect(isBuiltInSkillId('builtin:publish-output')).toBe(true)
    expect(isBuiltInSkillId('0b6f2c1e-uuid')).toBe(false)
  })
})

describe('parseSkillDocument', () => {
  it('reads name and description from frontmatter', () => {
    const doc = ['---', 'name: publish-output', 'description: "Write the publish block"', '---', '', 'Body'].join('\n')
    expect(parseSkillDocument('publish-output', doc)).toEqual({
      name: 'publish-output',
      description: 'Write the publish block',
    })
  })

  it('joins a folded > description block into one line', () => {
    const doc = [
      '---',
      'name: triage',
      'description: >-',
      '  Triage failing runs',
      '  and explain the cause.',
      'allowed-tools: Bash',
      '---',
      'Body',
    ].join('\n')
    expect(parseSkillDocument('triage', doc).description).toBe('Triage failing runs and explain the cause.')
  })

  it('accepts CRLF line endings', () => {
    const doc = '---\r\nname: crlf\r\ndescription: windows\r\n---\r\nBody'
    expect(parseSkillDocument('crlf', doc)).toEqual({ name: 'crlf', description: 'windows' })
  })

  it('rejects a document with no frontmatter block', () => {
    expect(() => parseSkillDocument('x', '# just markdown')).toThrow(/must start with a "---"/)
  })

  it('rejects frontmatter that is never closed', () => {
    expect(() => parseSkillDocument('x', '---\nname: x\ndescription: y\n')).toThrow(/closing "---"/)
  })

  it('requires a description', () => {
    expect(() => parseSkillDocument('x', '---\nname: x\n---\nBody')).toThrow(/must set "description"/)
  })

  it('requires name to match the slug', () => {
    expect(() => parseSkillDocument('right', '---\nname: wrong\ndescription: d\n---\n')).toThrow(
      /must match the skill slug "right"/
    )
  })

  it('rejects an invalid slug before reading the document', () => {
    expect(() => parseSkillDocument('Bad Slug', '---\nname: Bad Slug\ndescription: d\n---\n')).toThrow(
      /must be lowercase/
    )
  })
})
