import { and, gte, inArray, lte } from 'drizzle-orm'
import { getDb } from '../index'
import { runs } from '../schema'
import type { ReportRun } from '../../../shared/reports'
import type { DateRange, RunStatus } from '../../../shared/types'
import { parseUsage } from './runs'

export async function listRunsForReports(agentIds: string[], range: DateRange): Promise<ReportRun[]> {
  if (agentIds.length === 0) return []
  const conditions = [inArray(runs.agentId, agentIds)]
  if (range.startMs !== undefined) conditions.push(gte(runs.startedAt, range.startMs))
  if (range.endMs !== undefined) conditions.push(lte(runs.startedAt, range.endMs))

  const rows = await getDb()
    .select({
      agentId: runs.agentId,
      status: runs.status,
      startedAt: runs.startedAt,
      durationMs: runs.durationMs,
      usage: runs.usage,
    })
    .from(runs)
    .where(and(...conditions))

  return rows.map((row) => ({
    agentId: row.agentId,
    status: row.status as RunStatus,
    startedAt: row.startedAt,
    durationMs: row.durationMs ?? undefined,
    usage: parseUsage(row.usage),
  }))
}
