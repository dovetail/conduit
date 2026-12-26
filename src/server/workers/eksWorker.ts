/**
 * EKS worker factory: one Kubernetes Job per run. Selected with
 * CONDUIT_WORKER_FACTORY=eks.
 *
 * Each run gets a Job named conduit-run-<runId> running the conduit-worker
 * image with CONDUIT_WORKER_ID=eks-<runId>. The pod connects back to this
 * server's /ws/worker control plane (token from a K8s Secret) and the factory
 * dispatches the RunSpec to that exact worker via assignTo — so secrets only
 * ever travel over the authenticated WSS channel, never through the Job spec.
 * When the run exits (or is cancelled/fails) the Job is deleted; finished Jobs
 * also self-clean via ttlSecondsAfterFinished.
 *
 * Required env: CONDUIT_EKS_WORKER_IMAGE, CONDUIT_SERVER_URL (or CONDUIT_BASE_URL),
 * plus CONDUIT_WORKER_TOKEN must match the Secret's value.
 * Optional env: CONDUIT_EKS_NAMESPACE (default "default"),
 * CONDUIT_EKS_TOKEN_SECRET_NAME/KEY (default "conduit-worker-token"/"token"),
 * CONDUIT_EKS_SERVICE_ACCOUNT, CONDUIT_EKS_IMAGE_PULL_POLICY (default
 * "IfNotPresent"), CONDUIT_EKS_JOB_TTL_SECONDS (default 300),
 * CONDUIT_EKS_CPU_REQUEST/LIMIT, CONDUIT_EKS_MEMORY_REQUEST/LIMIT,
 * CONDUIT_WORKER_CONNECT_TIMEOUT_MS (default 600000 — pod startup + image pull).
 * Cluster credentials come from the standard kubeconfig resolution
 * (KUBECONFIG, ~/.kube/config, or in-cluster service account).
 */
import { BatchV1Api, KubeConfig } from '@kubernetes/client-node'
import type { RunSpec, WorkerEventSink, WorkerFactory, WorkerHandle } from '../../shared/worker'
import type { WorkerControlPlane } from '../workerControl'
import { WORKER_CONNECT_TIMEOUT_MS } from '../workerControl'
import { resolveWorkerReconnectTimeoutMs } from '../../shared/workerControl'
import { createFinalizeGate, markNotRetryable, resolveWorkerServerUrl } from './cloudConfig'
import { reporter } from '../observability'

/** Added to the delivery window before an undelivered exit deletes its Job. */
const FINALIZE_GRACE_MS = 60_000

export interface EksWorkerConfig {
  namespace: string
  image: string
  serverUrl: string
  tokenSecretName: string
  tokenSecretKey: string
  serviceAccount?: string
  imagePullPolicy: string
  jobTtlSeconds: number
  connectTimeoutMs: number
  resources?: {
    requests?: { cpu?: string; memory?: string }
    limits?: { cpu?: string; memory?: string }
  }
}

export function resolveEksConfig(env: NodeJS.ProcessEnv = process.env): EksWorkerConfig {
  const image = env.CONDUIT_EKS_WORKER_IMAGE?.trim()
  if (!image) {
    throw new Error('CONDUIT_EKS_WORKER_IMAGE is required when CONDUIT_WORKER_FACTORY=eks')
  }
  const requests = {
    cpu: env.CONDUIT_EKS_CPU_REQUEST?.trim() || undefined,
    memory: env.CONDUIT_EKS_MEMORY_REQUEST?.trim() || undefined,
  }
  const limits = {
    cpu: env.CONDUIT_EKS_CPU_LIMIT?.trim() || undefined,
    memory: env.CONDUIT_EKS_MEMORY_LIMIT?.trim() || undefined,
  }
  return {
    namespace: env.CONDUIT_EKS_NAMESPACE?.trim() || 'default',
    image,
    serverUrl: resolveWorkerServerUrl(env),
    tokenSecretName: env.CONDUIT_EKS_TOKEN_SECRET_NAME?.trim() || 'conduit-worker-token',
    tokenSecretKey: env.CONDUIT_EKS_TOKEN_SECRET_KEY?.trim() || 'token',
    serviceAccount: env.CONDUIT_EKS_SERVICE_ACCOUNT?.trim() || undefined,
    imagePullPolicy: env.CONDUIT_EKS_IMAGE_PULL_POLICY?.trim() || 'IfNotPresent',
    jobTtlSeconds: Number(env.CONDUIT_EKS_JOB_TTL_SECONDS) || 300,
    connectTimeoutMs: WORKER_CONNECT_TIMEOUT_MS,
    resources:
      requests.cpu || requests.memory || limits.cpu || limits.memory
        ? {
            requests: requests.cpu || requests.memory ? requests : undefined,
            limits: limits.cpu || limits.memory ? limits : undefined,
          }
        : undefined,
  }
}

