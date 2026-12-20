export type RunnerType = 'claude' | 'amp' | 'cursor'

/** Reasoning effort for the Claude runner (maps to the `claude --effort <level>` flag). */
export type RunnerEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Whether a runner's CLI binary is installed and on the server's PATH. */
export interface RunnerCliStatus {
  runner: RunnerType
  /** The binary name checked (e.g. 'claude', 'amp', 'cursor-agent'). */
  binary: string
  installed: boolean
  /** Resolved path when installed. */
  path?: string
}

/**
 * Whether the acting user has an API key/token stored for each runner. Never
 * carries the secret itself — only whether one is configured. Injected into the
 * runner process as ANTHROPIC_API_KEY / AMP_API_KEY / CURSOR_API_KEY at launch.
 */
export interface AgentCredentialStatus {
  claude: boolean
  amp: boolean
  cursor: boolean
}

/**
 * The acting user's per-runner background-task timeout, in **seconds** (`0` =
 * run indefinitely, the default). Injected as the runner's wait-ceiling env var
 * at launch — currently only Claude (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`);
 * Amp/cursor values are stored but have no effect yet.
 */
export interface RunnerTimeouts {
  claude: number
  amp: number
  cursor: number
}

/**
 * Result of a data-directory sweep — how many stale run artifacts were removed.
 * Returned by both the periodic sweeper (logged) and the manual Settings trigger.
 */
export interface SweepResult {
  /** Orphaned git worktrees removed from repos/<id>/worktrees-run/. */
  worktreesRemoved: number
  /** Orphaned ephemeral run workspaces removed from the temp dir. */
  workspacesRemoved: number
  /** Leftover per-run MCP config files removed from the temp dir. */
  mcpConfigsRemoved: number
  /** Expired run-log files removed from logs/ (older than the retention window). */
  logsRemoved: number
  /** Bare clones removed from repos/ whose repository no longer exists. */
  bareClonesRemoved: number
  /** Leftover clone temp dirs (repos/<id>.cloning) removed after an interrupted clone. */
  cloningTmpRemoved: number
  /** Bare clones compacted via `git gc` (per-fetch packs consolidated, garbage pruned). */
  reposCompacted: number
}

/**
 * How much disk Conduit is using, shown alongside the Settings cleanup button.
 * `reclaimableBytes` is a subset of `totalBytes` — the exact bytes a sweep-now
 * would free (finished runs' worktrees + temp workspaces + MCP configs).
 */
export interface StorageUsage {
  /** Total bytes Conduit occupies: the data directory plus its temp artifacts. */
  totalBytes: number
  /** Bytes a sweep-now would reclaim — artifacts of runs not currently executing. */
  reclaimableBytes: number
}

// ── Auth & Users ───────────────────────────────────────────────────────────

export interface User {
  id: string
  email: string
  name: string
  avatarUrl?: string
  lastLoginAt: number
  createdAt: number
}

export interface Group {
  id: string
  name: string
  parentGroupId?: string
  createdAt: number
  updatedAt: number
}

export type ShareableEntityType = 'agent' | 'publishTarget' | 'repository' | 'globalMcpServer' | 'skill'

/**
 * A reusable instruction bundle. A run materializes each attached skill as
 * `.claude/skills/<slug>/SKILL.md` (or the runner's equivalent) in its workspace.
 */
interface SkillBase {
  /** `builtin:<slug>` for shipped skills, a UUID for custom skills. */
  id: string
  /** Directory name the skill materializes under. Lowercase, digits, hyphens. */
  slug: string
  name: string
  description: string
  /** Full SKILL.md text, frontmatter included. Written into the workspace verbatim. */
  content: string
}

/** Shipped with Conduit under `skills/<slug>/SKILL.md`. Read-only, no owner. */
export interface BuiltInSkill extends SkillBase {
  builtIn: true
}

/** Created in Conduit and stored in the database. Owned and shareable like agents. */
export interface CustomSkill extends SkillBase {
  builtIn: false
  ownerId: string
  createdAt: number
  updatedAt: number
}

export type Skill = BuiltInSkill | CustomSkill

export interface Share {
  id: string
  entityType: ShareableEntityType
  entityId: string
  targetType: 'user' | 'group' | 'everyone'
  targetId: string | null
  createdBy: string
  createdAt: number
}

