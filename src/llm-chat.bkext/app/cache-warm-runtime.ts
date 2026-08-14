import { CacheWarmCandidate, CacheWarmManager, CacheWarmRequest } from './cache-warm-manager'
import { buildCandidateFingerprintMap } from './cache-warm-candidates'
import type { CacheUsage } from './providers/types'

type TimerHandle = ReturnType<typeof setTimeout>

export interface CacheWarmRuntimeTarget {
  conversationKey: string
  contentRevision: number
}

export interface CacheWarmRuntimeObservation {
  observedAt: number
  cacheReadInputTokens: number
  cacheWriteInputTokens: number
  candidates: CacheWarmCandidate[]
}

type CacheWarmRuntimeDependencies = {
  getContentRevision: () => number
  executeWarmRequest: (request: CacheWarmRequest) => Promise<CacheUsage | null | undefined>
  now?: () => number
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle
  clearTimer?: (handle: TimerHandle) => void
  manager?: CacheWarmManager
}

export class CacheWarmRuntime {
  private readonly manager: CacheWarmManager
  private readonly getContentRevision: CacheWarmRuntimeDependencies['getContentRevision']
  private readonly executeWarmRequest: CacheWarmRuntimeDependencies['executeWarmRequest']
  private readonly now: () => number
  private readonly setTimer: (callback: () => void, delayMs: number) => TimerHandle
  private readonly clearTimer: (handle: TimerHandle) => void
  private readonly targets = new Map<string, TrackedCacheWarmTarget>()
  private readonly timers = new Map<string, TimerHandle>()

  constructor(dependencies: CacheWarmRuntimeDependencies) {
    this.manager = dependencies.manager ?? new CacheWarmManager()
    this.getContentRevision = dependencies.getContentRevision
    this.executeWarmRequest = dependencies.executeWarmRequest
    this.now = dependencies.now ?? (() => Date.now())
    this.setTimer = dependencies.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.clearTimer = dependencies.clearTimer ?? ((handle) => clearTimeout(handle))
  }

  observe(
    target: CacheWarmRuntimeTarget,
    observation: CacheWarmRuntimeObservation
  ): void {
    this.targets.set(target.conversationKey, {
      target,
      fingerprintsByCandidateId: buildCandidateFingerprintMap(observation.candidates)
    })
    const decision = this.manager.recordObservation({
      conversationKey: target.conversationKey,
      observedAt: observation.observedAt,
      cacheReadInputTokens: observation.cacheReadInputTokens,
      cacheWriteInputTokens: observation.cacheWriteInputTokens,
      candidates: observation.candidates
    })

    if (decision.status === 'scheduled') {
      console.log(
        `LLM Chat: Cache warm scheduled (${decision.conversationKey}) at ${decision.runAt} ` +
        `candidate=${decision.candidateId} refreshesRemaining=${decision.refreshesRemaining}`
      )
      this.schedule(decision.conversationKey, decision.runAt)
      return
    }

    console.log(
      `LLM Chat: Cache warm skipped (${decision.conversationKey}) reason=${decision.reason} ` +
      `cacheReadInputTokens=${observation.cacheReadInputTokens} ` +
      `cacheWriteInputTokens=${observation.cacheWriteInputTokens} ` +
      `candidates=${observation.candidates.length}`
    )
    this.clearConversation(target.conversationKey)
  }

  cancel(conversationKey: string): void {
    this.clearConversation(conversationKey)
  }

  dispose(): void {
    for (const handle of Array.from(this.timers.values())) {
      this.clearTimer(handle)
    }
    this.timers.clear()
    this.targets.clear()
  }

  private schedule(conversationKey: string, runAt: number): void {
    const previous = this.timers.get(conversationKey)
    if (previous) {
      this.clearTimer(previous)
      this.timers.delete(conversationKey)
      console.log(`LLM Chat: Cache warm replaced existing timer (${conversationKey})`)
    }

    const delayMs = Math.max(0, runAt - this.now())
    console.log(
      `LLM Chat: Cache warm timer armed (${conversationKey}) delayMs=${delayMs} runAt=${runAt}`
    )
    const handle = this.setTimer(() => {
      void this.runScheduledRefresh(conversationKey)
    }, delayMs)
    this.timers.set(conversationKey, handle)
  }

  private async runScheduledRefresh(conversationKey: string): Promise<void> {
    this.timers.delete(conversationKey)
    console.log(`LLM Chat: Cache warm timer fired (${conversationKey})`)

    const tracked = this.targets.get(conversationKey)
    if (!tracked) {
      console.log(`LLM Chat: Cache warm canceled before refresh (${conversationKey}) reason=no-target`)
      this.clearConversation(conversationKey)
      return
    }

    if (this.getContentRevision() !== tracked.target.contentRevision) {
      console.log(
        `LLM Chat: Cache warm canceled (${conversationKey}) reason=content-changed`
      )
      this.clearConversation(conversationKey)
      return
    }

    const prepare = this.manager.prepareRefresh({
      conversationKey,
      now: this.now(),
      currentFingerprintsByCandidateId: tracked.fingerprintsByCandidateId
    })

    if (prepare.status !== 'ready') {
      console.log(
        `LLM Chat: Cache warm blocked (${conversationKey}) reason=${prepare.reason}`
      )
      if (prepare.reason === 'not-due') {
        const state = this.manager.getConversationState(conversationKey)
        if (state) {
          this.schedule(conversationKey, state.nextRunAt)
          return
        }
      }
      this.clearConversation(conversationKey)
      return
    }

    let usage: CacheUsage | null | undefined = null
    try {
      console.log(
        `LLM Chat: Cache warm executing (${conversationKey}) candidate=${prepare.candidateId}`
      )
      usage = await this.executeWarmRequest(prepare.request)
    } catch (error) {
      console.warn('LLM Chat: Cache warm refresh failed', error)
      this.clearConversation(conversationKey)
      return
    }

    const cacheReadInputTokens = Number(usage?.cache_read_input_tokens ?? 0)
    const cacheWriteInputTokens = Number(usage?.cache_creation_input_tokens ?? 0)
    const completion = this.manager.completeRefresh({
      conversationKey,
      completedAt: this.now(),
      cacheReadInputTokens,
      cacheWriteInputTokens
    })

    if (completion.status === 'rescheduled') {
      console.log(
        `LLM Chat: Cache warm rescheduled (${conversationKey}) ` +
        `nextRunAt=${completion.nextRunAt} cacheReadInputTokens=${cacheReadInputTokens} ` +
        `cacheWriteInputTokens=${cacheWriteInputTokens} ` +
        `refreshesRemaining=${completion.refreshesRemaining}`
      )
      this.schedule(conversationKey, completion.nextRunAt)
      return
    }

    console.log(
      `LLM Chat: Cache warm stopped (${conversationKey}) reason=${completion.reason} ` +
      `cacheReadInputTokens=${cacheReadInputTokens} ` +
      `cacheWriteInputTokens=${cacheWriteInputTokens}`
    )
    this.clearConversation(conversationKey)
  }

  private clearConversation(conversationKey: string): void {
    const timer = this.timers.get(conversationKey)
    if (timer) {
      this.clearTimer(timer)
      this.timers.delete(conversationKey)
    }
    this.targets.delete(conversationKey)
    this.manager.cancelConversation(conversationKey)
  }
}

type TrackedCacheWarmTarget = {
  target: CacheWarmRuntimeTarget
  fingerprintsByCandidateId: Record<string, string>
}
