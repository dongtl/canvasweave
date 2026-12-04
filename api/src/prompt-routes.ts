import type {FastifyInstance} from 'fastify';
import type {Store} from './store.js';
import {fail} from './domain.js';

export function registerPromptRoutes(app: FastifyInstance, store: Store) {
  app.get<{Querystring: {query?: string; category?: string}}>('/api/resources/prompts', async req => {
    if ([req.query.query, req.query.category].some(value => value !== undefined && typeof value !== 'string')) {
      return fail('INVALID_QUERY', 'query and category must be strings');
    }
    return store.listPromptResources(req.query.query ?? '', req.query.category?.trim() ?? '');
  });
  app.get<{Params: {key: string}}>('/api/resources/prompts/:key', async req => {
    const item = await store.getPromptResource(req.params.key);
    return item ?? fail('PROMPT_NOT_FOUND', 'Prompt resource does not exist', 404);
  });
}