/** A Share enriched server-side with the friendly display name of its target. */
export interface ResolvedShare extends Share {
  /** Friendly name of the share target (user display name or group name); null when unresolved. */
  targetName: string | null
  /** Email of a user share target; null for group/everyone shares or when unresolved. */
  targetEmail: string | null
}

export interface RequestContext {
  userId: string
  userGroupIds: string[]
}

export interface AuthState {
  user: User | null
  groups: Group[]
  isAuthenticated: boolean
  isDevMode: boolean
}

export interface GistFile {
  filename: string
  language: string | null
  size: number
  truncated?: boolean
  content?: string
}

export interface GistSummary {
  id: string
  description: string
  files: Record<string, GistFile>
  createdAt: string
  updatedAt: string
  public: boolean
  htmlUrl: string
  /** true when the gist contains a prompt.md file (Conduit-managed) */
  isConduitPrompt: boolean
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  timestamp: number
}

export interface PromptChatSession {
  id: string
  agentId: string
  runner: RunnerType
  messages: ChatMessage[]
  extractedPrompt?: string
}

export type RunStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'launched'

export interface McpOAuthConfig {
  clientId: string
  authorizationUrl: string  // override discovery if known
  tokenUrl: string          // override discovery if known
  scopes: string[]
}

/**
 * MCP transport type. Remote servers carry a `url` and may be declared as
 * 'url', 'http', 'streamable-http', or 'sse' depending on the client; 'stdio'
 * launches a local `command`. Use `isUrlMcpServer` rather than comparing to a
 * single literal — see src/shared/mcp.ts.
 */
export type McpTransportType = 'url' | 'http' | 'streamable-http' | 'sse' | 'stdio'

export interface McpServerEntry {
  command?: string
  args?: string[]
  type?: McpTransportType
  url?: string
  headers?: Record<string, string>
  env?: Record<string, string>
  oauth?: McpOAuthConfig
}

export interface OAuthToken {
  serverUrl: string
  accessToken: string
  refreshToken?: string
  expiresAt?: number   // unix ms, undefined = no expiry
  tokenType: string    // 'Bearer'
  scope?: string
}

export interface McpOAuthStatus {
  connected: boolean
  connectedByUserId?: string
  connectedByName?: string
  scope: 'user' | 'global'
  expiresAt?: number
}

export interface McpOAuthProbeResult {
  supportsOAuth: boolean   // discovery found authorization + token endpoints
  supportsDcr: boolean     // registration_endpoint present (Dynamic Client Registration)
}

export interface McpServersConfig {
  mcpServers: Record<string, McpServerEntry>
}

export interface AgentConfig {
  id: string
  name: string
  /** Optional short description of what the agent does. */
  description?: string
  runner: RunnerType
  prompt: string
  envVars: Record<string, string>
  mcpConfig: McpServersConfig
  gistId?: string
  /** If set, the agent runs in this directory instead of an ephemeral workspace */
  workingDir?: string
  /** IDs of publish targets to notify when a run completes */
  publishTargetIds?: string[]
  /** IDs of skills (built-in `builtin:<slug>` or custom UUIDs) materialized into the workspace */
  skillIds?: string[]
  /** ID of a managed repository to use as the workspace */
  repositoryId?: string
  /**
   * Reasoning effort for Claude (`claude --effort <level>`). Exact Cursor model
   * identifiers encode their own effort; for compatibility, the runner only
   * applies this field to base identifiers offered by the old Cursor picker.
   */
  effort?: RunnerEffort
  /**
   * Exact model identifier for the Cursor runner (`cursor-agent --model`), e.g.
   * 'claude-opus-5-high'. Ignored by other runners; unset uses the CLI default
   * ('auto').
   */
  model?: string
  /**
   * Per-agent background-task timeout in seconds (0 = run indefinitely). Overrides
   * the user's per-provider Settings value; unset inherits it. Currently only the
   * Claude runner acts on it (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`).
   */
  bgTaskTimeoutSeconds?: number
  /**
   * Per-agent Node heap cap in MB (0 = uncapped). Injected as
   * `--max-old-space-size` via NODE_OPTIONS so every Node child of the run
   * (agent CLI, tsc, vite, test workers) caps its own heap — a runaway
   * toolchain otherwise fills the pod cgroup and the kernel OOM-kills Conduit
   * mid-run (the run then dies silently). Overrides the server-wide
   * `CONDUIT_RUN_MEMORY_CAP_MB` default; unset inherits it.
   */
  memoryCapMb?: number
  /**
   * Fargate task memory in MiB for this agent's runs. Valid range at the
   * factory's 2 vCPU is 4096–16384 in steps of 1024. Unset uses 8192.
   * Ignored by the local and EKS factories.
   */
  workerMemoryMib?: number
  /**
   * When true, MCP servers configured in the repository (its `.mcp.json`) and the
   * host's personal connectors load alongside Conduit's managed MCPs. When false
   * (default), only Conduit's global + agent MCPs are used (`--strict-mcp-config`).
   */
  enableRepoMcps?: boolean
  ownerId?: string
  createdAt: number
  updatedAt: number
}

