import { pgTable, text, bigint, boolean, primaryKey, uniqueIndex } from 'drizzle-orm/pg-core'

// All timestamps are unix ms (bigint). Booleans are native pg booleans.
// JSON-shaped columns remain TEXT (serialized) for simplicity; switch to
// jsonb later if you want server-side filtering by JSON fields.

// ── Auth & Users ───────────────────────────────────────────────────────────

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  name: text('name').notNull(),
  avatarUrl: text('avatar_url'),
  lastLoginAt: bigint('last_login_at', { mode: 'number' }).notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

export const groups = pgTable('groups', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  parentGroupId: text('parent_group_id'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

export const userGroups = pgTable('user_groups', {
  userId: text('user_id').notNull(),
  groupId: text('group_id').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.groupId] }),
}))

export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  accessToken: text('access_token').notNull(),
  refreshToken: text('refresh_token'),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

export const shares = pgTable('shares', {
  id: text('id').primaryKey(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id'),
  createdBy: text('created_by').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
}, (table) => ({
  uniqueShare: uniqueIndex('unique_share').on(table.entityType, table.entityId, table.targetType, table.targetId),
}))

// ── Existing Tables ────────────────────────────────────────────────────────

export const oauthTokens = pgTable('oauth_tokens', {
  serverUrl: text('server_url').notNull(),
  // userId for personal tokens; '__global__' for shared/global MCP tokens.
  tokenOwner: text('token_owner').notNull().default('__global__'),
  // The real user who authorized this token (for display), even for global.
  connectedByUserId: text('connected_by_user_id'),
  accessToken: text('access_token').notNull(),   // encrypted at rest
  refreshToken: text('refresh_token'),            // encrypted at rest
  expiresAt: bigint('expires_at', { mode: 'number' }),
  tokenType: text('token_type').notNull().default('Bearer'),
  scope: text('scope'),
}, (table) => ({
  pk: primaryKey({ columns: [table.serverUrl, table.tokenOwner] }),
}))

export const mcpOAuthClients = pgTable('mcp_oauth_clients', {
  serverUrl: text('server_url').primaryKey(),
  clientId: text('client_id').notNull(),
  clientSecretEnc: text('client_secret_enc'),      // encrypted; null for public clients
  authorizationEndpoint: text('authorization_endpoint').notNull(),
  tokenEndpoint: text('token_endpoint').notNull(),
  // Canonical MCP resource URI (RFC 8707 / RFC 9728). Sent as the `resource`
  // indicator on auth + token requests so the issued token is audience-bound to
  // the MCP server. Discovered from protected-resource / AS metadata; falls back
  // to the server URL.
  resource: text('resource'),
  // The exact redirect URI this client was DCR-registered with. The provider
  // validates every auth/token request's redirect_uri against what the client
  // registered, so we reuse a cached client only when this matches the current
  // redirect URI; otherwise it's stale and we re-register.
  redirectUri: text('redirect_uri'),
  registrationData: text('registration_data'),     // raw DCR response JSON
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

// Short-lived pending OAuth authorization state (PKCE verifier, target server,
// resolved client, redirect URI, resource), keyed by the OAuth `state` param.
// Persisted rather than kept in-process so the /mcp/oauth/callback can find it on
// ANY pod in a multi-replica deployment (an in-memory Map is lost when the
// callback load-balances to a different pod → "reauth then disconnected"). The
// payload is encrypted at rest and consumed (deleted) on use; rows expire ~10 min.
export const mcpOAuthPending = pgTable('mcp_oauth_pending', {
  state: text('state').primaryKey(),
  dataEnc: text('data_enc').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

// API keys/tokens for the agent CLIs (claude/amp/cursor), encrypted at rest.
// One row per (user, runner). A run uses the acting user's key, or any user's
// most recently saved key for that CLI when the acting user has none.
export const agentCredentials = pgTable('agent_credentials', {
  userId: text('user_id').notNull(),
  runner: text('runner').notNull(),
  valueEnc: text('value_enc').notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.runner] }),
}))

// Per-user, per-runner background-task timeout in seconds (0 = run indefinitely).
// Injected as the runner's wait-ceiling env var at launch. One row per (user, runner).
export const runnerSettings = pgTable('runner_settings', {
  userId: text('user_id').notNull(),
  runner: text('runner').notNull(),
  bgTaskTimeoutSeconds: bigint('bg_task_timeout_seconds', { mode: 'number' }).notNull().default(0),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.runner] }),
}))

