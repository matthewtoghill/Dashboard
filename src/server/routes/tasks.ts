import { FastifyInstance } from 'fastify';
import { eq, desc, asc, and, ne, inArray, sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import { AppDatabase } from '../db/index.ts';
import { tasks, projects, subtasks, taskAdoLinks, taskSourceLinks, claudeSessions, taskEvents, DbTask, DbSubtask, DbTaskAdoLink } from '../db/schema.ts';
import {
  CreateTaskInputSchema,
  UpdateTaskInputSchema,
  CreateSubtaskInputSchema,
  CreateTaskNoteInputSchema,
  ReviewTaskInputSchema,
  UpdateSubtaskInputSchema,
  BulkTaskIdsSchema,
  MergeTaskInputSchema,
  Task,
  Subtask,
  TaskAdoLink,
  TaskPriority,
  TaskStatus,
} from '../../shared/types.ts';
import { Recurrence, RecurrenceSchema, nextOccurrence } from '../../shared/recurrence.ts';
import { toIsoDate } from '../../shared/dates.ts';
import { diffTask, latestNotes, listTaskEvents, recentTaskEvents, recordTaskEvents, requestSource } from '../taskEvents.ts';

function serializeSubtask(row: DbSubtask): Subtask {
  return {
    id: row.id,
    taskId: row.taskId,
    title: row.title,
    isCompleted: Boolean(row.isCompleted),
    sortOrder: row.sortOrder,
  };
}

function parseRecurrence(json: string | null): Recurrence | null {
  if (!json) return null;
  try {
    const parsed = RecurrenceSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const stringifyRecurrence = (rule: Recurrence | null) => (rule ? JSON.stringify(rule) : null);

/**
 * Creates the next occurrence of a just-completed recurring task: same details, subtasks
 * reset, due on the next date. At most one occurrence per parent. Returns its id.
 */
function spawnNextOccurrence(
  db: AppDatabase,
  completed: DbTask,
  rule: Recurrence,
  now: number
): string | undefined {
  const existing = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.recurrenceParentId, completed.id))
    .get();
  if (existing) return undefined;

  const id = crypto.randomUUID();
  db.insert(tasks)
    .values({
      id,
      title: completed.title,
      description: completed.description,
      status: 'todo',
      priority: completed.priority,
      projectId: completed.projectId,
      tags: completed.tags,
      dueDate: nextOccurrence(rule, completed.dueDate, toIsoDate(new Date(now))),
      sortOrder: completed.sortOrder, // takes the completed task's place in manual order
      completedAt: null,
      createdAt: now,
      updatedAt: now,
      recurrence: completed.recurrence,
      recurrenceParentId: completed.id,
    })
    .run();
  recordTaskEvents(db, id, [{ kind: 'created' }], 'manual', now);
  setSourceUrls(db, id, listSourceUrls(db, completed.id), now);

  for (const sub of db.select().from(subtasks).where(eq(subtasks.taskId, completed.id)).all()) {
    db.insert(subtasks)
      .values({
        id: crypto.randomUUID(),
        taskId: id,
        title: sub.title,
        isCompleted: 0,
        sortOrder: sub.sortOrder,
      })
      .run();
  }
  return id;
}

/**
 * When a completed recurring task is reopened, remove the occurrence it spawned if nobody has
 * touched it yet; otherwise keep it. Returns which happened.
 */
function withdrawNextOccurrence(
  db: AppDatabase,
  parentId: string
): { removedOccurrenceId?: string; keptOccurrenceId?: string } {
  const child = db.select().from(tasks).where(eq(tasks.recurrenceParentId, parentId)).get();
  if (!child) return {};
  const subs = db.select().from(subtasks).where(eq(subtasks.taskId, child.id)).all();
  const untouched =
    child.status === 'todo' &&
    child.updatedAt === child.createdAt &&
    subs.every((s) => !s.isCompleted);
  if (!untouched) return { keptOccurrenceId: child.id };
  db.delete(tasks).where(eq(tasks.id, child.id)).run();
  return { removedOccurrenceId: child.id };
}

function serializeAdoLink(row: DbTaskAdoLink): TaskAdoLink {
  return {
    externalId: row.externalId,
    url: row.url,
    title: row.title,
    type: row.type,
    state: row.state,
    linkedAt: row.linkedAt,
  };
}

export function serializeTask(
  row: DbTask,
  taskSubtasks: Subtask[] = [],
  adoLinks: TaskAdoLink[] = [],
  latestNote: Task['latestNote'] = null,
  sourceUrls: string[] = []
): Task {
  let parsedTags: string[] = [];
  try {
    const raw = JSON.parse(row.tags);
    if (Array.isArray(raw)) {
      parsedTags = raw.map(String);
    }
  } catch {
    parsedTags = [];
  }

  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status as TaskStatus,
    priority: (row.priority ?? 0) as TaskPriority,
    projectId: row.projectId ?? null,
    tags: parsedTags,
    dueDate: row.dueDate ?? null,
    sortOrder: row.sortOrder,
    completedAt: row.completedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    statusBeforeArchive: row.statusBeforeArchive ?? null,
    recurrence: parseRecurrence(row.recurrence),
    recurrenceParentId: row.recurrenceParentId ?? null,
    holdReason: row.holdReason ?? null,
    heldSince: row.heldSince ?? null,
    plannedFor: row.plannedFor ?? null,
    mainThingOn: row.mainThingOn ?? null,
    reviewedAt: row.reviewedAt ?? null,
    latestNote,
    subtasks: taskSubtasks,
    adoLinks,
    sourceUrls,
  };
}