/**
 * Metering data a coding CLI reports about a run. Every field is optional: each
 * CLI reports a different subset (Claude Code includes `costUsd`; Cursor and Amp
 * generally report tokens and timing only), and fields the CLI did not report
 * stay unset rather than being estimated. `costUsd` is the CLI's own figure —
 * for subscription-backed accounts it is an API-equivalent estimate, not a bill.
 */
export interface RunUsage {
  /** Cost in USD as reported by the CLI. */
  costUsd?: number
  inputTokens?: number
  outputTokens?: number
  /** Tokens served from the prompt cache. */
  cacheReadTokens?: number
  /** Tokens written to the prompt cache. */
  cacheWriteTokens?: number
  /** Agent turns the CLI reports having taken. */
  numTurns?: number
  /** The CLI's own wall-clock session duration (excludes Conduit workspace setup). */
  cliDurationMs?: number
  /** Time the CLI spent waiting on model API calls. */
  apiDurationMs?: number
}

export interface DateRange {
  startMs?: number
  endMs?: number
}

export interface ReportQuery extends DateRange {
  /** Restrict to one agent; the caller must be able to access it. Omit for every visible agent. */
  agentId?: string
}

export type ReportGroupBy = 'day' | 'week' | 'month'

export interface TimeSeriesQuery extends ReportQuery {
  groupBy?: ReportGroupBy
  /** Minutes east of UTC; decides which calendar day or week a run falls into. */
  utcOffsetMinutes?: number
}

/**
 * Aggregates over a set of runs. Tokens are input plus output; prompt-cache
 * reads are left out because they are re-counted on every turn. Ratios and
 * averages are null when no run in the set reported the figure, so an unknown
 * value is never shown as zero.
 */
export interface RunStats {
  totalRuns: number
  completedRuns: number
  failedRuns: number
  /** completed / (completed + failed). Stopped and still-running runs are excluded. */
  successRate: number | null
  totalTokens: number
  avgTokensPerRun: number | null
  totalCostUsd: number | null
  avgDurationMs: number | null
}

export interface TimeSeriesRow {
  /** `YYYY-MM-DD` for day and week buckets (week starts on Monday), `YYYY-MM` for month. */
  period: string
  runCount: number
  completedCount: number
  failedCount: number
  totalTokens: number
}

export interface LeaderboardRow {
  agentId: string
  agentName: string
  runner: string
  runCount: number
  successRate: number | null
  totalTokens: number
  totalCostUsd: number | null
  avgDurationMs: number | null
}

export interface ExecutionRun {
  id: string
  agentId: string
  status: RunStatus
  startedAt: number
  endedAt?: number
  durationMs?: number
  workspacePath?: string
  logPath: string
  exitCode?: number
  triggerContext?: TriggerContext
  startedBy?: string
  /** Last non-empty output line of the run (ANSI-stripped), for a list excerpt. */
  lastLine?: string
  /** Which worker factory executed the run ('local', 'remote', 'eks', 'fargate'). */
  workerKind?: string
  /** Control-plane identity of the worker that ran it (remote factories only). */
  workerId?: string
  /** Metering reported by the CLI at the end of the run; unset if it reported none. */
  usage?: RunUsage
}

export interface LogEntry {
  t: number
  stream: 'stdout' | 'stderr' | 'system'
  chunk: string
}

export interface RunOutputPayload {
  runId: string
  stream: 'stdout' | 'stderr' | 'system'
  chunks: string[]
}

