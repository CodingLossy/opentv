import type { AspectRatio, ProjectMetadata } from '@shared/types';
import type { AgentTurnInput } from '../api/client';

export interface CreateProjectInput extends Pick<AgentTurnInput,
  'agentId' | 'modelId' | 'explicitSettings' | 'reasoning' | 'mode' | 'permissionMode' | 'mentions'> {
  name: string;
  kind?: ProjectMetadata['kind'];
  aspectRatio?: AspectRatio;
  description?: string;
  initialPrompt?: string;
  draftId?: string;
  source?: 'seedance_banner';
  entryId?: string;
  initialFiles?: File[];
  launchAgent?: boolean;
  // Attachment-only launches seed the director but send an empty user message.
  agentPrompt?: string;
}
