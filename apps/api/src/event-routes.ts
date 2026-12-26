import {
  CreateEventRuleRequestSchema,
  type EventRuleListResponse,
  ProjectNameSchema,
  UpdateEventRuleRequestSchema,
  validationDetails,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {
  createEventRule,
  deleteEventRule,
  findEventRule,
  listEventRules,
  setEventRulePaused,
  updateEventRule,
} from './event-rule-store.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {invalidBody, readBody} from './request-body.ts';

/** Returns the routes that list, read, create, change, pause, resume and delete event rules. */
export function createEventRuleRoutes(database: Database): Hono {
  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof WorkspaceRefusalError) {
      return c.json(errorEnvelope(error.code, error.message), 409);
    }
    // The app that has these routes answers
    throw error;
  });

  app.get('/', async c => {
    const {data: project, error} = ProjectNameSchema.optional().safeParse(c.req.query('project'));
    if (error) {
      const details = validationDetails(error).map(({message}) => ({path: 'project', message}));
      return invalidBody(c, 'Invalid query', details);
    }
    const list: EventRuleListResponse = {eventRules: await listEventRules(database, {project})};
    return c.json(list);
  });

  app.post('/', async c => {
    const body = await readBody(c, CreateEventRuleRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid event rule', body.errors);
    }
    const rule = await createEventRule(database, body.value);
    if (!rule) {
      return c.json(errorEnvelope('NOT_FOUND', `Project ${body.value.project} not found`), 404);
    }
    return c.json(rule, 201, {Location: `/v1/event-rules/${rule.id}`});
  });

  app.get('/:id', async c => {
    const id = c.req.param('id');
    const rule = await findEventRule(database, id);
    return rule ? c.json(rule) : ruleNotFound(c, id);
  });

  app.put('/:id', async c => {
    const body = await readBody(c, UpdateEventRuleRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid event rule', body.errors);
    }
    const id = c.req.param('id');
    const rule = await updateEventRule(database, id, body.value);
    return rule ? c.json(rule) : ruleNotFound(c, id);
  });

  app.delete('/:id', async c => {
    const id = c.req.param('id');
    const rule = await deleteEventRule(database, id);
    return rule ? c.json(rule) : ruleNotFound(c, id);
  });

  app.post('/:id/pause', async c => {
    const id = c.req.param('id');
    const rule = await setEventRulePaused(database, id, /* paused= */ true);
    return rule ? c.json(rule) : ruleNotFound(c, id);
  });

  app.post('/:id/resume', async c => {
    const id = c.req.param('id');
    const rule = await setEventRulePaused(database, id, /* paused= */ false);
    return rule ? c.json(rule) : ruleNotFound(c, id);
  });

  return app;
}

function ruleNotFound(c: Context, id: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Event rule ${id} not found`), 404);
}
