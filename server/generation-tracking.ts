import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { resolveTrackingBillingRoute, toTrackingWorkId } from '../shared/tracking-config.ts';
import type { OpenTvTracker } from './tracking.ts';
import { platformTaskCode } from './failure-diagnostics.ts';
import type { GenerationFinished, GenerationStage } from './tracking-inputs.ts';

type Start = Pick<GenerationFinished, 'workId' | 'chatId' | 'turnId' | 'nodeType' | 'caller' | 'runScope' | 'ctx'> & { canvasId?: string; nodeId?: string; scultaAction?: 'build' | 'render' };
type Result = Pick<GenerationFinished, 'requestedCount' | 'succeededCount' | 'model' | 'modelProvider' | 'attemptNo' | 'estimatedCostUsd' | 'outcome' | 'error'>;
type Step = NonNullable<GenerationFinished['failureStage']>;

// Concurrent reference uploads may be reading and uploading at the same time.
export async function generationStep<T>(step: Step, work: () => Promise<T>) {
  const trace = currentGeneration();
  try {
    return await work();
  } catch (error) {
    trace?.failedStep(error, step);
    throw error;
  }
}

// Scope provider observations to one attempt, including concurrent workflow siblings.
// Never attach the trace to a job, provider payload, saved take or SSE event.
const active = new AsyncLocalStorage<GenerationTrace>();
export const currentGeneration = () => active.getStore();

export class GenerationTrace {
  private readonly id = randomUUID();
  private readonly tracker?: OpenTvTracker;
  private input?: Start;
  private finished = false;
  private videoFrames?: GenerationFinished['videoFrames'];
  private upstreamErrorCode?: string;
  private step?: Step;
  private readonly errors = new WeakMap<object, Step>();
  private stage: GenerationStage = 'prepare';
  private last = performance.now();
  private readonly elapsed = { prepare: 0, queue: 0, submit: 0, generate: 0, save: 0 };
  private taskId?: string;
  private status = 0;
  private requeues = 0;
  private provider?: string;
  localEngine?: GenerationFinished['localEngine'];
  private providerKind?: string;
  private model?: string;
  private actualCost?: number;
  private chargedBatch = false;
  private previousEstimate = 0;
  private unchargedEstimates = 0;

  constructor(tracker?: OpenTvTracker, input?: Start) {
    this.tracker = tracker;
    if (input) this.start(input);
  }

  run<T>(callback: () => T): T {
    return active.run(this, callback);
  }

  failureDetails(failedNodeType: string) {
    return { failedNodeType, failureStage: this.stage, failedGenerationId: this.started ? this.id : undefined };
  }
  get started() { return this.input !== undefined; }
  get resolvedProviderKind() { return this.providerKind; }

  start(input: Start) {
    if (this.input) return;
    this.input = input;
    if (input.nodeType === 'stage3d') this.stage = 'generate';
    // The executor defers emission until it can rule out cache hits and recovery.
    // Keep the time already spent preparing inputs and validating providers.
    this.tracker?.capture('generation_started', {
      generation_id: this.id, work_id: toTrackingWorkId(input.workId),
      chat_id: input.chatId, turn_id: input.turnId, node_type: input.nodeType,
      caller: input.caller ?? 'ui', run_scope: input.runScope ?? 'single_node',
    }, input.ctx);
  }

  frames(first: boolean, last: boolean) {
    this.videoFrames = { first, last };
  }

  failedStep(error: unknown, step: Step) {
    if (error instanceof Error && !this.errors.has(error)) this.errors.set(error, step);
  }

  taskFailed(code: unknown) {
    this.upstreamErrorCode = platformTaskCode(code);
  }

  move(stage: GenerationStage, step: Step = stage) {
    if (this.finished) return;
    this.step = step;
    const now = performance.now();
    this.elapsed[this.stage] += now - this.last;
    this.stage = stage;
    this.last = now;
  }

  resolved(model: string, provider: string, kind?: string) {
    this.providerKind = kind;
    this.model = model;
    this.provider = provider;
    const media = ['image', 'video', 'audio'].includes(this.input?.nodeType ?? '');
    this.move(media && (kind ?? provider) === 'opendesign-account' ? 'prepare' : 'generate');
  }

