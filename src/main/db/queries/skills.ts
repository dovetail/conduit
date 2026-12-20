import { eq } from 'drizzle-orm'
import { getDb } from '../index'
import { skills } from '../schema'
import { getVisibleEntityIds } from './access'
import { deleteSharesForEntity } from './shares'
import { findBuiltInSkill, findBuiltInSkillBySlug } from '../../../server/skills/builtin'
import { isBuiltInSkillId, parseSkillDocument } from '../../../shared/skills'
import type { CustomSkill, Skill } from '../../../shared/types'

function rowToCustomSkill(row: typeof skills.$inferSelect): CustomSkill {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    content: row.content,
    builtIn: false,
    ownerId: row.ownerId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** Custom skills the user can see (owned, shared with them or their groups, or shared with everyone). */
export async function listCustomSkills(userId: string, userGroupIds: string[]): Promise<CustomSkill[]> {
  const visibleIds = await getVisibleEntityIds('skill', userId, userGroupIds)
  if (visibleIds.length === 0) return []
  const rows = await getDb().select().from(skills)
  return rows.filter((r) => visibleIds.includes(r.id)).map(rowToCustomSkill)
}

/** A custom skill by id. Built-in ids return null here; use {@link getSkill} for both kinds. */
export async function getCustomSkill(id: string): Promise<CustomSkill | null> {
  if (isBuiltInSkillId(id)) return null
  const rows = await getDb().select().from(skills).where(eq(skills.id, id))
  return rows.length > 0 ? rowToCustomSkill(rows[0]) : null
}

/**
 * Built-in or custom skill by id, with no access check. Callers that accept ids from
 * a user must gate visibility themselves. Run-time resolution uses this because the
 * agent owner already passed that gate when attaching the skill.
 */
export async function getSkill(id: string): Promise<Skill | null> {
  if (isBuiltInSkillId(id)) return findBuiltInSkill(id) ?? null
  return getCustomSkill(id)
}

export async function createCustomSkill(
  input: { slug: string; content: string },
  ownerId: string
): Promise<CustomSkill> {
  const { name, description } = parseSkillDocument(input.slug, input.content)
  if (findBuiltInSkillBySlug(input.slug)) {
    throw new Error(`"${input.slug}" is the name of a built-in skill. Choose a different slug.`)
  }
  const taken = await getDb().select().from(skills).where(eq(skills.slug, input.slug))
  if (taken.length > 0) throw new Error(`A skill with slug "${input.slug}" already exists.`)

  const now = Date.now()
  const id = crypto.randomUUID()
  await getDb().insert(skills).values({
    id,
    slug: input.slug,
    name,
    description,
    content: input.content,
    ownerId,
    createdAt: now,
    updatedAt: now,
  })

  const created = await getCustomSkill(id)
  if (!created) throw new Error(`Failed to create skill with id ${id}`)
  return created
}

/** Replace a custom skill's SKILL.md. The slug is fixed at creation because runs materialize under it. */
export async function updateCustomSkill(id: string, input: { content: string }): Promise<CustomSkill> {
  if (isBuiltInSkillId(id)) throw new Error('Built-in skills are read-only.')
  const current = await getCustomSkill(id)
  if (!current) throw new Error(`Skill with id ${id} not found`)

  const { name, description } = parseSkillDocument(current.slug, input.content)
  await getDb()
    .update(skills)
    .set({ content: input.content, name, description, updatedAt: Date.now() })
    .where(eq(skills.id, id))

  const updated = await getCustomSkill(id)
  if (!updated) throw new Error(`Skill with id ${id} not found after update`)
  return updated
}

/**
 * Hard-delete a custom skill and its shares. Agents that still list the id keep it
 * until the run path skips unresolved ids.
 */
export async function deleteCustomSkill(id: string): Promise<void> {
  if (isBuiltInSkillId(id)) throw new Error('Built-in skills cannot be deleted.')
  await deleteSharesForEntity('skill', id)
  await getDb().delete(skills).where(eq(skills.id, id))
}
