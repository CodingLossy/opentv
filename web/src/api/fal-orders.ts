import { apiRequest } from './client';
import { videoOrderApi } from './video-orders';

// Only used by the lazy canvas and workflow action modules.
export const falOrders = videoOrderApi(apiRequest);
