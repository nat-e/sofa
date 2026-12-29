import {
  CreateScheduleRequestSchema,
  ProjectNameSchema,
  type ScheduleListResponse,
  UpdateScheduleRequestSchema,
  validationDetails,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {type IdentityEnv, requireUser} from './identity.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {invalidBody, readBody} from './request-body.ts';
import {InvalidCronError, type ScheduleManager} from './schedule-manager.ts';
import {findSchedule, listSchedules} from './schedule-store.ts';

/** Returns the routes that list, read, create, change, pause, resume, delete and run schedules. */
export function createScheduleRoutes(
  database: Database,
  schedules: ScheduleManager,
): Hono<IdentityEnv> {
  const app = new Hono<IdentityEnv>();

  app.onError((error, c) => {
    if (error instanceof WorkspaceRefusalError) {
      return c.json(errorEnvelope(error.code, error.message), 409);
    }
    if (error instanceof InvalidCronError) {
      return invalidBody(c, 'Invalid schedule', [{path: 'cron', message: error.message}]);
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
    const list: ScheduleListResponse = {schedules: await listSchedules(database, {project})};
    return c.json(list);
  });

  app.post('/', requireUser, async c => {
    const body = await readBody(c, CreateScheduleRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid schedule', body.errors);
    }
    const schedule = await schedules.create(body.value, c.get('user').id);
    if (!schedule) {
      return c.json(errorEnvelope('NOT_FOUND', `Project ${body.value.project} not found`), 404);
    }
    return c.json(schedule, 201, {Location: `/v1/schedules/${schedule.id}`});
  });

  app.get('/:id', async c => {
    const id = c.req.param('id');
    const schedule = await findSchedule(database, id);
    return schedule ? c.json(schedule) : scheduleNotFound(c, id);
  });

  app.put('/:id', async c => {
    const body = await readBody(c, UpdateScheduleRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid schedule', body.errors);
    }
    const id = c.req.param('id');
    const schedule = await schedules.update(id, body.value);
    return schedule ? c.json(schedule) : scheduleNotFound(c, id);
  });

  app.delete('/:id', async c => {
    const id = c.req.param('id');
    const schedule = await schedules.remove(id);
    return schedule ? c.json(schedule) : scheduleNotFound(c, id);
  });

  app.post('/:id/pause', async c => {
    const id = c.req.param('id');
    const schedule = await schedules.pause(id);
    return schedule ? c.json(schedule) : scheduleNotFound(c, id);
  });

  app.post('/:id/resume', async c => {
    const id = c.req.param('id');
    const schedule = await schedules.resume(id);
    return schedule ? c.json(schedule) : scheduleNotFound(c, id);
  });

  app.post('/:id/run', async c => {
    const id = c.req.param('id');
    const workspace = await schedules.runNow(id);
    return workspace
      ? c.json(workspace, 201, {Location: `/v1/workspaces/${workspace.name}`})
      : scheduleNotFound(c, id);
  });

  return app;
}

function scheduleNotFound(c: Context, id: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Schedule ${id} not found`), 404);
}