export interface RunStatusChangePayload {
  runId: string
  status: RunStatus
  exitCode?: number
  endedAt?: number
  durationMs?: number
  usage?: RunUsage
}

// ── Structured run events ────────────────────────────────────────────────────

/**
 * Kind of a structured log event. New runs persist these (one per NDJSON line)
 * instead of the pre-formatted ANSI `LogEntry`, so the UI can render a simplified
 * flow and expand any tool's output on demand.
 *  - `assistant`    — agent narration text
 *  - `tool_use`     — a tool call (linked to its result by `toolUseId`)
 *  - `tool_result`  — the output of a tool call (the collapsed-by-default detail)
 *  - `result`       — the run's terminal success/failure marker from the CLI
 *                     (carries `usage` when the CLI reports it)
 *  - `metering`     — Conduit's end-of-run summary: wall-clock `durationMs` plus
 *                     the CLI-reported `usage`
 *  - `raw`          — unparsed stdout, stderr, or a system message
 */
export type RunEventKind = 'assistant' | 'tool_use' | 'tool_result' | 'result' | 'metering' | 'raw'

export interface RunEvent {
  /** Unix ms when the event was recorded (stamped by the runner). */
  t: number
  kind: RunEventKind
  /** assistant narration; raw/stderr/system text. */
  text?: string
  /** Correlates a `tool_result` back to its `tool_use`. */
  toolUseId?: string
  /** Tool name, e.g. 'Bash' | 'Read' | 'mcp__linear__create_issue'. */
  toolName?: string
  /** Raw tool input — drives the header label (client-side) and expand view. */
  toolInput?: unknown
  /** tool_result output text (shown when the tool row is expanded). */
  content?: string
  /** Set on a tool_result whose tool errored, or a failed `result`. */
  isError?: boolean
  /** Origin for `raw` events. */
  stream?: 'stdout' | 'stderr' | 'system'
  /** Metering the CLI reported — on `result` and `metering` events. */
  usage?: RunUsage
  /** Conduit's wall-clock run duration — on `metering` events. */
  durationMs?: number
  /** Which CLI ran — on `metering` events. */
  runner?: RunnerType
}

/** A parsed event before the runner stamps its timestamp. */
export type RunEventInit = Omit<RunEvent, 't'>

/** Live batch of structured events broadcast for a run (channel `run:events`). */
export interface RunEventsPayload {
  runId: string
  events: RunEvent[]
}

/**
 * A run's persisted log, tagged by format so the client can pick the renderer.
 * New runs are `events` (structured view); pre-existing runs whose logs were
 * flattened to ANSI text are `terminal` (rendered in the xterm terminal view).
 */
export type RunLog =
  | { format: 'events'; events: RunEvent[] }
  | { format: 'terminal'; entries: LogEntry[] }

export interface McpHealthResult {
  status: 'healthy' | 'unhealthy' | 'unauthorized'
  message: string
}

export interface McpToolInfo {
  name: string
  description?: string
}

export interface McpToolsResult {
  tools: McpToolInfo[]
  error?: string
}

export interface GlobalMcpServer {
  id: string
  name: string
  serverKey: string
  serverConfig: McpServerEntry
  enabled: boolean
  ownerId?: string
  createdAt: number
  updatedAt: number
}

// ── Conduit MCP server ──────────────────────────────────────────────────────

/**
 * What a Conduit MCP access token may do. `read` exposes only the inspection
 * tools (agents, runs, logs, prompts); `write` also exposes the tools that
 * create, change, delete, or start things.
 */
export type McpAccessTokenScope = 'read' | 'write'

/** HTTP path of Conduit's own MCP server (stateless Streamable HTTP). */
export const CONDUIT_MCP_HTTP_PATH = '/api/mcp'

/** A personal access token for Conduit's `/api/mcp` endpoint. Never carries the secret. */
export interface McpAccessToken {
  id: string
  name: string
  /** Leading characters of the token (e.g. `cdt_AbCd`) so users can tell tokens apart. */
  tokenPrefix: string
  scope: McpAccessTokenScope
  /** Unix ms; undefined = never expires. */
  expiresAt?: number
  lastUsedAt?: number
  createdAt: number
}

/** Returned once from token creation — the only time the plaintext token is visible. */
export interface CreatedMcpAccessToken {
  token: McpAccessToken
  plaintext: string
}

