import * as fs from 'fs'
import * as path from 'path'
import type { BuiltInSkill } from '../../shared/types'
import { builtInSkillId, isValidSkillSlug, parseSkillDocument } from '../../shared/skills'

/** Shipped skills: `skills/<slug>/SKILL.md` at the repo root (dev) or image root (prod). */
export const BUILTIN_SKILLS_DIR = path.resolve(__dirname, '..', '..', '..', 'skills')

/**
 * Read every `skills/<slug>/SKILL.md` under `dir`. A missing directory means no
 * built-in skills. A directory without a valid SKILL.md is a packaging bug, so it
 * throws rather than silently dropping the skill.
 */
export function loadBuiltInSkills(dir: string = BUILTIN_SKILLS_DIR): BuiltInSkill[] {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort()
    .map((slug) => loadBuiltInSkill(dir, slug))
}

function loadBuiltInSkill(dir: string, slug: string): BuiltInSkill {
  if (!isValidSkillSlug(slug)) {
    throw new Error(`Built-in skill directory "${slug}" is not a valid skill slug.`)
  }
  const file = path.join(dir, slug, 'SKILL.md')
  if (!fs.existsSync(file)) {
    throw new Error(`Built-in skill directory "${slug}" has no SKILL.md.`)
  }
  const content = fs.readFileSync(file, 'utf8')
  const { name, description } = parseSkillDocument(slug, content)
  return { id: builtInSkillId(slug), slug, name, description, content, builtIn: true }
}

let loaded: BuiltInSkill[] | undefined

/** Built-in skills, loaded once per process. */
export function listBuiltInSkills(): BuiltInSkill[] {
  if (!loaded) loaded = loadBuiltInSkills()
  return loaded
}

export function findBuiltInSkill(id: string): BuiltInSkill | undefined {
  return listBuiltInSkills().find((skill) => skill.id === id)
}

export function findBuiltInSkillBySlug(slug: string): BuiltInSkill | undefined {
  return listBuiltInSkills().find((skill) => skill.slug === slug)
}