/** All tasks with their subtasks embedded, in stored order. */
export function listTasks(db: AppDatabase): Task[] {
  const rows = db
    .select()
    .from(tasks)
    .orderBy(asc(tasks.sortOrder), desc(tasks.createdAt))
    .all();

  const subtasksByTask = new Map<string, Subtask[]>();
  for (const sub of db.select().from(subtasks).orderBy(asc(subtasks.sortOrder)).all()) {
    const list = subtasksByTask.get(sub.taskId) ?? [];
    list.push(serializeSubtask(sub));
    subtasksByTask.set(sub.taskId, list);
  }

  const linksByTask = new Map<string, TaskAdoLink[]>();
  for (const link of db.select().from(taskAdoLinks).orderBy(asc(taskAdoLinks.linkedAt)).all()) {
    linksByTask.set(link.taskId, [...(linksByTask.get(link.taskId) ?? []), serializeAdoLink(link)]);
  }

  const sourcesByTask = new Map<string, string[]>();
  for (const link of db.select().from(taskSourceLinks).orderBy(asc(taskSourceLinks.linkedAt)).all()) {
    sourcesByTask.set(link.taskId, [...(sourcesByTask.get(link.taskId) ?? []), link.url]);
  }

  const notesByTask = latestNotes(db);

  return rows.map((row) =>
    serializeTask(
      row,
      subtasksByTask.get(row.id) ?? [],
      linksByTask.get(row.id) ?? [],
      notesByTask.get(row.id) ?? null,
      sourcesByTask.get(row.id) ?? []
    )
  );
}

/** The task's source links, oldest first. */
function listSourceUrls(db: AppDatabase, taskId: string): string[] {
  return db
    .select({ url: taskSourceLinks.url })
    .from(taskSourceLinks)
    .where(eq(taskSourceLinks.taskId, taskId))
    .orderBy(asc(taskSourceLinks.linkedAt))
    .all()
    .map((r) => r.url);
}

/** Makes `urls` the task's source links. Links already there keep their place; new ones follow in order. */
function setSourceUrls(db: AppDatabase, taskId: string, urls: string[], now: number): void {
  const removed = listSourceUrls(db, taskId).filter((url) => !urls.includes(url));
  if (removed.length) {
    db.delete(taskSourceLinks)
      .where(and(eq(taskSourceLinks.taskId, taskId), inArray(taskSourceLinks.url, removed)))
      .run();
  }
  urls.forEach((url, i) => {
    db.insert(taskSourceLinks).values({ taskId, url, linkedAt: now + i }).onConflictDoNothing().run();
  });
}