export interface McpAccessTokenInput {
  name: string
  scope: McpAccessTokenScope
  /** Days until expiry; omit or 0 for a token that never expires. */
  expiresInDays?: number
}

export type PromptRevisionSource = 'baseline' | 'ui' | 'mcp' | 'restore'

/** One version of an agent's prompt, recorded whenever the prompt changes. */
export interface PromptRevision {
  id: string
  agentId: string
  prompt: string
  source: PromptRevisionSource
  note?: string
  createdBy?: string
  createdAt: number
}

// ── Repositories ────────────────────────────────────────────────────────────

export type RepoSyncStatus = 'pending' | 'cloning' | 'ready' | 'syncing' | 'error'

/**
 * - `none`      public repo, no credentials
 * - `pat`       the server's global GitHub PAT
 * - `ssh`       the server host's own SSH agent/keys
 * - `githubapp` per-repo GitHub App (App ID + private key)
 * - `gitlab`    per-repo GitLab access token (personal/project/group), HTTPS
 * - `sshkey`    per-repo SSH deploy key (uploaded or generated) — any git host
 */
export type RepoAuthMethod = 'none' | 'pat' | 'ssh' | 'githubapp' | 'gitlab' | 'sshkey'

export interface Repository {
  id: string
  name: string
  url: string
  defaultBranch: string
  authMethod: RepoAuthMethod
  syncStatus: RepoSyncStatus
  syncError?: string
  lastSyncedAt?: number
  clonePath?: string
  ownerId?: string
  /** GitHub App ID (not secret) — present when authMethod is 'githubapp'. */
  githubAppId?: string
  /**
   * Whether a GitHub App private key is stored for this repo. Derived server-side;
   * the key itself is never returned to the client (write-only).
   */
  hasGithubKey?: boolean
  /** Whether a GitLab access token is stored ('gitlab'). The token is write-only. */
  hasGitlabToken?: boolean
  /** Whether an SSH deploy key is stored ('sshkey'). The private key is write-only. */
  hasSshKey?: boolean
  /** Public half of the stored deploy key — what to register on the git host. */
  sshPublicKey?: string
  /** `SHA256:…` fingerprint of `sshPublicKey`. */
  sshKeyFingerprint?: string
  /**
   * Pinned known_hosts lines for the SSH host. Supplied by the user, or learned
   * on the first successful sync (trust on first use) and checked strictly after.
   */
  sshKnownHosts?: string
  /** Git author/committer name for agent commits in this repo's worktrees. */
  commitAuthorName?: string
  /** Git author/committer email for agent commits in this repo's worktrees. */
  commitAuthorEmail?: string
  createdAt: number
  updatedAt: number
}

/**
 * Fields accepted when creating or updating a repository. The raw PEM is
 * write-only — it is encrypted server-side and never read back. On update, an
 * absent/empty `githubPrivateKey` leaves the stored key untouched.
 */
export type RepositoryInput = Omit<
  Repository,
  | 'id'
  | 'createdAt'
  | 'updatedAt'
  | 'syncStatus'
  | 'clonePath'
  | 'hasGithubKey'
  | 'hasGitlabToken'
  | 'hasSshKey'
  | 'sshPublicKey'
  | 'sshKeyFingerprint'
> & {
  /** Raw GitHub App private key PEM. Write-only. */
  githubPrivateKey?: string
  /** Raw GitLab access token. Write-only; absent/empty leaves the stored token. */
  gitlabToken?: string
  /** Raw SSH private key. Write-only; absent/empty leaves the stored key. */
  sshPrivateKey?: string
}

/** Payload for testing a repository connection before/without persisting it. */
export interface RepoTestConnectionInput {
  url: string
  authMethod: RepoAuthMethod
  /** GitHub App ID — required (with a key) for testing 'githubapp' auth. */
  githubAppId?: string
  /** Raw PEM to test with. If omitted, falls back to the stored key for `repoId`. */
  githubPrivateKey?: string
  /** GitLab token to test with. If omitted, falls back to the stored token for `repoId`. */
  gitlabToken?: string
  /** SSH private key to test with. If omitted, falls back to the stored key for `repoId`. */
  sshPrivateKey?: string
  /** known_hosts to pin for the test. If omitted, uses the stored value for `repoId`. */
  sshKnownHosts?: string
  /** Existing repo id — lets the test reuse stored credentials when none are supplied. */
  repoId?: string
}