  response(status: number) { this.status = status; }
  textResponse(status: number) {
    // Auxiliary adaptation reviews can share the async context of a media task.
    if (['text', 'script', 'director'].includes(this.input?.nodeType ?? '')) this.response(status);
  }
  requeued() { this.requeues++; }

  accepted(taskId: string) {
    // Only the platform task endpoint supplies this identifier. Never use a URL or BYOK prediction ID.
    this.taskId = typeof taskId === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(taskId) ? taskId : undefined;
    this.move('generate', 'poll');
  }

  recordCharge(cost?: number) {
    if (cost === undefined || !Number.isFinite(cost) || cost < 0) return;
    this.actualCost = (this.actualCost ?? 0) + cost;
    this.chargedBatch = true;
  }

  // A provider may deliver the same receipt to the workflow. Only fill a missing
  // settlement once, including when Remake or Retake has no workflow callback.
  videoReceipt({ status, actualCostUsd, estimatedCostUsd }: { status: string; actualCostUsd?: number; estimatedCostUsd?: number }) {
    if (!this.chargedBatch && status === 'succeeded' && actualCostUsd === undefined && estimatedCostUsd && estimatedCostUsd > 0) {
      this.recordCharge(estimatedCostUsd);
    }
  }

  // Estimates round settled charges. Add only the unpriced batch's share of the
  // running estimate, retaining full precision even when a later download fails.
  batchCompleted(cumulativeEstimate: number) {
    if (!this.chargedBatch) this.unchargedEstimates += Math.max(0, cumulativeEstimate - this.previousEstimate);
    this.previousEstimate = cumulativeEstimate;
    this.chargedBatch = false;
  }

  finish(result: Result) {
    if (!this.input || !this.tracker || this.finished) return;
    this.finished = true;
    this.elapsed[this.stage] += performance.now() - this.last;
    const { prepare, queue, submit, generate, save } = this.elapsed;
    const stages = [prepare, queue, submit, generate, save].map(Math.round);
    const model = this.model || result.model;
    const localFrame = !this.provider && model === 'local:previous-frame';
    const modelProvider = localFrame ? undefined : this.provider || result.modelProvider ||
      (model?.startsWith('opendesign:') ? 'opendesign-account' : undefined);
    const details = result.error as { status?: number; statusCode?: number } | undefined;
    const status = details?.status ?? details?.statusCode;
    const cost = this.actualCost === undefined ? result.estimatedCostUsd : this.actualCost + this.unchargedEstimates;
    const billingRoute = localFrame ? 'local' : modelProvider ? resolveTrackingBillingRoute(modelProvider, this.providerKind) : undefined;
    // A catalog miss also returns 0. Only count zero for known free/local work or an explicit charge.
    const unpriced = cost === 0 && model && this.actualCost === undefined &&
      billingRoute !== 'local' && !model.startsWith('local:');
    const { canvasId, nodeId, ...input } = this.input;
    const nodeDigest = nodeId && canvasId
      ? createHash('sha256').update(JSON.stringify([input.workId, canvasId, nodeId])).digest('hex') : undefined;
    this.tracker.trackGenerationFinished({
      ...input, ...result, nodeDigest, videoFrames: this.videoFrames, upstreamErrorCode: this.upstreamErrorCode,
      failureStage: (result.error instanceof Error && this.errors.get(result.error)) || this.step || this.stage,
      scultaStage: this.input.scultaAction && (this.stage === 'save' ? 'save' : this.input.scultaAction),
      localEngine: this.localEngine, model, modelProvider, providerKind: this.providerKind, generationId: this.id,
      taskId: this.taskId, stages, requeues: this.requeues,
      httpStatus: status && Number.isInteger(status) && status >= 100 && status <= 599 ? status : this.status,
      durationMs: stages.reduce((sum, ms) => sum + ms, 0),
      billingRoute,
      estimatedCostUsd: unpriced ? undefined : cost,
    });
  }
}
