import { describe, it, expect, beforeEach, vi } from 'vitest'

// In-memory store backing the mocked drizzle db for the skills table.
const store = new Map<string, any>()

function matchRow(row: any, cond: any): boolean {
  if (!cond) return true
  if (cond.op === 'eq') return row[cond.col] === cond.v
  return true
}

class Q {
  constructor(public rows: any[]) {}
  where(cond: any): Q {
    return new Q(this.rows.filter((r) => matchRow(r, cond)))
  }
  then(resolve: (rows: any[]) => unknown, reject?: (e: unknown) => unknown) {
    return Promise.resolve(this.rows).then(resolve, reject)
  }
}

vi.mock('../index', () => ({
  getDb: () => ({
    select: () => ({ from: () => new Q([...store.values()]) }),
    insert: () => ({
      values: (v: any) => {
        store.set(v.id, { ...v })
        return Promise.resolve()
      },
    }),
    update: () => ({
      set: (vals: any) => ({
        where: (cond: any) => {
          for (const r of store.values()) if (matchRow(r, cond)) Object.assign(r, vals)
          return Promise.resolve()
        },
      }),
    }),
    delete: () => ({
      where: (cond: any) => {
        for (const [id, r] of store) if (matchRow(r, cond)) store.delete(id)
        return Promise.resolve()
      },
    }),
  }),
}))

vi.mock('../schema', () => ({
  skills: { id: 'id', slug: 'slug' },
}))

vi.mock('drizzle-orm', () => ({
  eq: (col: string, v: unknown) => ({ op: 'eq', col, v }),
}))

vi.mock('./access', () => ({
  getVisibleEntityIds: async () => [...store.values()].map((r) => r.id),
}))

const deleteShares = vi.fn(async () => {})
vi.mock('./shares', () => ({
  deleteSharesForEntity: (...args: unknown[]) => deleteShares(...args),
}))

vi.mock('../../../server/skills/builtin', () => {
  const builtIn = { id: 'builtin:publish-output', slug: 'publish-output', name: 'publish-output', description: 'd', content: '', builtIn: true }
  return {
    findBuiltInSkill: (id: string) => (id === builtIn.id ? builtIn : undefined),
    findBuiltInSkillBySlug: (slug: string) => (slug === builtIn.slug ? builtIn : undefined),
  }
})

import { createCustomSkill, deleteCustomSkill, getSkill, updateCustomSkill } from './skills'

const doc = (slug: string, description = 'Does things') => `---\nname: ${slug}\ndescription: ${description}\n---\n\nBody.\n`

beforeEach(() => {
  store.clear()
  deleteShares.mockClear()
})

describe('createCustomSkill', () => {
  it('stores the parsed name and description and returns a custom skill', async () => {
    const skill = await createCustomSkill({ slug: 'triage', content: doc('triage') }, 'u1')

    expect(skill).toMatchObject({
      slug: 'triage',
      name: 'triage',
      description: 'Does things',
      builtIn: false,
      ownerId: 'u1',
    })
    expect(skill.id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('rejects a slug that is already a built-in skill', async () => {
    await expect(createCustomSkill({ slug: 'publish-output', content: doc('publish-output') }, 'u1')).rejects.toThrow(
      /built-in skill/
    )
  })

  it('rejects a duplicate custom slug', async () => {
    await createCustomSkill({ slug: 'dup', content: doc('dup') }, 'u1')
    await expect(createCustomSkill({ slug: 'dup', content: doc('dup') }, 'u2')).rejects.toThrow(/already exists/)
  })

  it('rejects content that fails SKILL.md validation', async () => {
    await expect(createCustomSkill({ slug: 'x', content: '# no frontmatter' }, 'u1')).rejects.toThrow(/frontmatter/)
    expect(store.size).toBe(0)
  })
})

describe('updateCustomSkill', () => {
  it('replaces content, re-derives the description, and keeps the slug', async () => {
    const created = await createCustomSkill({ slug: 'triage', content: doc('triage') }, 'u1')

    const updated = await updateCustomSkill(created.id, { content: doc('triage', 'Newer text') })

    expect(updated.slug).toBe('triage')
    expect(updated.description).toBe('Newer text')
    expect(updated.content).toBe(doc('triage', 'Newer text'))
  })

  it('refuses to edit a built-in skill', async () => {
    await expect(updateCustomSkill('builtin:publish-output', { content: doc('publish-output') })).rejects.toThrow(
      /read-only/
    )
  })

  it('refuses content whose name no longer matches the slug', async () => {
    const created = await createCustomSkill({ slug: 'triage', content: doc('triage') }, 'u1')
    await expect(updateCustomSkill(created.id, { content: doc('other') })).rejects.toThrow(/must match the skill slug/)
  })
})

describe('deleteCustomSkill', () => {
  it('removes the row and its shares', async () => {
    const created = await createCustomSkill({ slug: 'gone', content: doc('gone') }, 'u1')

    await deleteCustomSkill(created.id)

    expect(store.size).toBe(0)
    expect(deleteShares).toHaveBeenCalledWith('skill', created.id)
  })

  it('refuses to delete a built-in skill', async () => {
    await expect(deleteCustomSkill('builtin:publish-output')).rejects.toThrow(/cannot be deleted/)
  })
})

describe('getSkill', () => {
  it('resolves built-in ids without touching the database', async () => {
    const skill = await getSkill('builtin:publish-output')
    expect(skill).toMatchObject({ id: 'builtin:publish-output', builtIn: true })
  })

  it('returns null for an unknown custom id', async () => {
    expect(await getSkill('00000000-0000-0000-0000-000000000000')).toBeNull()
  })
})
