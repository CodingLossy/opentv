import { BRAND } from '../../../shared/brand.ts';

export const mcpZh = {
  mcpEndpoint: 'HTTP Streamable MCP 地址',
  copyFailed: '复制失败，请允许访问剪贴板后重试。',
  privateConfig: '配置含会话令牌，仅粘贴到信任的客户端。',
  syncRetry: '同步失败。请检查宿主配置后重新同步。',
  repair: '一键修复',
  verifyFailed: '配置已更新，但连接验证失败',
  staleSession: 'HTTP 会话授权或地址已失效。选择「一键修复」重新连接本机服务。',
  httpSession: `重启 ${BRAND.displayName} 后，手动复制的 HTTP 配置会失效。请重新复制配置，或使用受管 Stdio 自动重连。`,
  httpAvailability: `使用 HTTP 时请保持 ${BRAND.displayName} 运行。`,
};

export const mcpEn = {
  mcpEndpoint: 'HTTP Streamable MCP Endpoint',
  copyFailed: 'Allow clipboard access and try copying again.',
  privateConfig: 'This configuration includes a session token. Paste it only into a trusted client.',
  syncRetry: 'Sync failed. Check the host configuration and try again.',
  repair: 'Repair',
  verifyFailed: 'Setup finished, but connection verification failed',
  staleSession: 'HTTP session authorization or address is stale. Choose Repair to reconnect to this app.',
  httpSession: `Copied HTTP settings expire when ${BRAND.displayName} restarts. Copy them again or use Managed Stdio to reconnect automatically.`,
  httpAvailability: `Keep ${BRAND.displayName} open to use HTTP.`,
};

export const mcpAssetToolsZh = {
  opentv_list_assets: {
    summary: '列出项目内已生成或导入的图片、视频、音频、脚本与 3D 资产。',
    keywords: '素材 资产 列表 媒体 文件',
  },
  opentv_extract_video_frame: {
    summary: '从本地视频截取首帧、尾帧或指定时间的画面，保存为 PNG，默认创建图片节点。',
    keywords: '视频 截帧 首帧 尾帧 当前帧 图片 PNG',
  },
  opentv_import_asset: {
    summary: '一步导入本地图片、视频、音频、字幕或脚本文件并登记为项目素材。',
    keywords: '导入 本地 文件 素材 图片 视频 音频 字幕',
  },
  opentv_inspect_media: {
    summary: '用 FFprobe 验收媒体文件的时长、分辨率、帧率、音轨与编码质量。',
    keywords: '媒体 验收 检测 信息 分辨率 时长 ffprobe',
  },
};