const SHUTDOWN_DEADLINE_MS = 8_000
const SHUTDOWN_RETRY_BACKOFF_MS = 250

export class EksWorkerFactory implements WorkerFactory {
  readonly kind = 'eks'
  private batchApi: BatchV1Api
  /** Created Jobs that have not yet been deleted, keyed by runId. */
  private readonly active = new Map<string, string>()
  /** Runs whose worker has started execution; shutdown leaves these Jobs running. */
  private readonly started = new Set<string>()
  /** In-flight createNamespacedJob calls so shutdown waits and deletes any Job they create. */
  private readonly launching = new Set<Promise<void>>()
  /** In-flight delete calls keyed by jobName so shutdown and startRun share one delete. */
  private readonly deleting = new Map<string, Promise<boolean>>()
  private readonly shutdownDeadlineMs: number
  private closed = false

  constructor(
    private controlPlane: WorkerControlPlane,
    private config: EksWorkerConfig,
    batchApi?: BatchV1Api,
    options?: { shutdownDeadlineMs?: number }
  ) {
    if (batchApi) {
      this.batchApi = batchApi
    } else {
      const kc = new KubeConfig()
      kc.loadFromDefault()
      this.batchApi = kc.makeApiClient(BatchV1Api)
    }
    this.shutdownDeadlineMs = options?.shutdownDeadlineMs ?? SHUTDOWN_DEADLINE_MS
  }

  async startRun(spec: RunSpec, sink: WorkerEventSink): Promise<WorkerHandle> {
    const { runId } = spec
    const workerId = `eks-${runId}`
    const jobName = `conduit-run-${runId}`

    if (this.closed) {
      throw markNotRetryable(
        new Error(`EKS worker factory is shutting down; refusing to start run ${runId}`)
      )
    }

    // Delete the Job when the run ends for any reason. Fires into the wrapped
    // sink so it happens on normal exit, failure, and lease-loss alike, but not
    // before the outcome is recorded: the pod holds the only copy of the
    // terminal frame the server may ask for again.
    const deleteWhenRecorded = createFinalizeGate(() => {
      void this.deleteJob(jobName, runId)
    }, resolveWorkerReconnectTimeoutMs() + FINALIZE_GRACE_MS)
    let exited = false
    const wrappedSink: WorkerEventSink = {
      onEvent: (ev) => sink.onEvent(ev),
      onDurableEvent: sink.onDurableEvent ? (ev) => sink.onDurableEvent!(ev) : undefined,
      onError: (err) => sink.onError?.(err),
      onExit: (status, exitCode) => {
        exited = true
        const result = sink.onExit(status, exitCode)
        deleteWhenRecorded(result)
        return result
      },
    }

    let finishLaunch!: () => void
    const launchDone = new Promise<void>((resolve) => {
      finishLaunch = resolve
    })
    this.launching.add(launchDone)

    try {
      await this.batchApi.createNamespacedJob({
        namespace: this.config.namespace,
        body: this.buildJobManifest(jobName, workerId, spec),
      })
      // Register before signaling launchDone so shutdown() observes the Job in
      // active instead of racing past an empty launching set.
      this.active.set(runId, jobName)
    } catch (err) {
      throw new Error(
        `Failed to create Kubernetes Job ${jobName} in namespace ${this.config.namespace}: ` +
          (err instanceof Error ? err.message : String(err)),
        { cause: err }
      )
    } finally {
      this.launching.delete(launchDone)
      finishLaunch()
    }

    if (this.closed) {
      await this.deleteJob(jobName, runId)
      throw markNotRetryable(
        new Error(`EKS worker factory is shutting down; deleted Job ${jobName} for run ${runId}`)
      )
    }

    try {
      const handle = await this.controlPlane.assignTo(workerId, spec, wrappedSink, this.config.connectTimeoutMs)
      if (this.closed && !exited) {
        // Shutdown counted this run as unstarted and is deleting its Job, so
        // the replacement server must not be left waiting for its worker.
        void handle.cancel().catch(() => {})
        throw new Error(`EKS worker factory is shutting down; run ${runId} had only just started`)
      }
      if (this.active.has(runId) && !this.deleting.has(jobName)) {
        this.started.add(runId)
      }
      return {
        ...handle,
        cancel: async () => {
          // Graceful first (SIGTERM via the control plane), then remove the
          // Job so the pod can't linger if the worker is wedged.
          await handle.cancel()
          await this.deleteJob(jobName, runId)
        },
      }
    } catch (err) {
      // Pod never connected / never started — remove the Job so it doesn't
      // keep retrying (backoffLimit 0, but the Job object itself remains).
      // Background deletion returns before Kubernetes terminates the pod, so
      // teardown is not confirmed and the failed start must not be retried.
      await this.deleteJob(jobName, runId)
      throw markNotRetryable(err)
    }
  }

