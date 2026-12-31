import { ambiguousCandidateLabel, resolveEntityReference } from '../../shared/entity-references.ts';
import type { StoryEntity } from '../../shared/types.ts';
import copy from './entity-mention-copy.json' with { type: 'json' };

export function entityMentionContext(
  entities: readonly StoryEntity[] | undefined,
  entityRef: string,
  label: string | undefined,
  seen: Set<string>,
): string | null {
  const resolution = resolveEntityReference(entities, entityRef, label);
  if (resolution.status === 'resolved') {
    const { entity, index } = resolution.match;
    const key = `entity:${index}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const visual = entity.visualPrompt ? `${copy.visual}${entity.visualPrompt}` : '';
    const refImg = entity.refAssetPath ? `${copy.referenceImage}${entity.refAssetPath}` : '';
    const voice = entity.voiceId ? `${copy.voice}${entity.voiceId}` : '';
    return `${copy.resolvedPrefix}${entity.id} [${entity.kind}] "${entity.name}": ${entity.description}${visual}${voice}${refImg}`;
  }
  if (resolution.status === 'ambiguous') {
    const key = `ambiguous:${resolution.matches.map(({ index }) => index).join(',')}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const format = {
      withVoice: (name: string, voice: string) => copy.candidateWithVoice.replace('{name}', name).replace('{voice}', voice),
      withoutVoice: (name: string) => copy.candidateNoVoice.replace('{name}', name),
    };
    const names = [...new Set(resolution.matches.map(({ entity }) =>
      ambiguousCandidateLabel(entity, resolution.matches, format)))].join(copy.namesSeparator);
    const mentionLabel = label && label !== entityRef ? ` "${label}"` : '';
    return `${copy.ambiguousPrefix}${entityRef}${mentionLabel}${copy.ambiguousSuffix}${names}${copy.ambiguousGuidance}`;
  }
  const key = `missing:${entityRef}`;
  if (seen.has(key)) return null;
  seen.add(key);
  return `${copy.missingPrefix}${entityRef} "${label || entityRef}"`;
}
