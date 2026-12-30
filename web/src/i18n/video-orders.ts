import type { VideoOrder, WorkflowJob } from '@shared/types';
import type { Locale } from './index';

import { formatProgress } from './job-progress';

export function formatQueuedReason(
  job: Pick<WorkflowJob, 'queueReason' | 'queueAhead'> | undefined,
  locale: Locale,
): string {
  if (job?.queueReason !== 'video_slot') return formatProgress('progress.queue', locale);
  return formatProgress(job.queueAhead && job.queueAhead > 0 ? `progress.ahead:${job.queueAhead}` : 'progress.slot', locale);
}

const queueTranslations = {
  'zh-CN': {
    queued: '排队中',
    queuedEllipsis: '排队中…',
    queuedWaiting: '排队等待中',
    running: '生成中',
    generating: '正在生成…',
    generatingShort: '生成中…',
    done: '已完成',
    cancelled: '已取消',
    failed: '失败',
    cancelQueue: '取消排队',
    cancelQueueShort: '取消排队',
    cancelQueueNoCharge: '移出视频排队（未扣费）',
    cancelGeneration: '取消生成',
    cancelShort: '取消',
    stopAll: '停止全部',
    workflowRunning: '运行中',
    runningCount: (n: number) => `${n} 生成中`,
    queuedCount: (n: number) => `${n} 排队中`,
    videoQueued: '视频正在排队等待生成…',
    imageQueued: '图片正在排队等待生成…',
    audioQueued: '音频排队中…',
    jobKind: {
      workflow: '批量工作流',
      node: '节点生成',
      stitch: '视频合成',
      director: '3D 运镜录制',
      'extract-entities': '角色场景提取',
      export: '项目导出',
      import: '项目导入',
      'template-project': '模板创建',
      'template-canvas': '模板创建',
      'asset-copy': '素材复制',
      'asset-upload': '素材上传',
      'sculta-build': '3D 白模构建',
      'sculta-render': '3D 渲染',
      'agent-compact': '对话整理',
      'agent-message': 'Agent 回复',
    },
  },
  'en-US': {
    queued: 'Queued',
    queuedEllipsis: 'Queued…',
    queuedWaiting: 'Queued',
    running: 'Running',
    generating: 'Generating…',
    generatingShort: 'Generating…',
    done: 'Done',
    cancelled: 'Cancelled',
    failed: 'Failed',
    cancelQueue: 'Remove from queue',
    cancelQueueShort: 'Cancel Queue',
    cancelQueueNoCharge: 'Remove from queue (no charge)',
    cancelGeneration: 'Cancel generation',
    cancelShort: 'Cancel',
    stopAll: 'Stop all',
    workflowRunning: 'Running',
    runningCount: (n: number) => `${n} running`,
    queuedCount: (n: number) => `${n} queued`,
    videoQueued: 'Video clip queued…',
    imageQueued: 'Image queued…',
    audioQueued: 'Audio queued…',
    jobKind: {
      workflow: 'Workflow Run',
      node: 'Node Run',
      stitch: 'Video Stitch',
      director: '3D Recording',
      'extract-entities': 'Entity Extraction',
      export: 'Export',
      import: 'Import',
      'template-project': 'Template Setup',
      'template-canvas': 'Template Setup',
      'asset-copy': 'Asset Copy',
      'asset-upload': 'Asset Upload',
      'sculta-build': '3D Build',
      'sculta-render': '3D Render',
      'agent-compact': 'Context Compact',
      'agent-message': 'Agent Turn',
    },
  },
};

export const queueCopy: Record<Locale, typeof queueTranslations['zh-CN']> = {
  ...queueTranslations,
  'ja-JP': queueTranslations['en-US'],
  'ko-KR': queueTranslations['en-US'],
};

export function getQueueCopy(isZh: boolean) {
  return queueCopy[isZh ? 'zh-CN' : 'en-US'];
}

