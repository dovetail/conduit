import { listAgents } from '../main/db/queries/agents'
import { canAccessEntity } from '../main/db/queries/access'
import { listRunsForReports } from '../main/db/queries/reports'
import { bucketRuns, buildLeaderboard, summarizeRuns } from '../shared/reports'
import type {
  DateRange,
  LeaderboardRow,
  ReportGroupBy,
  ReportQuery,
  RunStats,
  TimeSeriesQuery,
  TimeSeriesRow,
} from '../shared/types'
import { ClientError } from './errors'

export interface ReportViewer {
  userId: string
  userGroupIds: string[]
}

const GROUP_BY_VALUES: ReportGroupBy[] = ['day', 'week', 'month']
const MAX_UTC_OFFSET_MINUTES = 14 * 60

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeRange(query: DateRange | undefined): DateRange {
  return { startMs: finiteOrUndefined(query?.startMs), endMs: finiteOrUndefined(query?.endMs) }
}

async function agentIdsInScope(query: ReportQuery, viewer: ReportViewer): Promise<string[]> {
  if (query.agentId) {
    if (!(await canAccessEntity('agent', query.agentId, viewer.userId, viewer.userGroupIds))) {
      throw new ClientError('Access denied')
    }
    return [query.agentId]
  }
  return (await listAgents(viewer.userId, viewer.userGroupIds)).map((agent) => agent.id)
}

export async function getReportStats(query: ReportQuery, viewer: ReportViewer): Promise<RunStats> {
  const range = normalizeRange(query)
  const agentIds = await agentIdsInScope(query ?? {}, viewer)
  return summarizeRuns(await listRunsForReports(agentIds, range))
}

export async function getReportTimeSeries(query: TimeSeriesQuery, viewer: ReportViewer): Promise<TimeSeriesRow[]> {
  const range = normalizeRange(query)
  const groupBy = GROUP_BY_VALUES.includes(query?.groupBy as ReportGroupBy)
    ? (query.groupBy as ReportGroupBy)
    : 'day'
  const offset = finiteOrUndefined(query?.utcOffsetMinutes) ?? 0
  const utcOffsetMinutes = Math.max(-MAX_UTC_OFFSET_MINUTES, Math.min(MAX_UTC_OFFSET_MINUTES, offset))

  const agentIds = await agentIdsInScope(query ?? {}, viewer)
  const runs = await listRunsForReports(agentIds, range)
  return bucketRuns(runs, { ...range, groupBy, utcOffsetMinutes })
}

export async function getReportLeaderboard(query: DateRange, viewer: ReportViewer): Promise<LeaderboardRow[]> {
  const range = normalizeRange(query)
  const agents = await listAgents(viewer.userId, viewer.userGroupIds)
  const runs = await listRunsForReports(agents.map((agent) => agent.id), range)
  return buildLeaderboard(runs, agents)
}
