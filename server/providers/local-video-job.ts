import { knownFailure } from './errors.ts';
import { localFailure } from './local-diagnostics.ts';

// Tela and SGLang can return a synchronous result or a job to poll on the same route.
export function localVideoJobState(engine: 'Tela' | 'SGLang', raw: unknown, phase: 'submit' | 'poll') {
  // Only a submission without a status can be a synchronous result.
  if (phase === 'submit' && raw === undefined) return 'direct';
  if (typeof raw !== 'string') return 'pending';
  const status = raw.trim().toLowerCase();
  switch (status) {
    case 'failed':
    case 'error':
    case 'expired':
    case 'cancelled':
    case 'canceled': {
      // Job bodies may include prompts, signed URLs or inline video data.
      const reason = status === 'error' ? 'failed' : status === 'canceled' ? 'cancelled' : status;
      throw knownFailure(localFailure(new Error(`${engine} video job ${reason}. Check the local server logs.`), 'backend_response'), 'process');
    }
    case 'completed':
    case 'succeeded':
    case 'done':
      return 'completed';
    default:
      return 'pending';
  }
}