const translations = {
  'zh-CN': {
    original: '原工作区',
    timedOut: '等待超时，云端任务可能仍在处理中，仍可能扣费。',
    confirmNew: (id: string, saved: boolean) => `云端任务（${id}）${saved ? '的视频已取回' : '已确认未成功'}。重新下单可能重复扣费。确认提交新订单吗？`,
    pending: '平台已接单，仍可能扣费',
    ready: '生成成功，视频未保存',
    query: '继续查询并取回',
    recover: '取回原视频',
    cancelRisk: '取消仅停止本地等待，仍可能扣费',
    stopped: '仅停止本地等待，仍可能扣费',
    stoppedDuringSubmit: (workspace: string) => `仅停止本地等待，未收到任务号，${workspace} 仍可能扣费。`,
    stoppedToast: (workspace: string) => `仅停止本地等待，${workspace} 仍可能扣费。可在任务队列查询。`,
    queuedCancelledToast: '已取消排队（未扣费）',
    workflowCancelledQueuedToast: '已取消排队任务（未扣费）',
    workflowCancelledNoChargeToast: '已取消任务（未扣费）',
    workflowCancelledMixedToast: (queued: number, dispatched: number) =>
      `已取消 ${queued} 个排队任务（未扣费）；${dispatched} 个已提交镜头仍可能扣费，可在任务队列查询。`,
    workflowCancelledDispatchedToast: (dispatched: number) =>
      `仅停止本地等待，${dispatched} 个已提交镜头仍可能扣费，可在任务队列查询。`,
    regenerate: '已有订单会先查询并取回原视频。另下新单可能重复扣费。继续吗？',
    processing: '平台仍在处理，请稍后再查',
    reconciling: '提交结果待确认，请勿重复下单。可稍后继续查询并取回。',
    failed: '平台任务未成功',
    recovered: '已取回原视频',
    recoveryError: '取回失败',
    switchedEdit: (id: string) => `原订单（${id}）还没有结果。当前视频还没提交，重新下单可能会扣两次费用。`,
    newEdit: '用当前视频重新下单',
    switchedPending: (id: string) => id ? `原订单（${id}）还没有结果。当前设置还没提交，重新下单可能会扣两次费用。`
      : '未收到任务号，请先核对原工作区的订单。重新下单可能会扣两次费用。',
    orderChanged: '视频订单已变化，未提交新订单。请核对后再操作。',
    checkOriginal: '查询原订单',
    confirmNewOnce: '重新下单',
    reorderTitle: '重新下单？',
    reorderCancel: '取消',
    confirmNewOnceWarning: (id: string) => `原订单（${id}）还没有结果，之后仍可能完成并扣费。现在重新下单，可能会扣两次费用。`,
    recoverOriginal: '原订单的结果以后仍能取回，会另存为一个版本。',
    superseded: '已按新设置下单。原订单的结果取回后另存为一个版本，不覆盖当前视频。',
  },
  'en-US': {
    original: 'Original workspace',
    timedOut: 'Local wait timed out. The cloud task may still be processing and charges may apply.',
    confirmNew: (id: string, saved: boolean) => `Cloud task ${id} ${saved ? 'was recovered' : 'did not succeed'}. A new order may incur another charge. Place a new order?`,
    pending: 'Accepted. Charges may still apply.',
    ready: 'Generated. Video not saved.',
    query: 'Check and recover',
    recover: 'Recover original video',
    cancelRisk: 'Cancel stops local waiting only. Charges may still apply.',
    stopped: 'Stopped locally. Charges may still apply.',
    stoppedDuringSubmit: (workspace: string) => `Stopped locally. No task ID received. ${workspace} may still be charged.`,
    stoppedToast: (workspace: string) => `Stopped locally. ${workspace} may still be charged. Check Jobs for updates.`,
    queuedCancelledToast: 'Removed from queue (no charge)',
    workflowCancelledQueuedToast: 'Cancelled queued tasks (no charge)',
    workflowCancelledNoChargeToast: 'Cancelled workflow (no charge)',
    workflowCancelledMixedToast: (queued: number, dispatched: number) =>
      `Cancelled ${queued} queued task(s) (no charge); ${dispatched} submitted shot(s) may still incur charges. Check Jobs for updates.`,
    workflowCancelledDispatchedToast: (dispatched: number) =>
      `Stopped locally. ${dispatched} submitted shot(s) may still incur charges. Check Jobs for updates.`,
    regenerate: 'Existing orders will be checked for the original video. A new order may incur another charge. Continue?',
    processing: 'Still processing. Check again later.',
    reconciling: 'Submission result pending confirmation. Do not place another order. Check and recover later.',
    failed: 'The platform task did not succeed.',
    recovered: 'Original video recovered.',
    recoveryError: 'Recovery failed',
    switchedEdit: (id: string) => `The original order (${id}) is still pending. The current video hasn’t been submitted. Placing a new order may result in two charges.`,
    newEdit: 'Order with current video',
    switchedPending: (id: string) => id ? `The original order (${id}) is still pending. The current settings haven’t been submitted. Placing a new order may result in two charges.`
      : 'No task ID was received. Check orders in the original workspace first. You may be charged twice if you place a new order.',
    orderChanged: 'The video order changed. No new order was placed. Check it and try again.',
    checkOriginal: 'Check original order',
    confirmNewOnce: 'Place a new order',
    reorderTitle: 'Place a new order?',
    reorderCancel: 'Cancel',
    confirmNewOnceWarning: (id: string) => `The original order (${id}) is still pending. You may be charged if it completes. If you place a new order now, you may be charged twice.`,
    recoverOriginal: ' You can retrieve the result of the original order later. It will be saved as a separate version.',
    superseded: 'New order placed. The result of the original order will be saved as a separate version when retrieved.',
  },
};

