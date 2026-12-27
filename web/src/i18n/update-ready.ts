import { BRAND } from '../../../shared/brand.ts';
import type { Locale } from './locale';

const text = {
  'zh-CN': {
    title: (version: string) => `${BRAND.displayName} ${version} 新版本已就绪`,
    body: '选择“稍后”将在退出时自动更新。重启前会保存画布；有生成或 Agent 任务在运行时会先提示你。',
    restart: '立即重启更新',
    later: '稍后',
    skipVersion: '暂不更新此版本',
    status: (version: string) => `新版本 ${version} 已就绪`,
    region: '应用更新',
  },
  'en-US': {
    title: (version: string) => `${BRAND.displayName} ${version} is ready`,
    body: 'Choose Later to update on quit. Your canvas is saved first, and you are asked to wait if generations or agents are running.',
    restart: 'Restart to Update',
    later: 'Later',
    skipVersion: 'Skip this version',
    status: (version: string) => `Version ${version} is ready to install`,
    region: 'App update',
  },
  'ja-JP': {
    title: (version: string) => `${BRAND.displayName} ${version} の準備ができました`,
    body: '「後で」を選ぶと終了時に更新されます。キャンバスは先に保存され、生成やエージェントの実行中は待つよう案内されます。',
    restart: '再起動して更新',
    later: '後で',
    skipVersion: 'このバージョンをスキップ',
    status: (version: string) => `新しいバージョン ${version} の準備ができました`,
    region: 'アプリの更新',
  },
  'ko-KR': {
    title: (version: string) => `${BRAND.displayName} ${version} 준비 완료`,
    body: '나중에를 선택하면 종료 시 업데이트됩니다. 캔버스는 먼저 저장되며, 생성이나 에이전트가 실행 중이면 기다리도록 안내합니다.',
    restart: '다시 시작하여 업데이트',
    later: '나중에',
    skipVersion: '이 버전 건너뛰기',
    status: (version: string) => `새 버전 ${version} 준비 완료`,
    region: '앱 업데이트',
  },
} satisfies Record<Locale, unknown>;

export function updateReadyText(locale: string) {
  return text[locale as Locale] ?? text['en-US'];
}