/** The public half of a deploy key — what the user registers on the git host. */
export interface SshPublicKeyInfo {
  publicKey: string
  fingerprint: string
}

/** A freshly generated deploy key, handed to the form like an uploaded one. */
export interface SshKeyPairResult extends SshPublicKeyInfo {
  privateKey: string
}

export interface RepoSyncStatusPayload {
  repoId: string
  syncStatus: RepoSyncStatus
  syncError?: string
  lastSyncedAt?: number
}

// ── Publish Targets ─────────────────────────────────────────────────────────

export type PublishTargetType = 'slack' | 'email' | 'webhook'

export interface SlackPublishConfig {
  /** Slack Bot User OAuth Token (xoxb-...) — used for chat.postMessage */
  botToken?: string
  /** Incoming Webhook URL — alternative to bot token */
  webhookUrl?: string
  /** Channel or user ID to post to (required for bot token mode) */
  channel: string
  /** Emoji icon for the bot (e.g. :robot_face:) — optional override */
  iconEmoji?: string
}

export interface EmailPublishConfig {
  /** SMTP host */
  smtpHost: string
  /** SMTP port (default 587) */
  smtpPort: number
  /** SMTP username */
  smtpUser: string
  /** SMTP password or app password */
  smtpPass: string
  /** Use TLS (default true) */
  smtpSecure: boolean
  /** From address */
  from: string
  /** Comma-separated recipient addresses */
  to: string
  /** Email subject template — {{agentName}} and {{status}} are replaced */
  subject: string
}

export interface WebhookPublishConfig {
  /** URL to POST to */
  url: string
  /** HTTP method (default POST) */
  method: 'POST' | 'PUT'
  /** Optional headers as key-value pairs */
  headers: Record<string, string>
  /** Optional shared secret for HMAC-SHA256 signature in X-Conduit-Signature header */
  secret?: string
}

export type PublishConfig = SlackPublishConfig | EmailPublishConfig | WebhookPublishConfig

export interface PublishTarget {
  id: string
  name: string
  type: PublishTargetType
  config: PublishConfig
  enabled: boolean
  ownerId?: string
  createdAt: number
  updatedAt: number
}

/** Connection-validation result for a publish target (mirrors McpHealthResult). */
export interface PublishTargetHealthResult {
  status: 'healthy' | 'unhealthy' | 'unauthorized'
  message: string
}

// ── Triggers ────────────────────────────────────────────────────────────────

export type TriggerType = 'cron' | 'slack' | 'webhook'

export interface CronTriggerConfig {
  expression: string
  timezone?: string
}

export interface SlackTriggerConfig {
  channelFilter?: string
}

export interface WebhookTriggerConfig {
  secret?: string
}

export type TriggerConfig = CronTriggerConfig | SlackTriggerConfig | WebhookTriggerConfig

export interface Trigger {
  id: string
  agentId: string
  name: string
  type: TriggerType
  config: TriggerConfig
  enabled: boolean
  lastTriggeredAt?: number
  createdAt: number
  updatedAt: number
}

/** Set on a run that the server started again after a transient provider failure. */
export interface RunRetryInfo {
  /** 1-based number of this retry. */
  attempt: number
  /** The failed run it replaces. */
  previousRunId: string
}

export interface TriggerContext {
  triggerId: string
  triggerType: TriggerType
  payload?: string
  retry?: RunRetryInfo
  slackMeta?: {
    userId: string
    userName?: string
    channelId: string
    channelName?: string
    messageTs: string
    threadTs?: string
  }
}

/** Broadcast when an entity changes outside the browser (e.g. via the MCP server). */
export interface EntityChangedPayload {
  entity: 'agent' | 'trigger'
  id: string
  /** Owning agent, for triggers. */
  agentId?: string
}

export interface TriggerFiredPayload {
  triggerId: string
  agentId: string
  runId: string
  triggerType: TriggerType
}

/**
 * Whether the viewer can see an entity an agent points at.
 * - `visible`: the viewer owns it or it is shared with them.
 * - `hidden`: it exists and the agent still uses it, but it is not shared with the viewer.
 * - `missing`: the stored id matches nothing (the entity was deleted).
 */
export type AgentReferenceAccess = 'visible' | 'hidden' | 'missing'

