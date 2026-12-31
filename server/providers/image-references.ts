export { firstFalImage, withConsistencyImages } from '../../shared/consistency-images.ts';
import { maskDestination } from '../../shared/image-mask.ts';
import type { ModelDescriptor, ProviderConfig } from '../../shared/types.ts';

export function checkMaskDestination(provider: ProviderConfig, model: ModelDescriptor, mask?: { route: string }) {
  if (mask && (!mask.route || maskDestination(provider, model)?.route !== mask.route)) {
    throw new Error('Image edit destination changed. Reattach the mask.');
  }
}