// Personal access tokens for Conduit's own MCP endpoint (`/api/mcp`). Only the
// SHA-256 hash of the token is stored; the plaintext is shown once at creation.
export const mcpAccessTokens = pgTable('mcp_access_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull(),
  // First characters of the plaintext token, so users can tell tokens apart.
  tokenPrefix: text('token_prefix').notNull(),
  scope: text('scope').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }),
  lastUsedAt: bigint('last_used_at', { mode: 'number' }),
  revokedAt: bigint('revoked_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
}, (table) => ({
  tokenHashIdx: uniqueIndex('mcp_access_tokens_token_hash').on(table.tokenHash),
}))

// Version history of agent prompts. Each row is the prompt as it stood after a
// change (the first change of an agent also records a 'baseline' row holding the
// pre-change prompt), so any earlier version can be inspected or restored.
export const promptRevisions = pgTable('prompt_revisions', {
  id: text('id').primaryKey(),
  agentId: text('agent_id').notNull(),
  prompt: text('prompt').notNull(),
  // 'baseline' | 'ui' | 'mcp' | 'restore'
  source: text('source').notNull(),
  note: text('note'),
  createdBy: text('created_by'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
})

export const agents = pgTable('agents', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  runner: text('runner').notNull(),
  prompt: text('prompt').notNull(),
  envVars: text('env_vars').notNull().default('{}'),
  mcpConfig: text('mcp_config').notNull().default('{"mcpServers":{}}'),
  gistId: text('gist_id'),
  workingDir: text('working_dir'),
  publishTargetIds: text('publish_target_ids'),
  skillIds: text('skill_ids'),
  repositoryId: text('repository_id'),
  effort: text('effort'),
  model: text('model'),
  bgTaskTimeoutSeconds: bigint('bg_task_timeout_seconds', { mode: 'number' }),
  memoryCapMb: bigint('memory_cap_mb', { mode: 'number' }),
  workerMemoryMib: bigint('worker_memory_mib', { mode: 'number' }),
  enableRepoMcps: boolean('enable_repo_mcps').notNull().default(false),
  ownerId: text('owner_id'),
  // Soft-delete tombstone: unix ms when the agent was deleted, else null. We never
  // hard-delete agents — runs.agent_id FKs them (RESTRICT) and deleting would
  // orphan run history. Soft-deleted agents are filtered from all listings.
  deletedAt: bigint('deleted_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

export const globalMcpServers = pgTable('global_mcp_servers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  serverKey: text('server_key').notNull(),
  serverConfig: text('server_config').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  ownerId: text('owner_id'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

export const publishTargets = pgTable('publish_targets', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  type: text('type').notNull().default('slack'),
  config: text('config').notNull().default('{}'),
  enabled: boolean('enabled').notNull().default(true),
  ownerId: text('owner_id'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

export const skills = pgTable('skills', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  content: text('content').notNull(),
  ownerId: text('owner_id').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

export const repositories = pgTable('repositories', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  defaultBranch: text('default_branch').notNull().default('main'),
  authMethod: text('auth_method').notNull().default('none'),
  syncStatus: text('sync_status').notNull().default('pending'),
  syncError: text('sync_error'),
  lastSyncedAt: bigint('last_synced_at', { mode: 'number' }),
  clonePath: text('clone_path'),
  ownerId: text('owner_id'),
  githubAppId: text('github_app_id'),
  githubPrivateKeyEnc: text('github_private_key_enc'),
  gitlabTokenEnc: text('gitlab_token_enc'),
  sshPrivateKeyEnc: text('ssh_private_key_enc'),
  sshPublicKey: text('ssh_public_key'),
  sshKnownHosts: text('ssh_known_hosts'),
  commitAuthorName: text('commit_author_name'),
  commitAuthorEmail: text('commit_author_email'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

export const triggers = pgTable('triggers', {
  id: text('id').primaryKey(),
  agentId: text('agent_id')
    .notNull()
    .references(() => agents.id),
  name: text('name').notNull(),
  type: text('type').notNull(),
  config: text('config').notNull().default('{}'),
  enabled: boolean('enabled').notNull().default(true),
  lastTriggeredAt: bigint('last_triggered_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
})

export const runs = pgTable('runs', {
  id: text('id').primaryKey(),
  agentId: text('agent_id')
    .notNull()
    .references(() => agents.id),
  status: text('status').notNull(),
  startedAt: bigint('started_at', { mode: 'number' }).notNull(),
  endedAt: bigint('ended_at', { mode: 'number' }),
  durationMs: bigint('duration_ms', { mode: 'number' }),
  workspacePath: text('workspace_path'),
  logPath: text('log_path').notNull(),
  exitCode: bigint('exit_code', { mode: 'number' }),
  triggerContext: text('trigger_context'),
  startedBy: text('started_by'),
  lastLine: text('last_line'),
  workerKind: text('worker_kind'),
  workerId: text('worker_id'),
  usage: text('usage'),
})