/** The repository an agent is attached to. Carries no URL, credentials or paths. */
export interface AgentRepositoryReference {
  id: string
  access: AgentReferenceAccess
  /** Unset when `access` is `missing`. */
  name?: string
  defaultBranch?: string
  syncStatus?: RepoSyncStatus
  syncError?: string
}

/** A publish target an agent notifies. Carries no config, so no tokens or URLs. */
export interface AgentPublishTargetReference {
  id: string
  access: AgentReferenceAccess
  /** Unset when `access` is `missing`. */
  name?: string
  type?: PublishTargetType
  enabled?: boolean
}

/**
 * What an agent is attached to, resolved for the viewer. The pickers in the
 * editor list only what the viewer can see, so this is how the editor learns
 * about attachments that the viewer cannot pick from.
 */
export interface AgentReferences {
  repository?: AgentRepositoryReference
  publishTargets: AgentPublishTargetReference[]
}

// IPC API surface exposed via contextBridge
export interface ConduitAPI {
  agents: {
    list: () => Promise<AgentConfig[]>
    get: (id: string) => Promise<AgentConfig | null>
    /** The repository and publish targets the agent is attached to, including ones not shared with the viewer. */
    references: (id: string) => Promise<AgentReferences>
    create: (data: Omit<AgentConfig, 'id' | 'createdAt' | 'updatedAt'>) => Promise<AgentConfig>
    update: (id: string, data: Partial<Omit<AgentConfig, 'id' | 'createdAt' | 'updatedAt'>>) => Promise<AgentConfig>
    delete: (id: string) => Promise<void>
  }
  runs: {
    list: (agentId: string) => Promise<ExecutionRun[]>
    start: (agentId: string) => Promise<ExecutionRun>
    stop: (runId: string) => Promise<void>
    getLog: (runId: string) => Promise<RunLog>
  }
  onOutput: (cb: (payload: RunOutputPayload) => void) => () => void
  onRunEvents: (cb: (payload: RunEventsPayload) => void) => () => void
  onRunStatusChange: (cb: (payload: RunStatusChangePayload) => void) => () => void
  gist: {
    save: (content: string, gistId?: string) => Promise<string>
    load: (gistId: string) => Promise<string>
    list: () => Promise<GistSummary[]>
  }
  prefs: {
    get: <T>(key: string) => Promise<T | undefined>
    set: (key: string, value: unknown) => Promise<void>
  }
  shell: {
    openExternal: (url: string) => Promise<void>
  }
  globalMcps: {
    list: () => Promise<GlobalMcpServer[]>
    create: (data: Omit<GlobalMcpServer, 'id' | 'createdAt' | 'updatedAt'>) => Promise<GlobalMcpServer>
    update: (id: string, data: Partial<Omit<GlobalMcpServer, 'id' | 'createdAt' | 'updatedAt'>>) => Promise<GlobalMcpServer>
    delete: (id: string) => Promise<void>
    checkHealth: (serverConfig: McpServerEntry) => Promise<McpHealthResult>
    listTools: (serverConfig: McpServerEntry) => Promise<McpToolsResult>
  }
  runners: {
    /** Report which runner CLIs are installed and on the server's PATH. */
    checkCli: () => Promise<RunnerCliStatus[]>
  }
  agentCredentials: {
    /** Whether the acting user has a credential stored for each runner. */
    getStatus: () => Promise<AgentCredentialStatus>
    /** Store (or, with an empty string, clear) the acting user's credential for a runner. */
    set: (runner: RunnerType, value: string) => Promise<void>
  }
  runnerSettings: {
    /** The acting user's per-runner background-task timeout, in seconds (0 = indefinite). */
    getTimeouts: () => Promise<RunnerTimeouts>
    /** Set the acting user's background-task timeout for a runner, in seconds (0 = indefinite). */
    setTimeout: (runner: RunnerType, seconds: number) => Promise<void>
  }
  mcpTokens: {
    /** The acting user's active (unrevoked) MCP access tokens. */
    list: () => Promise<McpAccessToken[]>
    /** Mint a token; the plaintext is returned once and never again. */
    create: (input: McpAccessTokenInput) => Promise<CreatedMcpAccessToken>
    revoke: (id: string) => Promise<void>
  }
  maintenance: {
    /** Run the data-directory sweeper once, now, and report what was removed. */
    sweep: () => Promise<SweepResult>
    /** Measure current data-directory disk usage (total + reclaimable). */
    storageUsage: () => Promise<StorageUsage>
  }
  repos: {
    list: () => Promise<Repository[]>
    get: (id: string) => Promise<Repository | null>
    create: (data: RepositoryInput) => Promise<Repository>
    update: (id: string, data: Partial<RepositoryInput>) => Promise<Repository>
    delete: (id: string) => Promise<void>
    triggerSync: (id: string) => Promise<void>
    testConnection: (data: RepoTestConnectionInput) => Promise<{ success: boolean; message: string }>
    generateSshKey: () => Promise<SshKeyPairResult>
    /** Validate an uploaded private key and derive its public half. Nothing is stored. */
    describeSshKey: (privateKey: string) => Promise<SshPublicKeyInfo>
  }
  onRepoSyncStatus: (cb: (payload: RepoSyncStatusPayload) => void) => () => void
  publishTargets: {
    list: () => Promise<PublishTarget[]>
    get: (id: string) => Promise<PublishTarget | null>
    create: (data: Omit<PublishTarget, 'id' | 'createdAt' | 'updatedAt'>) => Promise<PublishTarget>
    update: (id: string, data: Partial<Omit<PublishTarget, 'id' | 'createdAt' | 'updatedAt'>>) => Promise<PublishTarget>
    delete: (id: string) => Promise<void>
    test: (type: PublishTargetType, config: PublishConfig) => Promise<{ success: boolean; error?: string }>
    checkHealth: (type: PublishTargetType, config: PublishConfig) => Promise<PublishTargetHealthResult>
  }
  triggers: {
    list: (agentId: string) => Promise<Trigger[]>
    get: (id: string) => Promise<Trigger | null>
    create: (data: Omit<Trigger, 'id' | 'createdAt' | 'updatedAt'>) => Promise<Trigger>
    update: (id: string, data: Partial<Omit<Trigger, 'id' | 'createdAt' | 'updatedAt'>>) => Promise<Trigger>
    delete: (id: string) => Promise<void>
  }
  onTriggerFired: (cb: (payload: TriggerFiredPayload) => void) => () => void
  mcpOAuth: {
    getStatus: (serverId: string, isGlobal: boolean) => Promise<McpOAuthStatus>
    startAuth: (serverId: string, isGlobal: boolean, redirectOrigin?: string) => Promise<{ authUrl: string }>
    revoke: (serverId: string, isGlobal: boolean) => Promise<void>
    probe: (serverConfig: McpServerEntry) => Promise<McpOAuthProbeResult>
  }
  onMcpOAuthComplete: (
    cb: (payload: { serverUrl: string; success: boolean; error?: string }) => void
  ) => () => void
  promptChat: {
    start: (agentId: string, runner: RunnerType) => Promise<string>
    send: (sessionId: string, message: string) => Promise<void>
    close: (sessionId: string) => Promise<void>
  }
  onPromptChatToken: (cb: (payload: { sessionId: string; token: string }) => void) => () => void
  onPromptChatDone: (cb: (payload: { sessionId: string; extractedPrompt?: string }) => void) => () => void
  onPromptChatError: (cb: (payload: { sessionId: string; error: string }) => void) => () => void
  shares: {
    list: (entityType: ShareableEntityType, entityId: string) => Promise<ResolvedShare[]>
    create: (data: { entityType: ShareableEntityType; entityId: string; targetType: 'user' | 'group' | 'everyone'; targetId?: string }) => Promise<Share>
    delete: (shareId: string) => Promise<void>
  }
  users: {
    list: () => Promise<User[]>
    search: (query: string) => Promise<User[]>
  }
  groups: {
    list: () => Promise<Group[]>
  }
  reports: {
    stats: (query: ReportQuery) => Promise<RunStats>
    timeseries: (query: TimeSeriesQuery) => Promise<TimeSeriesRow[]>
    leaderboard: (query: DateRange) => Promise<LeaderboardRow[]>
  }
  onShareChange: (cb: (payload: { entityType: ShareableEntityType; entityId: string }) => void) => () => void
  onEntityChange: (cb: (payload: EntityChangedPayload) => void) => () => void
}

declare global {
  interface Window {
    conduit: ConduitAPI
  }
}
