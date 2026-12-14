/**
 * Pure skill rules shared by the built-in loader, the database layer, and (later)
 * the UI. No I/O here.
 */

/** Slugs become directory names inside a run workspace, so keep them path-safe. */
export const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

/** Prefix for built-in skill ids. Custom skill ids are UUIDs and never start with it. */
export const BUILTIN_SKILL_ID_PREFIX = 'builtin:'

export function isValidSkillSlug(slug: string): boolean {
  return SKILL_SLUG_PATTERN.test(slug)
}

export function builtInSkillId(slug: string): string {
  return `${BUILTIN_SKILL_ID_PREFIX}${slug}`
}

export function isBuiltInSkillId(id: string): boolean {
  return id.startsWith(BUILTIN_SKILL_ID_PREFIX)
}

export interface SkillDocumentFields {
  name: string
  description: string
}

/**
 * Validate a SKILL.md and return the frontmatter fields Conduit indexes.
 *
 * Requires `name` (must equal `slug`) and `description`. Supports `key: value`
 * lines (optionally quoted) and folded `>` / `>-` blocks. Other frontmatter keys
 * are ignored, so Claude-style extras such as `allowed-tools` pass through
 * untouched in `content`.
 *
 * @throws Error with a message fit to show a user when the document is invalid.
 */
export function parseSkillDocument(slug: string, content: string): SkillDocumentFields {
  if (!isValidSkillSlug(slug)) {
    throw new Error(
      `Skill slug "${slug}" must be lowercase letters, digits, and hyphens, starting with a letter or digit (max 64 characters).`
    )
  }
  const fields = readFrontmatter(content)
  const name = fields.name?.trim()
  const description = fields.description?.trim()
  if (!name) throw new Error('SKILL.md frontmatter must set "name".')
  if (!description) throw new Error('SKILL.md frontmatter must set "description".')
  if (name !== slug) {
    throw new Error(`SKILL.md name "${name}" must match the skill slug "${slug}".`)
  }
  return { name, description }
}

function readFrontmatter(content: string): Record<string, string> {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  if (lines[0]?.trim() !== '---') {
    throw new Error('SKILL.md must start with a "---" frontmatter block.')
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end === -1) throw new Error('SKILL.md frontmatter is missing its closing "---" line.')

  const fields: Record<string, string> = {}
  for (let i = 1; i < end; i++) {
    const match = /^([A-Za-z][\w-]*):(.*)$/.exec(lines[i])
    if (!match) continue
    const key = match[1]
    const raw = match[2].trim()
    if (raw === '>' || raw === '>-') {
      const parts: string[] = []
      while (i + 1 < end && (lines[i + 1].trim() === '' || /^\s/.test(lines[i + 1]))) {
        i++
        if (lines[i].trim()) parts.push(lines[i].trim())
      }
      fields[key] = parts.join(' ')
    } else {
      fields[key] = unquote(raw)
    }
  }
  return fields
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0]
    if ((first === '"' || first === "'") && value[value.length - 1] === first) {
      return value.slice(1, -1)
    }
  }
  return value
}