// Only the model switch copy is translated. Other entries use English.
const switchCopy = {
  'ja-JP': {
    switchedEdit: (id: string) => `元の注文（${id}）はまだ結果が出ていません。現在の動画はまだ送信されていません。再注文すると二重に課金される可能性があります。`,
    newEdit: '現在の動画で再注文',
    switchedPending: (id: string) => id ? `元の注文（${id}）はまだ結果が出ていません。現在の設定ではまだ送信していません。再注文すると二重に課金される可能性があります。`
      : 'タスク ID を受信できませんでした。元のワークスペースで注文を確認してください。再注文すると二重に課金される可能性があります。',
    orderChanged: '動画の注文が変わりました。新規注文は送信していません。確認してからやり直してください。',
    checkOriginal: '元の注文を確認',
    confirmNewOnce: '再注文する',
    reorderTitle: '再注文しますか？',
    reorderCancel: 'キャンセル',
    confirmNewOnceWarning: (id: string) => `元の注文（${id}）はまだ結果が出ていませんが、後から完了して課金される可能性があります。今再注文すると二重に課金される可能性があります。`,
    recoverOriginal: '元の注文の結果は後から取得でき、別のバージョンとして保存されます。',
    superseded: '新しい設定で注文しました。元の注文の結果は取得時に別のバージョンとして保存されます。',
  },
  'ko-KR': {
    switchedEdit: (id: string) => `기존 주문(${id})의 결과가 아직 나오지 않았습니다. 현재 영상은 아직 제출되지 않았습니다. 다시 주문하면 요금이 두 번 청구될 수 있습니다.`,
    newEdit: '현재 동영상으로 다시 주문',
    switchedPending: (id: string) => id ? `기존 주문(${id})의 결과가 아직 나오지 않았습니다. 현재 설정으로는 아직 제출하지 않았습니다. 다시 주문하면 요금이 두 번 청구될 수 있습니다.`
      : '작업 ID를 받지 못했습니다. 먼저 기존 워크스페이스에서 주문을 확인하세요. 다시 주문하면 요금이 두 번 청구될 수 있습니다.',
    orderChanged: '영상 주문이 변경되었습니다. 새 주문은 넣지 않았습니다. 확인한 뒤 다시 시도하세요.',
    checkOriginal: '기존 주문 확인',
    confirmNewOnce: '다시 주문',
    reorderTitle: '다시 주문하시겠습니까?',
    reorderCancel: '취소',
    confirmNewOnceWarning: (id: string) => `기존 주문(${id})의 결과가 아직 나오지 않았지만 나중에 완료되어 요금이 청구될 수 있습니다. 지금 다시 주문하면 요금이 두 번 청구될 수 있습니다.`,
    recoverOriginal: ' 기존 주문의 결과는 나중에 가져올 수 있으며 별도 버전으로 저장됩니다.',
    superseded: '새 설정으로 주문했습니다. 기존 주문의 결과를 가져오면 별도 버전으로 저장됩니다.',
  },
};

export const videoOrders = {
  ...translations,
  'ja-JP': { ...translations['en-US'], ...switchCopy['ja-JP'] },
  'ko-KR': { ...translations['en-US'], ...switchCopy['ko-KR'] },
};

// `needs_reconciliation`: the platform has not confirmed the submission result yet.
export function falOrderNotice(copy: import('./index.ts').TranslationDict['falOrder'], order: VideoOrder) {
  if (!order.taskId) return copy.unknown;
  if (order.fal?.needsReview) return copy.needsReview;
  return order.status === 'pending' ? copy.pending : copy.ready;
}

export function pendingOrderNotice(copy: typeof translations['en-US'], waitTimedOut?: boolean | 'needs_reconciliation') {
  return waitTimedOut === 'needs_reconciliation' ? copy.reconciling : waitTimedOut ? copy.timedOut : copy.pending;
}

// Keep the promise tied to the original receipt, even when the replacement uses another channel.
// Each of these routes returns video bytes to restoreVideoOrder, which appends a superseded take.
const recoveryRoutes = {
  'openai-videos': true, 'ark-video': true, 'agnes-video': true, 'sync-lipsync': true,
  'runway-video': true, 'runway-reference': true, 'openrouter-reference': true,
  'runway-video-upscale': true, 'openrouter-video-upscale': true, 'imagineart-video': true, 'fal-video': false,
} satisfies Record<NonNullable<VideoOrder['compatible']>['protocol'], boolean>;

export function replacementConfirmation(copy: typeof videoOrders['en-US'], order: VideoOrder) {
  const channel = order.compatible;
  const recoverable = order.taskId?.trim() && (!channel ||
    (channel.providerId?.trim() && order.take?.modelId?.trim() && recoveryRoutes[channel.protocol] === true));
  const message = order.taskId ? copy.confirmNewOnceWarning(order.taskId) + (recoverable ? copy.recoverOriginal : '')
    : copy.switchedPending('');
  return [message, { title: copy.reorderTitle, confirmLabel: copy.confirmNewOnce, cancelLabel: copy.reorderCancel }] as const;
}
