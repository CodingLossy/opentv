import errors from '../../../shared/local-image-errors.json' with { type: 'json' };
import videoErrors from '../../../shared/local-video-errors.json' with { type: 'json' };
import comfyErrors from './comfy-errors.json' with { type: 'json' };
import type { Locale } from './locale.ts';

const workflow = /^\d+ 个节点失败，跳过 \d+ 个依赖节点。请重试 .*? · /s;
const providerDetail = /^(?:OpenDesign|WaveSpeed|AtlasCloud|fal\.ai|OpenAI|Gemini|Anthropic|Compatible)\b[:：\s]/i;
const errorDetail = /^[\w.-]+[:：]|\b(?:HTTP\s*\d{3}|error|failed|failure|rejected|denied|timeout|payment required)\b|insufficient[_\s]|失败[:：]|错误[:：]/i;

export function comfyOperationMessage(message: string, locale: Locale) {
  const prefix = workflow.exec(message);
  if (!prefix) return directOperation(message, locale);

  // Labels can span several fields. Stop before a provider can quote another error.
  let tail = message.slice(prefix[0].length);
  while (true) {
    const operation = directOperation(tail, locale);
    if (operation) return operation;
    const end = tail.indexOf(' · ');
    if (end < 0) return;
    const field = tail.slice(0, end);
    if (providerDetail.test(field) || errorDetail.test(field)) return;
    tail = tail.slice(end + 3);
  }
}

function directOperation(raw: string, locale: Locale) {
  if (/^Local ComfyUI\/FreeVideo \/history failed \(HTTP 40[13]\)$/.test(raw)) return comfyErrors.history[locale];
  if (/^ComfyUI \/upload\/image failed \(HTTP [45]\d\d\)(?::|$)/.test(raw)) return comfyErrors.upload[locale];
}

// Saved jobs and canvas nodes retain only the server message.
export function localMediaMessage(message: string | undefined, locale: Locale) {
  if (!message) return;
  const operation = comfyOperationMessage(message, locale);
  if (operation) return operation;
  for (const copy of Object.values(comfyErrors)) {
    if (Object.values(copy).includes(message)) return copy[locale];
  }
  for (const copy of [...Object.values(errors), ...Object.values(videoErrors)]) {
    if (Object.values(copy).includes(message)) return copy[locale];
    for (const hint of Object.values(copy)) {
      if (message.endsWith(' · ' + hint)) return message.slice(0, -hint.length) + copy[locale];
    }
  }
}

// Older submissions and transfer failures have no structured code in saved jobs.
// Match the provider operation, never just an engine name in a node label.
export function localVideoHttpFailure(message: string) {
  if (/(?:^| · )(?:Local )?(?:ComfyUI(?:\/FreeVideo)?|FreeVideo|SGLang|Tela)(?: \/(?:prompt|v1\/videos))? failed \(HTTP 4\d\d\)(?::|$)/i.test(message)) {
    return 'submit';
  }
  if (/(?:^| · )(?:(?:SGLang|Tela) video (?:poll|content download) failed|Failed to download local output) \(HTTP 4\d\d\)$/i.test(message)) {
    return 'transfer';
  }
}