  private buildJobManifest(jobName: string, workerId: string, spec: RunSpec) {
    const labels = {
      'app.kubernetes.io/name': 'conduit-worker',
      'app.kubernetes.io/managed-by': 'conduit',
      'conduit.dev/run-id': spec.runId,
      'conduit.dev/agent-id': spec.agentId,
    }
    return {
      metadata: { name: jobName, namespace: this.config.namespace, labels },
      spec: {
        ttlSecondsAfterFinished: this.config.jobTtlSeconds,
        backoffLimit: 0,
        template: {
          metadata: { labels },
          spec: {
            restartPolicy: 'Never' as const,
            serviceAccountName: this.config.serviceAccount,
            containers: [
              {
                name: 'worker',
                image: this.config.image,
                imagePullPolicy: this.config.imagePullPolicy,
                command: ['node', 'out/worker/index.js'],
                env: [
                  { name: 'CONDUIT_SERVER_URL', value: this.config.serverUrl },
                  { name: 'CONDUIT_WORKER_ID', value: workerId },
                  {
                    name: 'CONDUIT_WORKER_TOKEN',
                    valueFrom: {
                      secretKeyRef: {
                        name: this.config.tokenSecretName,
                        key: this.config.tokenSecretKey,
                      },
                    },
                  },
                ],
                resources: this.config.resources,
              },
            ],
          },
        },
      },
    }
  }

  private deleteJob(jobName: string, runId: string): Promise<boolean> {
    const existing = this.deleting.get(jobName)
    if (existing) return existing
    const pending = this.deleteJobOnce(jobName, runId).finally(() => {
      this.deleting.delete(jobName)
    })
    this.deleting.set(jobName, pending)
    return pending
  }

  private async deleteJobOnce(jobName: string, runId: string): Promise<boolean> {
    try {
      await this.batchApi.deleteNamespacedJob({
        name: jobName,
        namespace: this.config.namespace,
        propagationPolicy: 'Background',
      })
      this.active.delete(runId)
      this.started.delete(runId)
      return true
    } catch (err) {
      // 404 is fine (TTL controller beat us to it); anything else is worth a
      // signal since it leaks cluster resources.
      const status = (err as { statusCode?: number }).statusCode ?? (err as { code?: number }).code
      if (status === 404) {
        this.active.delete(runId)
        this.started.delete(runId)
        return true
      }
      console.error(`[workers/eks] Failed to delete Job ${jobName} (run ${runId}):`, err)
      reporter.captureException(err, {
        tags: { component: 'workers/eks', op: 'deleteJob', runId },
      })
      return false
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true
    const deadline = Date.now() + this.shutdownDeadlineMs
    const unstarted = () => [...this.active.entries()].filter(([runId]) => !this.started.has(runId))
    while (this.launching.size > 0 || unstarted().length > 0) {
      if (unstarted().length > 0) {
        await Promise.allSettled(
          unstarted().map(([runId, jobName]) => this.deleteJob(jobName, runId))
        )
      }
      if (this.launching.size === 0 && unstarted().length === 0) return
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) {
        throw new Error(
          `Failed to delete ${unstarted().length} EKS Job(s) and drain ${this.launching.size} in-flight launch(es) before shutdown deadline`
        )
      }
      const waitMs =
        unstarted().length > 0 ? Math.min(SHUTDOWN_RETRY_BACKOFF_MS, remainingMs) : remainingMs
      if (this.launching.size > 0) {
        await waitWithTimeout(Promise.race([...this.launching]), waitMs)
      } else {
        await new Promise((r) => setTimeout(r, waitMs))
      }
    }
  }
}

function waitWithTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    timer.unref()
  })
  return Promise.race([promise.then(() => undefined, () => undefined), timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}
