import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { loadBuiltInSkills, BUILTIN_SKILLS_DIR } from './builtin'

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'conduit-skills-test-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function writeSkill(slug: string, content: string): void {
  fs.mkdirSync(path.join(root, slug), { recursive: true })
  fs.writeFileSync(path.join(root, slug, 'SKILL.md'), content)
}

const validDoc = (slug: string) => `---\nname: ${slug}\ndescription: Does ${slug}\n---\n\nBody for ${slug}.\n`

describe('loadBuiltInSkills', () => {
  it('returns an empty list when the skills directory does not exist', () => {
    expect(loadBuiltInSkills(path.join(root, 'missing'))).toEqual([])
  })

  it('loads each skill directory, sorted by slug, with verbatim content', () => {
    writeSkill('zeta', validDoc('zeta'))
    writeSkill('alpha', validDoc('alpha'))

    const skills = loadBuiltInSkills(root)

    expect(skills.map((s) => s.slug)).toEqual(['alpha', 'zeta'])
    expect(skills[0]).toEqual({
      id: 'builtin:alpha',
      slug: 'alpha',
      name: 'alpha',
      description: 'Does alpha',
      content: validDoc('alpha'),
      builtIn: true,
    })
  })

  it('ignores files and hidden directories at the top level', () => {
    writeSkill('real', validDoc('real'))
    fs.writeFileSync(path.join(root, '.gitkeep'), '')
    fs.mkdirSync(path.join(root, '.hidden'))

    expect(loadBuiltInSkills(root).map((s) => s.slug)).toEqual(['real'])
  })

  it('throws when a skill directory has no SKILL.md', () => {
    fs.mkdirSync(path.join(root, 'empty'))
    expect(() => loadBuiltInSkills(root)).toThrow(/has no SKILL.md/)
  })

  it('throws when a directory name is not a valid slug', () => {
    writeSkill('Not_Valid', validDoc('Not_Valid'))
    expect(() => loadBuiltInSkills(root)).toThrow(/not a valid skill slug/)
  })

  it('throws when frontmatter name disagrees with the directory', () => {
    writeSkill('dir-name', '---\nname: other\ndescription: d\n---\n')
    expect(() => loadBuiltInSkills(root)).toThrow(/must match the skill slug "dir-name"/)
  })
})

describe('shipped skills directory', () => {
  it('resolves to the repo-root skills/ folder in dev', () => {
    expect(fs.existsSync(BUILTIN_SKILLS_DIR)).toBe(true)
  })
})
