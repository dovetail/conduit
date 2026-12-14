import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { PublishTarget } from '../shared/types'

vi.mock('../main/db/queries/access', () => ({ canAccessEntity: vi.fn() }))
vi.mock('../main/db/queries/publishTargets', () => ({ getPublishTarget: vi.fn() }))
vi.mock('../main/db/queries/repositories', () => ({ getRepository: vi.fn() }))
vi.mock('./skills/builtin', () => ({
  findBuiltInSkill: (id: string) => (id === 'builtin:publish-output' ? { id } : undefined),
}))

import { canAccessEntity } from '../main/db/queries/access'
import { getPublishTarget } from '../main/db/queries/publishTargets'
import { assertNewPublishTargetsAllowed, assertNewSkillsAllowed } from './agentUpdateReferences'
import { isClientError } from './errors'

const viewer = { userId: 'user-1', userGroupIds: ['group-1'] }

function target(id: string): PublishTarget {
  return { id, name: id, type: 'slack', config: {}, enabled: true, createdAt: 0, updatedAt: 0 }
}

beforeEach(() => {
  vi.mocked(canAccessEntity).mockReset()
  vi.mocked(getPublishTarget).mockReset()
  vi.mocked(getPublishTarget).mockImplementation(async (id) => target(id))
})

describe('assertNewSkillsAllowed', () => {
  it('allows stored custom skills even when the viewer cannot access them', async () => {
    vi.mocked(canAccessEntity).mockResolvedValue(false)

    await expect(assertNewSkillsAllowed(['hidden'], ['hidden'], viewer)).resolves.toBeUndefined()
    expect(canAccessEntity).not.toHaveBeenCalled()
  })

  it('allows a newly added built-in skill without a sharing check', async () => {
    vi.mocked(canAccessEntity).mockResolvedValue(false)

    await expect(assertNewSkillsAllowed([], ['builtin:publish-output'], viewer)).resolves.toBeUndefined()
  })

  it('rejects a newly added custom skill the viewer cannot access', async () => {
    vi.mocked(canAccessEntity).mockResolvedValue(false)

    const error = await assertNewSkillsAllowed([], ['someone-elses'], viewer).catch((e: unknown) => e)

    expect(isClientError(error)).toBe(true)
    expect(canAccessEntity).toHaveBeenCalledWith('skill', 'someone-elses', 'user-1', ['group-1'])
  })

  it('allows a newly added custom skill the viewer can access', async () => {
    vi.mocked(canAccessEntity).mockResolvedValue(true)

    await expect(assertNewSkillsAllowed(['mine'], ['mine', 'shared'], viewer)).resolves.toBeUndefined()
  })
})

describe('assertNewPublishTargetsAllowed', () => {
  it('allows ids that are already stored, even when the viewer cannot access them', async () => {
    vi.mocked(canAccessEntity).mockResolvedValue(false)

    await expect(
      assertNewPublishTargetsAllowed(['hidden', 'other'], ['other', 'hidden'], viewer)
    ).resolves.toBeUndefined()

    expect(canAccessEntity).not.toHaveBeenCalled()
  })

  it('allows removing ids', async () => {
    await expect(assertNewPublishTargetsAllowed(['hidden'], [], viewer)).resolves.toBeUndefined()
    await expect(assertNewPublishTargetsAllowed(['hidden'], undefined, viewer)).resolves.toBeUndefined()
  })

  it('allows a newly added id the viewer can access', async () => {
    vi.mocked(canAccessEntity).mockResolvedValue(true)

    await expect(assertNewPublishTargetsAllowed(['kept'], ['kept', 'added'], viewer)).resolves.toBeUndefined()

    expect(canAccessEntity).toHaveBeenCalledWith('publishTarget', 'added', 'user-1', ['group-1'])
  })

  it('refuses a newly added id the viewer cannot access', async () => {
    vi.mocked(canAccessEntity).mockResolvedValue(false)

    const attempt = assertNewPublishTargetsAllowed(undefined, ['added'], viewer)

    await expect(attempt).rejects.toSatisfy(isClientError)
    await expect(attempt).rejects.toThrow('You do not have access to that publish target')
  })

  it('refuses a newly added id that does not exist', async () => {
    vi.mocked(getPublishTarget).mockResolvedValue(null)

    await expect(assertNewPublishTargetsAllowed(null, ['gone'], viewer)).rejects.toSatisfy(isClientError)
    expect(canAccessEntity).not.toHaveBeenCalled()
  })
})
