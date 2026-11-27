// /chat/completions : same as /v1/chat/completions, for clients configured with a base URL without /v1.
import { handleV1 } from '../../lib/v1.js';

export const onRequest = (context) => handleV1(context, 'chat/completions');