export async function registerTaskRoutes(app: FastifyInstance, db: AppDatabase) {
  const getTaskWithSubtasks = (taskId: string): Task | null => {
    const row = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) return null;
    const subRows = db
      .select()
      .from(subtasks)
      .where(eq(subtasks.taskId, taskId))
      .orderBy(asc(subtasks.sortOrder))
      .all();
    const links = db
      .select()
      .from(taskAdoLinks)
      .where(eq(taskAdoLinks.taskId, taskId))
      .orderBy(asc(taskAdoLinks.linkedAt))
      .all();
    return serializeTask(
      row,
      subRows.map(serializeSubtask),
      links.map(serializeAdoLink),
      latestNotes(db, taskId).get(taskId) ?? null,
      listSourceUrls(db, taskId)
    );
  };

  /** No project (or none given) counts as existing; checked so a stale id is a 400, not a 500. */
  const projectExists = (projectId: string | null | undefined) =>
    !projectId || !!db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get();

  // GET /api/tasks
  app.get('/api/tasks', async () => ({ tasks: listTasks(db) }));

  // POST /api/tasks
  app.post('/api/tasks', async (request, reply) => {
    const parseResult = CreateTaskInputSchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: 'Invalid task payload',
        details: parseResult.error.flatten(),
      });
    }

    const input = parseResult.data;
    if (!projectExists(input.projectId)) return reply.status(400).send({ error: 'Unknown project' });
    const now = Date.now();
    const id = crypto.randomUUID();
    const isDone = input.status === 'done';

    const newTask = {
      id,
      title: input.title,
      description: input.description,
      status: input.status,
      priority: input.priority,
      projectId: input.projectId,
      tags: JSON.stringify(input.tags),
      dueDate: input.dueDate,
      sortOrder: -now, // Place newest tasks at the top by default
      completedAt: isDone ? now : null,
      createdAt: now,
      updatedAt: now,
      recurrence: stringifyRecurrence(input.recurrence),
      plannedFor: input.plannedFor,
    };

    db.transaction(() => {
      db.insert(tasks).values(newTask).run();
      setSourceUrls(db, id, input.sourceUrls, now);
      recordTaskEvents(db, id, [{ kind: 'created' }], requestSource(request.headers), now);
    });

    return reply.status(201).send({ task: getTaskWithSubtasks(id)! });
  });

  // PATCH /api/tasks/:id
  app.patch<{ Params: { id: string } }>('/api/tasks/:id', async (request, reply) => {
    const { id } = request.params;
    const existing = db.select().from(tasks).where(eq(tasks.id, id)).get();

    if (!existing) {
      return reply.status(404).send({ error: 'Task not found' });
    }

    const parseResult = UpdateTaskInputSchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: 'Invalid update payload',
        details: parseResult.error.flatten(),
      });
    }

    const input = parseResult.data;
    if (!projectExists(input.projectId)) return reply.status(400).send({ error: 'Unknown project' });
    const now = Date.now();

    // Archiving keeps completedAt so restored tasks return to their previous state
    // and archived completions still count towards stats.
    let completedAt = existing.completedAt;
    if (input.status === 'done') {
      completedAt = existing.completedAt ?? now;
    } else if (input.status === 'todo' || input.status === 'in_progress' || input.status === 'on_hold') {
      completedAt = null;
    }
    if (input.completedAt !== undefined && completedAt !== null) completedAt = Math.min(input.completedAt, now);

    // On hold keeps a reason and start time; any other status clears them. Archiving a held
    // task keeps them so a restore returns it on hold.
    const status = input.status ?? existing.status;
    const held = status === 'on_hold' || (status === 'archived' && existing.heldSince !== null);
    const heldSince = held ? input.heldSince ?? existing.heldSince ?? now : null;
    const holdReason = held ? (input.holdReason !== undefined ? input.holdReason || null : existing.holdReason) : null;

    // Making a task the main thing plans it; unplanning it drops the main thing.
    const plannedFor =
      input.plannedFor !== undefined ? input.plannedFor : input.mainThingOn ? existing.plannedFor ?? input.mainThingOn : existing.plannedFor;
    const mainThingOn = plannedFor === null ? null : input.mainThingOn !== undefined ? input.mainThingOn : existing.mainThingOn;

    let statusBeforeArchive = existing.statusBeforeArchive;
    if (input.status === 'archived' && existing.status !== 'archived') {
      statusBeforeArchive = existing.status;
    } else if (input.status !== undefined && input.status !== 'archived') {
      statusBeforeArchive = null;
    }

    // Restoring a task archived while done is not a new completion: its next occurrence
    // was spawned when it was first completed (archiving keeps completedAt).
    const completing = input.status === 'done' && existing.status !== 'done' && existing.completedAt === null;
    const reopening =
      (input.status === 'todo' || input.status === 'in_progress' || input.status === 'on_hold') &&
      existing.status === 'done';

    const outcome = db.transaction(() => {
      if (mainThingOn && mainThingOn !== existing.mainThingOn) {
        db.update(tasks).set({ mainThingOn: null }).where(eq(tasks.mainThingOn, mainThingOn)).run();
      }
      db.update(tasks)
        .set({
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(input.tags !== undefined ? { tags: JSON.stringify(input.tags) } : {}),
          ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
          ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
          ...(input.recurrence !== undefined
            ? { recurrence: stringifyRecurrence(input.recurrence) }
            : {}),
          completedAt,
          statusBeforeArchive,
          holdReason,
          heldSince,
          plannedFor,
          mainThingOn,
          updatedAt: now,
        })
        .where(eq(tasks.id, id))
        .run();
      if (input.sourceUrls !== undefined) setSourceUrls(db, id, input.sourceUrls, now);

      const updated = db.select().from(tasks).where(eq(tasks.id, id)).get()!;
      recordTaskEvents(db, id, diffTask(existing, updated), requestSource(request.headers), now);
      const rule = parseRecurrence(updated.recurrence);
      if (completing && rule) {
        return { spawnedTaskId: spawnNextOccurrence(db, updated, rule, now) };
      }
      if (reopening) return withdrawNextOccurrence(db, id);
      return {};
    });

    return { task: getTaskWithSubtasks(id)!, ...outcome };
  });

  // GET /api/events?limit= — every task's activity, newest first
  app.get<{ Querystring: { limit?: string } }>('/api/events', async (request) => {
    const limit = Math.min(Math.max(Number(request.query.limit) || 100, 1), 2000);
    return { events: recentTaskEvents(db, limit) };
  });

  // GET /api/tasks/:id/events — activity log, newest first
  app.get<{ Params: { id: string } }>('/api/tasks/:id/events', async (request, reply) => {
    const { id } = request.params;
    if (!db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, id)).get()) {
      return reply.status(404).send({ error: 'Task not found' });
    }
    return { events: listTaskEvents(db, id) };
  });

  // POST /api/tasks/:id/notes — add a status note; counts as touching the task
  app.post<{ Params: { id: string } }>('/api/tasks/:id/notes', async (request, reply) => {
    const { id } = request.params;
    if (!db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, id)).get()) {
      return reply.status(404).send({ error: 'Task not found' });
    }
    const parsed = CreateTaskNoteInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues[0]?.message ?? 'Invalid note',
        details: parsed.error.flatten(),
      });
    }

    const now = Date.now();
    db.transaction(() => {
      recordTaskEvents(db, id, [{ kind: 'status_note', to: parsed.data.text }], requestSource(request.headers), now);
      db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, id)).run();
    });
    return reply.status(201).send({ task: getTaskWithSubtasks(id)! });
  });

  /** The status note `eventId` of task `id`; other event kinds are not editable. */
  const findNote = (id: string, eventId: string) =>
    db
      .select({ id: taskEvents.id })
      .from(taskEvents)
      .where(and(eq(taskEvents.id, eventId), eq(taskEvents.taskId, id), eq(taskEvents.kind, 'status_note')))
      .get();

  // PATCH /api/tasks/:id/notes/:eventId — rewrite a status note's text; its time stays
  app.patch<{ Params: { id: string; eventId: string } }>('/api/tasks/:id/notes/:eventId', async (request, reply) => {
    const { id, eventId } = request.params;
    if (!findNote(id, eventId)) return reply.status(404).send({ error: 'Status note not found' });
    const parsed = CreateTaskNoteInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues[0]?.message ?? 'Invalid note',
        details: parsed.error.flatten(),
      });
    }
    db.update(taskEvents).set({ to: parsed.data.text }).where(eq(taskEvents.id, eventId)).run();
    return { task: getTaskWithSubtasks(id)! };
  });

  // DELETE /api/tasks/:id/notes/:eventId — remove a status note
  app.delete<{ Params: { id: string; eventId: string } }>('/api/tasks/:id/notes/:eventId', async (request, reply) => {
    const { id, eventId } = request.params;
    if (!findNote(id, eventId)) return reply.status(404).send({ error: 'Status note not found' });
    db.delete(taskEvents).where(eq(taskEvents.id, eventId)).run();
    return reply.status(204).send();
  });

  // POST /api/tasks/:id/review — the weekly review kept the task; body { reviewedAt: null } undoes it.
  // Not an edit: updatedAt is left alone and nothing is logged.
  app.post<{ Params: { id: string } }>('/api/tasks/:id/review', async (request, reply) => {
    const { id } = request.params;
    if (!db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, id)).get()) {
      return reply.status(404).send({ error: 'Task not found' });
    }
    const parsed = ReviewTaskInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid review payload', details: parsed.error.flatten() });
    }
    const reviewedAt = parsed.data.reviewedAt === undefined ? Date.now() : parsed.data.reviewedAt;
    db.update(tasks).set({ reviewedAt }).where(eq(tasks.id, id)).run();
    return { task: getTaskWithSubtasks(id)! };
  });

  // POST /api/tasks/:id/merge — moves the ticked parts into body.intoId, then deletes or closes this task
  app.post<{ Params: { id: string } }>('/api/tasks/:id/merge', async (request, reply) => {
    const parsed = MergeTaskInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid merge payload', details: parsed.error.flatten() });
    }
    const input = parsed.data;
    const { id } = request.params;
    if (id === input.intoId) return reply.status(400).send({ error: 'Cannot merge a task into itself' });
    const from = db.select().from(tasks).where(eq(tasks.id, id)).get();
    const into = db.select().from(tasks).where(eq(tasks.id, input.intoId)).get();
    if (!from || !into) return reply.status(404).send({ error: 'Task not found' });

    const now = Date.now();
    const source = requestSource(request.headers);
    db.transaction(() => {
      const intoPatch: Partial<DbTask> = { updatedAt: now };
      if (input.links) {
        db.update(taskAdoLinks).set({ taskId: into.id }).where(eq(taskAdoLinks.taskId, from.id)).run();
        setSourceUrls(db, into.id, [...listSourceUrls(db, into.id), ...listSourceUrls(db, from.id)], now);
        db.delete(taskSourceLinks).where(eq(taskSourceLinks.taskId, from.id)).run();
        const sessions = db.select().from(claudeSessions).where(eq(claudeSessions.taskId, from.id)).all();
        db.update(claudeSessions).set({ taskId: into.id }).where(eq(claudeSessions.taskId, from.id)).run();
        recordTaskEvents(
          db,
          into.id,
          sessions.map((s) => ({ kind: 'session_linked' as const, to: s.title || s.sessionId })),
          source,
          now
        );
      }
      if (input.subtasks) {
        const last = db
          .select({ sortOrder: subtasks.sortOrder })
          .from(subtasks)
          .where(eq(subtasks.taskId, into.id))
          .orderBy(desc(subtasks.sortOrder))
          .get();
        const moving = db.select().from(subtasks).where(eq(subtasks.taskId, from.id)).orderBy(asc(subtasks.sortOrder)).all();
        moving.forEach((sub, i) => {
          db.update(subtasks)
            .set({ taskId: into.id, sortOrder: (last?.sortOrder ?? -1) + 1 + i })
            .where(eq(subtasks.id, sub.id))
            .run();
        });
      }
      if (input.notes && from.description.trim()) {
        intoPatch.description = into.description.trim()
          ? `${into.description.trimEnd()}

---

${from.description.trim()}`
          : from.description;
      }
      if (input.tags) {
        intoPatch.tags = JSON.stringify([...new Set([...JSON.parse(into.tags), ...JSON.parse(from.tags)])]);
      }
      db.update(tasks).set(intoPatch).where(eq(tasks.id, into.id)).run();
      recordTaskEvents(db, into.id, [{ kind: 'status_note', to: `Merged in "${from.title}"` }], source, now);

      if (input.remove === 'delete') {
        db.delete(tasks).where(eq(tasks.id, from.id)).run();
        return;
      }
      // Closing is not a completion of the work, so a recurring task spawns no next occurrence
      db.update(tasks)
        .set({
          status: 'done',
          completedAt: from.completedAt ?? now,
          holdReason: null,
          heldSince: null,
          updatedAt: now,
          ...(input.notes && from.description.trim() ? { description: '' } : {}),
        })
        .where(eq(tasks.id, from.id))
        .run();
      const closed = db.select().from(tasks).where(eq(tasks.id, from.id)).get()!;
      recordTaskEvents(
        db,
        from.id,
        [...diffTask(from, closed), { kind: 'status_note', to: `Merged into "${into.title}"` }],
        source,
        now
      );
    });

    return {
      task: getTaskWithSubtasks(into.id)!,
      ...(input.remove === 'close' ? { closed: getTaskWithSubtasks(from.id)! } : {}),
    };
  });

  // DELETE /api/tasks/:id
  app.delete<{ Params: { id: string } }>('/api/tasks/:id', async (request, reply) => {
    const { id } = request.params;
    const existing = db.select().from(tasks).where(eq(tasks.id, id)).get();

    if (!existing) {
      return reply.status(404).send({ error: 'Task not found' });
    }

    db.delete(tasks).where(eq(tasks.id, id)).run();
    return reply.status(204).send();
  });

  const parseIds = (body: unknown) => BulkTaskIdsSchema.safeParse(body);

  /** Runs a bulk update and logs the status change of each task it touched. */
  const withStatusEvents = <T>(ids: string[], update: () => T): T =>
    db.transaction(() => {
      const before = db.select().from(tasks).where(inArray(tasks.id, ids)).all();
      const result = update();
      const after = new Map(
        db.select().from(tasks).where(inArray(tasks.id, ids)).all().map((t) => [t.id, t])
      );
      for (const row of before) {
        recordTaskEvents(db, row.id, diffTask(row, after.get(row.id)!));
      }
      return result;
    });

  // POST /api/tasks/bulk-archive
  app.post('/api/tasks/bulk-archive', async (request, reply) => {
    const parsed = parseIds(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid ids', details: parsed.error.flatten() });
    }
    const result = withStatusEvents(parsed.data.ids, () =>
      db
        .update(tasks)
        .set({
          status: 'archived',
          // SQLite evaluates every SET expression against the old row, so this is the prior status
          statusBeforeArchive: sql`${tasks.status}`,
          updatedAt: Date.now(),
        })
        .where(and(inArray(tasks.id, parsed.data.ids), ne(tasks.status, 'archived')))
        .run()
    );
    return { archivedCount: result.changes };
  });

  // POST /api/tasks/bulk-restore — back to the status held before archiving. Tasks archived
  // before that was recorded go to done if they were completed, else todo.
  app.post('/api/tasks/bulk-restore', async (request, reply) => {
    const parsed = parseIds(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid ids', details: parsed.error.flatten() });
    }
    const result = withStatusEvents(parsed.data.ids, () =>
      db
        .update(tasks)
        .set({
          status: sql`COALESCE(${tasks.statusBeforeArchive}, CASE WHEN ${tasks.completedAt} IS NULL THEN 'todo' ELSE 'done' END)`,
          statusBeforeArchive: null,
          updatedAt: Date.now(),
        })
        .where(and(inArray(tasks.id, parsed.data.ids), eq(tasks.status, 'archived')))
        .run()
    );
    return { restoredCount: result.changes };
  });

  // POST /api/tasks/reorder — rewrites sort_order so `ids` sit in the given order, evenly spaced
  // across the range they already occupy (tasks hidden by the client's filter keep their place).
  // Used when a manual move finds no gap between neighbours. Not an edit, so updatedAt is kept.
  app.post('/api/tasks/reorder', async (request, reply) => {
    const parsed = parseIds(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid ids', details: parsed.error.flatten() });
    }
    const ids = parsed.data.ids;
    const rows = db
      .select({ sortOrder: tasks.sortOrder })
      .from(tasks)
      .where(inArray(tasks.id, ids))
      .all();
    if (new Set(ids).size !== ids.length || rows.length !== ids.length) {
      return reply.status(400).send({ error: 'Ids must be unique, existing tasks' });
    }

    const orders = rows.map((r) => r.sortOrder);
    const min = Math.min(...orders);
    const max = Math.max(...orders);
    const step = max > min ? (max - min) / (ids.length - 1) : 1;
    db.transaction((tx) => {
      ids.forEach((id, i) => {
        tx.update(tasks).set({ sortOrder: min + i * step }).where(eq(tasks.id, id)).run();
      });
    });
    return { reorderedCount: ids.length };
  });

  // POST /api/tasks/bulk-delete
  app.post('/api/tasks/bulk-delete', async (request, reply) => {
    const parsed = parseIds(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid ids', details: parsed.error.flatten() });
    }
    const result = db.delete(tasks).where(inArray(tasks.id, parsed.data.ids)).run();
    return { deletedCount: result.changes };
  });

  // POST /api/tasks/:taskId/subtasks
  app.post<{ Params: { taskId: string } }>(
    '/api/tasks/:taskId/subtasks',
    async (request, reply) => {
      const { taskId } = request.params;
      const existingTask = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!existingTask) {
        return reply.status(404).send({ error: 'Parent task not found' });
      }

      const parseResult = CreateSubtaskInputSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          error: 'Invalid subtask payload',
          details: parseResult.error.flatten(),
        });
      }

      const id = crypto.randomUUID();
      const now = Date.now();

      db.transaction(() => {
        db.insert(subtasks)
          .values({
            id,
            taskId,
            title: parseResult.data.title,
            isCompleted: 0,
            sortOrder: now,
          })
          .run();

        db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).run();
        recordTaskEvents(db, taskId, [{ kind: 'subtask_added', to: parseResult.data.title }], requestSource(request.headers), now);
      });

      const created = db.select().from(subtasks).where(eq(subtasks.id, id)).get();
      return reply.status(201).send({ subtask: serializeSubtask(created!) });
    }
  );

  // PATCH /api/subtasks/:id
  app.patch<{ Params: { id: string } }>('/api/subtasks/:id', async (request, reply) => {
    const { id } = request.params;
    const existing = db.select().from(subtasks).where(eq(subtasks.id, id)).get();
    if (!existing) {
      return reply.status(404).send({ error: 'Subtask not found' });
    }

    const parseResult = UpdateSubtaskInputSchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: 'Invalid subtask update payload',
        details: parseResult.error.flatten(),
      });
    }

    const input = parseResult.data;
    db.transaction(() => {
      db.update(subtasks)
        .set({
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.isCompleted !== undefined
            ? { isCompleted: input.isCompleted ? 1 : 0 }
            : {}),
          ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        })
        .where(eq(subtasks.id, id))
        .run();

      db.update(tasks)
        .set({ updatedAt: Date.now() })
        .where(eq(tasks.id, existing.taskId))
        .run();

      if (input.isCompleted !== undefined && input.isCompleted !== Boolean(existing.isCompleted)) {
        recordTaskEvents(db, existing.taskId, [
          {
            kind: input.isCompleted ? 'subtask_completed' : 'subtask_reopened',
            to: input.title ?? existing.title,
          },
        ], requestSource(request.headers));
      }
    });

    const updated = db.select().from(subtasks).where(eq(subtasks.id, id)).get();
    return { subtask: serializeSubtask(updated!) };
  });

  // DELETE /api/subtasks/:id
  app.delete<{ Params: { id: string } }>('/api/subtasks/:id', async (request, reply) => {
    const { id } = request.params;
    const existing = db.select().from(subtasks).where(eq(subtasks.id, id)).get();
    if (!existing) {
      return reply.status(404).send({ error: 'Subtask not found' });
    }

    db.delete(subtasks).where(eq(subtasks.id, id)).run();
    db.update(tasks)
      .set({ updatedAt: Date.now() })
      .where(eq(tasks.id, existing.taskId))
      .run();

    return reply.status(204).send();
  });
}
