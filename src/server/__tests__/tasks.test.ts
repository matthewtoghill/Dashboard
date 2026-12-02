import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../index.ts';
import {
  parseQuickAddSyntax,
  computeDashboardStats,
  countStreakDays,
  tasksToCsv,
  sortOrderForMove,
} from '../../client/utils/taskUtils.ts';
import type { Task } from '../../shared/types.ts';

describe('Tasks, Projects, Subtasks & Dashboard REST API', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const built = await buildApp({ dbPath: ':memory:' });
    app = built.app;
  });

  afterEach(async () => {
    await app.close();
  });

  it('keeps a hold reason and start time while on hold, through archive and restore', async () => {
    const id = (
      await app.inject({ method: 'POST', url: '/api/tasks', payload: { title: 'Renew certs' } })
    ).json().task.id;
    const patch = async (payload: object) =>
      (await app.inject({ method: 'PATCH', url: `/api/tasks/${id}`, payload })).json().task;

    // A reason sent while not on hold is ignored
    expect((await patch({ holdReason: 'ignored' })).holdReason).toBeNull();

    const held = await patch({ status: 'on_hold' });
    expect(held.status).toBe('on_hold');
    expect(typeof held.heldSince).toBe('number');
    expect(held.holdReason).toBeNull();

    const reasoned = await patch({ holdReason: '  Waiting on Jordan ' });
    expect(reasoned.holdReason).toBe('Waiting on Jordan');
    expect(reasoned.heldSince).toBe(held.heldSince);

    await app.inject({ method: 'POST', url: '/api/tasks/bulk-archive', payload: { ids: [id] } });
    await app.inject({ method: 'POST', url: '/api/tasks/bulk-restore', payload: { ids: [id] } });
    const restored = (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks[0];
    expect(restored.status).toBe('on_hold');
    expect(restored.holdReason).toBe('Waiting on Jordan');
    expect(restored.heldSince).toBe(held.heldSince);

    expect((await patch({ heldSince: 1_000 })).heldSince).toBe(1_000);

    const resumed = await patch({ status: 'in_progress' });
    expect(resumed.holdReason).toBeNull();
    expect(resumed.heldSince).toBeNull();
  });

  it('backdates a completion, ignoring it on open tasks and capping it at now', async () => {
    const id = (await app.inject({ method: 'POST', url: '/api/tasks', payload: { title: 'Late close' } })).json().task.id;
    const patch = async (payload: object) =>
      (await app.inject({ method: 'PATCH', url: `/api/tasks/${id}`, payload })).json().task;

    expect((await patch({ completedAt: 1_000 })).completedAt).toBeNull();
    expect((await patch({ status: 'done', completedAt: 2_000 })).completedAt).toBe(2_000);
    expect((await patch({ completedAt: 3_000 })).completedAt).toBe(3_000);
    expect((await patch({ completedAt: Date.now() + 86_400_000 })).completedAt).toBeLessThanOrEqual(Date.now());

    await app.inject({ method: 'POST', url: '/api/tasks/bulk-archive', payload: { ids: [id] } });
    expect((await patch({ completedAt: 4_000 })).completedAt).toBe(4_000);
  });

  describe('merge', () => {
    const create = async (payload: object) =>
      (await app.inject({ method: 'POST', url: '/api/tasks', payload })).json().task.id as string;
    const all = async () => (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks as Task[];
    const merge = (id: string, payload: object) => app.inject({ method: 'POST', url: `/api/tasks/${id}/merge`, payload });
    const events = async (id: string) =>
      (await app.inject({ method: 'GET', url: `/api/tasks/${id}/events` })).json().events as { kind: string; to: string | null }[];

    /** A task imported by mistake (ADO link, source, session, subtask, notes, tag) and the task it belongs in. */
    const setup = async () => {
      const keep = await create({ title: 'Keep', description: 'Kept notes', tags: ['a'], sourceUrls: ['https://x.test/1'] });
      await app.inject({ method: 'POST', url: `/api/tasks/${keep}/subtasks`, payload: { title: 'Keep step' } });
      const item = {
        externalId: 'workitem/42',
        title: 'Item 42',
        url: 'https://dev.azure.com/org/p/_workitems/edit/42',
        adoProject: 'p',
        type: 'Bug',
        state: 'Active',
      };
      await app.inject({ method: 'POST', url: '/api/ado/import', payload: { items: [item] } });
      const drop = (await all()).find((t) => t.title === 'Item 42')!.id;
      await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${drop}`,
        payload: { description: 'Dropped notes', tags: ['a', 'b'], sourceUrls: ['https://x.test/1', 'https://x.test/2'] },
      });
      await app.inject({ method: 'POST', url: `/api/tasks/${drop}/subtasks`, payload: { title: 'Drop step' } });
      await app.inject({ method: 'POST', url: '/api/claude/events', payload: { session_id: 's1', hook_event_name: 'SessionStart' } });
      await app.inject({ method: 'PATCH', url: '/api/claude/sessions/s1', payload: { taskId: drop } });
      return { keep, drop };
    };

    it('moves links, subtasks, notes and tags into the kept task and deletes the other', async () => {
      const { keep, drop } = await setup();
      const res = await merge(drop, { intoId: keep });
      expect(res.statusCode).toBe(200);
      const kept = res.json().task as Task;
      expect(kept.adoLinks.map((l) => l.externalId)).toEqual(['workitem/42']);
      expect(kept.sourceUrls).toEqual(['https://x.test/1', 'https://x.test/2']);
      expect(kept.subtasks.map((s) => s.title)).toEqual(['Keep step', 'Drop step']);
      expect(kept.description).toBe('Kept notes\n\n---\n\nDropped notes');
      expect(kept.tags).toEqual(['a', 'b']);
      expect((await all()).map((t) => t.id)).toEqual([keep]);
      const sessions = (await app.inject({ method: 'GET', url: '/api/claude/sessions' })).json().sessions;
      expect(sessions[0].taskId).toBe(keep);
      expect((await events(keep)).map((e) => e.to)).toContain('Merged in "Item 42"');
    });

    it('closes the other task and leaves unticked parts on it', async () => {
      const { keep, drop } = await setup();
      const res = await merge(drop, { intoId: keep, subtasks: false, notes: false, tags: false, remove: 'close' });
      const { task: kept, closed } = res.json() as { task: Task; closed: Task };
      expect(kept.adoLinks).toHaveLength(1);
      expect(kept.subtasks.map((s) => s.title)).toEqual(['Keep step']);
      expect(kept.description).toBe('Kept notes');
      expect(kept.tags).toEqual(['a']);
      expect(closed).toMatchObject({ status: 'done', adoLinks: [], sourceUrls: [], description: 'Dropped notes' });
      expect(closed.subtasks.map((s) => s.title)).toEqual(['Drop step']);
      expect((await events(drop)).map((e) => e.to)).toContain('Merged into "Keep"');
    });

    it('rejects merging into itself or a missing task', async () => {
      const id = await create({ title: 'Solo' });
      expect((await merge(id, { intoId: id })).statusCode).toBe(400);
      expect((await merge(id, { intoId: 'missing' })).statusCode).toBe(404);
      expect((await merge('missing', { intoId: id })).statusCode).toBe(404);
    });
  });

  it('edits and removes status notes, but no other events', async () => {
    const id = (await app.inject({ method: 'POST', url: '/api/tasks', payload: { title: 'Noted' } })).json().task.id;
    const add = (text: string) => app.inject({ method: 'POST', url: `/api/tasks/${id}/notes`, payload: { text } });
    await add('First');
    await add('Second');
    const events = async () =>
      (await app.inject({ method: 'GET', url: `/api/tasks/${id}/events` })).json().events as {
        id: string;
        kind: string;
        to: string | null;
        at: number;
      }[];
    const [second, first, created] = await events();
    const note = (eventId: string, method: 'PATCH' | 'DELETE', payload?: object) =>
      app.inject({ method, url: `/api/tasks/${id}/notes/${eventId}`, ...(payload ? { payload } : {}) });

    const edited = await note(second.id, 'PATCH', { text: '  Second,  fixed ' });
    expect(edited.json().task.latestNote).toEqual({ text: 'Second, fixed', at: second.at });
    expect((await note(second.id, 'PATCH', { text: ' ' })).statusCode).toBe(400);

    expect((await note(second.id, 'DELETE')).statusCode).toBe(204);
    expect((await events()).map((e) => e.to ?? e.kind)).toEqual(['First', 'created']);
    expect((await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks[0].latestNote.text).toBe('First');

    expect((await note(second.id, 'DELETE')).statusCode).toBe(404);
    expect((await note(created.id, 'DELETE')).statusCode).toBe(404);
    expect((await note(created.id, 'PATCH', { text: 'x' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/tasks/other/notes/${first.id}` })).statusCode).toBe(404);
  });

  it('plans tasks, keeps one main thing per day and logs planning', async () => {
    const create = async (title: string) =>
      (await app.inject({ method: 'POST', url: '/api/tasks', payload: { title } })).json().task.id as string;
    const patch = async (id: string, payload: object) =>
      (await app.inject({ method: 'PATCH', url: `/api/tasks/${id}`, payload })).json().task;
    const a = await create('A');
    const b = await create('B');

    expect((await patch(a, { plannedFor: '2026-11-03' })).plannedFor).toBe('2026-11-03');
    // Main thing on a carried-over task keeps its planned day; on an unplanned task, plans it
    expect(await patch(a, { mainThingOn: '2026-11-04' })).toMatchObject({ plannedFor: '2026-11-03', mainThingOn: '2026-11-04' });
    expect(await patch(b, { mainThingOn: '2026-11-04' })).toMatchObject({ plannedFor: '2026-11-04', mainThingOn: '2026-11-04' });
    const all = (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks;
    expect(all.find((t: { id: string }) => t.id === a).mainThingOn).toBeNull();

    // Unplanning drops the main thing too
    expect(await patch(b, { plannedFor: null })).toMatchObject({ plannedFor: null, mainThingOn: null });

    const events = (await app.inject({ method: 'GET', url: `/api/tasks/${b}/events` })).json().events;
    expect(events.filter((e: { kind: string }) => e.kind === 'planned').map((e: { to: string | null }) => e.to)).toEqual([
      null,
      '2026-11-04',
    ]);
  });

  it('marks a task reviewed without counting it as an edit, and undoes it', async () => {
    const id = (await app.inject({ method: 'POST', url: '/api/tasks', payload: { title: 'Tidy' } })).json().task;
    const review = async (payload?: object) =>
      app.inject({ method: 'POST', url: `/api/tasks/${id.id}/review`, ...(payload ? { payload } : {}) });

    const reviewed = (await review()).json().task;
    expect(typeof reviewed.reviewedAt).toBe('number');
    expect(reviewed.updatedAt).toBe(id.updatedAt);
    const events = (await app.inject({ method: 'GET', url: `/api/tasks/${id.id}/events` })).json().events;
    expect(events.map((e: { kind: string }) => e.kind)).toEqual(['created']);

    expect((await review({ reviewedAt: null })).json().task.reviewedAt).toBeNull();
    expect((await review({ reviewedAt: 'soon' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/tasks/missing/review' })).statusCode).toBe(404);
  });

  it('keeps source links in order through updates, export and import', async () => {
    const slack = 'https://acme.slack.com/archives/C1/p1';
    const mail = 'https://outlook.office.com/mail/id/1';
    const create = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { title: 'Reply', sourceUrls: [slack, slack] },
    });
    const { id, sourceUrls } = create.json().task;
    expect(sourceUrls).toEqual([slack]);

    const patch = (payload: object) => app.inject({ method: 'PATCH', url: `/api/tasks/${id}`, payload });
    expect((await patch({ sourceUrls: [mail, slack] })).json().task.sourceUrls).toEqual([slack, mail]);
    for (const url of ['javascript:alert(1)', 'file://server/share/x.pdf', '\\\\server\\x.pdf']) {
      expect((await patch({ sourceUrls: [url] })).statusCode, url).toBe(400);
    }
    expect((await patch({ title: 'Reply to Sam' })).json().task.sourceUrls).toEqual([slack, mail]);

    const backup = (await app.inject({ method: 'GET', url: '/api/export' })).json();
    expect((await patch({ sourceUrls: [mail] })).json().task.sourceUrls).toEqual([mail]);

    await app.inject({ method: 'DELETE', url: `/api/tasks/${id}` });
    expect((await app.inject({ method: 'POST', url: '/api/import', payload: backup })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks[0].sourceUrls).toEqual([slack, mail]);
  });

  it('stores web and local file source links like the Links page', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { title: 'Read spec', sourceUrls: ['C:\\Docs\\My spec.pdf', '"D:\\a#1\\b.docx"','http://intranet.test/x'] },
    });
    expect(create.json().task.sourceUrls).toEqual(['file:///C:/Docs/My%20spec.pdf', 'file:///D:/a%231/b.docx', 'http://intranet.test/x']);
  });

  it('creates, lists, updates, toggles completion, and deletes tasks', async () => {
    const emptyRes = await app.inject({
      method: 'GET',
      url: '/api/tasks',
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json()).toEqual({ tasks: [] });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: {
        title: 'Write Stage 2 MVP',
        priority: 3,
        dueDate: '2026-10-22',
        tags: ['frontend', 'urgent'],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().task;
    expect(created.title).toBe('Write Stage 2 MVP');
    expect(created.status).toBe('todo');
    expect(created.priority).toBe(3);
    expect(created.dueDate).toBe('2026-10-22');
    expect(created.tags).toEqual(['frontend', 'urgent']);
    expect(created.subtasks).toEqual([]);
    expect(created.completedAt).toBeNull();

    const completeRes = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${created.id}`,
      payload: { status: 'done' },
    });
    expect(completeRes.statusCode).toBe(200);
    const completed = completeRes.json().task;
    expect(completed.status).toBe('done');
    expect(typeof completed.completedAt).toBe('number');

    const editRes = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${created.id}`,
      payload: { title: 'Write Stage 2 MVP (Updated)', status: 'todo', priority: 4 },
    });
    expect(editRes.statusCode).toBe(200);
    const edited = editRes.json().task;
    expect(edited.title).toBe('Write Stage 2 MVP (Updated)');
    expect(edited.status).toBe('todo');
    expect(edited.priority).toBe(4);
    expect(edited.completedAt).toBeNull();

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/tasks/${created.id}`,
    });
    expect(deleteRes.statusCode).toBe(204);

    const finalRes = await app.inject({
      method: 'GET',
      url: '/api/tasks',
    });
    expect(finalRes.json()).toEqual({ tasks: [] });
  });

  it('rejects empty task titles with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { title: '   ' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('creates, updates, assigns tasks to projects, and nullifies task projectId on project deletion', async () => {
    const projRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Engineering', color: '#10b981' },
    });
    expect(projRes.statusCode).toBe(201);
    const project = projRes.json().project;

    const taskRes = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { title: 'Implement project filter', projectId: project.id },
    });
    expect(taskRes.statusCode).toBe(201);
    expect(taskRes.json().task.projectId).toBe(project.id);

    const delProjRes = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${project.id}`,
    });
    expect(delProjRes.statusCode).toBe(204);

    const tasksAfterRes = await app.inject({
      method: 'GET',
      url: '/api/tasks',
    });
    expect(tasksAfterRes.json().tasks[0].projectId).toBeNull();
  });

  it('manages subtasks and bulk clears completed tasks', async () => {
    const taskRes = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { title: 'Ship Stage 3 Drawer' },
    });
    const task = taskRes.json().task;

    // Add two subtasks
    const sub1Res = await app.inject({
      method: 'POST',
      url: `/api/tasks/${task.id}/subtasks`,
      payload: { title: 'Add markdown editor' },
    });
    expect(sub1Res.statusCode).toBe(201);
    const sub1 = sub1Res.json().subtask;
    expect(sub1.isCompleted).toBe(false);

    const sub2Res = await app.inject({
      method: 'POST',
      url: `/api/tasks/${task.id}/subtasks`,
      payload: { title: 'Add subtasks progress bar' },
    });
    expect(sub2Res.statusCode).toBe(201);
    const sub2 = sub2Res.json().subtask;

    // Toggle first subtask complete
    const toggleSubRes = await app.inject({
      method: 'PATCH',
      url: `/api/subtasks/${sub1.id}`,
      payload: { isCompleted: true },
    });
    expect(toggleSubRes.statusCode).toBe(200);
    expect(toggleSubRes.json().subtask.isCompleted).toBe(true);

    // Fetch tasks and verify subtasks array is embedded
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/tasks',
    });
    const fetchedTask = listRes.json().tasks[0];
    expect(fetchedTask.subtasks).toHaveLength(2);
    expect(fetchedTask.subtasks[0].isCompleted).toBe(true);
    expect(fetchedTask.subtasks[1].isCompleted).toBe(false);

    // Delete second subtask
    const delSubRes = await app.inject({
      method: 'DELETE',
      url: `/api/subtasks/${sub2.id}`,
    });
    expect(delSubRes.statusCode).toBe(204);

    // Mark parent task done, archive it, restore it, then bulk delete it
    const doneRes = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      payload: { status: 'done' },
    });
    const completedAt = doneRes.json().task.completedAt;

    const archiveRes = await app.inject({
      method: 'POST',
      url: '/api/tasks/bulk-archive',
      payload: { ids: [task.id] },
    });
    expect(archiveRes.json().archivedCount).toBe(1);
    let fetched = (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks[0];
    expect(fetched.status).toBe('archived');
    expect(fetched.completedAt).toBe(completedAt);

    const restoreRes = await app.inject({
      method: 'POST',
      url: '/api/tasks/bulk-restore',
      payload: { ids: [task.id] },
    });
    expect(restoreRes.json().restoredCount).toBe(1);
    fetched = (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks[0];
    expect(fetched.status).toBe('done');
    expect(fetched.completedAt).toBe(completedAt);

    const deleteRes = await app.inject({
      method: 'POST',
      url: '/api/tasks/bulk-delete',
      payload: { ids: [task.id] },
    });
    expect(deleteRes.json().deletedCount).toBe(1);
    expect((await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks).toHaveLength(0);

    const emptyIdsRes = await app.inject({
      method: 'POST',
      url: '/api/tasks/bulk-archive',
      payload: { ids: [] },
    });
    expect(emptyIdsRes.statusCode).toBe(400);
  });

  it('restores archived tasks to the status they had before archiving', async () => {
    const create = async (title: string, status: string) =>
      (await app.inject({ method: 'POST', url: '/api/tasks', payload: { title, status } })).json()
        .task;
    const wip = await create('In flight', 'in_progress');
    const viaPatch = await create('Archived by PATCH', 'in_progress');
    const get = async (id: string) =>
      (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks.find(
        (t: { id: string }) => t.id === id
      );

    await app.inject({ method: 'POST', url: '/api/tasks/bulk-archive', payload: { ids: [wip.id] } });
    expect((await get(wip.id)).statusBeforeArchive).toBe('in_progress');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${viaPatch.id}`,
      payload: { status: 'archived' },
    });
    expect(patched.json().task.statusBeforeArchive).toBe('in_progress');

    // Survives an export/import round trip into a fresh database
    const exported = (await app.inject({ method: 'GET', url: '/api/export' })).json();
    const fresh = (await buildApp({ dbPath: ':memory:' })).app;
    await fresh.inject({ method: 'POST', url: '/api/import', payload: exported });
    await fresh.inject({
      method: 'POST',
      url: '/api/tasks/bulk-restore',
      payload: { ids: [wip.id, viaPatch.id] },
    });
    const restored = (await fresh.inject({ method: 'GET', url: '/api/tasks' })).json().tasks;
    expect(restored.map((t: { status: string }) => t.status)).toEqual(['in_progress', 'in_progress']);
    expect(restored.every((t: { statusBeforeArchive: unknown }) => t.statusBeforeArchive === null)).toBe(true);
    await fresh.close();
  });

  it('reorders tasks atomically within the range they occupy', async () => {
    const base = {
      description: '', status: 'todo', priority: 0, projectId: null, tags: [], dueDate: null,
      completedAt: null, createdAt: 1, updatedAt: 1,
    };
    // Three tasks sharing sortOrder 5 (as imports can produce), plus one elsewhere
    await app.inject({
      method: 'POST',
      url: '/api/import',
      payload: {
        tasks: [
          ...['a', 'b', 'c'].map((id) => ({ ...base, id, title: id, sortOrder: 5 })),
          { ...base, id: 'z', title: 'z', sortOrder: 100 },
        ],
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/tasks/reorder',
      payload: { ids: ['c', 'a', 'b'] },
    });
    expect(res.statusCode).toBe(200);
    const byOrder = (await app.inject({ method: 'GET', url: '/api/tasks' }))
      .json()
      .tasks.sort((x: { sortOrder: number }, y: { sortOrder: number }) => x.sortOrder - y.sortOrder)
      .map((t: { id: string; sortOrder: number; updatedAt: number }) => [t.id, t.sortOrder, t.updatedAt]);
    expect(byOrder).toEqual([['c', 5, 1], ['a', 6, 1], ['b', 7, 1], ['z', 100, 1]]);

    const bad = await app.inject({
      method: 'POST',
      url: '/api/tasks/reorder',
      payload: { ids: ['a', 'missing'] },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('rejects cross-site origins and non-loopback hosts', async () => {
    const evilOrigin = await app.inject({
      method: 'GET',
      url: '/api/export',
      headers: { origin: 'https://evil.example' },
    });
    expect(evilOrigin.statusCode).toBe(403);
    expect(evilOrigin.headers['access-control-allow-origin']).toBeUndefined();

    const rebound = await app.inject({
      method: 'GET',
      url: '/api/export',
      headers: { host: 'evil.example:3444' },
    });
    expect(rebound.statusCode).toBe(403);

    const devProxy = await app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { host: '127.0.0.1:3444', origin: 'http://localhost:5444' },
    });
    expect(devProxy.statusCode).toBe(200);
  });

  it('rejects impossible calendar dates and unknown projects with 400', async () => {
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/tasks', payload });
    expect((await post({ title: 'x', dueDate: '2026-02-31' })).statusCode).toBe(400);
    expect((await post({ title: 'x', dueDate: '2027-02-29' })).statusCode).toBe(400);
    expect((await post({ title: 'x', dueDate: '2028-02-29' })).statusCode).toBe(201);

    // A project deleted elsewhere is a 400, not a foreign key 500
    expect((await post({ title: 'x', projectId: 'gone' })).statusCode).toBe(400);
    const taskId = (await post({ title: 'x' })).json().task.id;
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: `/api/tasks/${taskId}`, payload });
    expect((await patch({ projectId: 'gone' })).statusCode).toBe(400);
    expect((await patch({ projectId: null })).statusCode).toBe(200);
  });

  it('validates dates, colours and URLs, and imports all-or-nothing', async () => {
    const badDate = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { title: 'x', dueDate: 'banana' },
    });
    expect(badDate.statusCode).toBe(400);

    const badColor = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'x', color: 'red;background:url(x)' },
    });
    expect(badColor.statusCode).toBe(400);

    const base = {
      description: '',
      status: 'todo',
      priority: 0,
      projectId: null,
      tags: [],
      dueDate: null,
      sortOrder: 0,
      completedAt: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const failed = await app.inject({
      method: 'POST',
      url: '/api/import',
      payload: {
        tasks: [
          { ...base, id: 'ok', title: 'fine' },
          { ...base, id: 'dangling', title: 'bad ref', projectId: 'missing-project' },
        ],
      },
    });
    expect(failed.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks).toHaveLength(0);

    const imported = await app.inject({
      method: 'POST',
      url: '/api/import',
      payload: {
        tasks: [{ ...base, id: 'ok', title: 'fine' }],
        quickLinks: [
          { id: 'l1', title: 'x', url: 'javascript:alert(1)', sortOrder: 0, createdAt: 0 },
        ],
      },
    });
    expect(imported.statusCode).toBe(200);
    expect(imported.json()).toEqual({ importedTasks: 1, importedProjects: 0, importedQuickLinks: 1, importedSavedViews: 0, importedClaudeSessions: 0, importedNotes: 0, importedLinkGroups: 0 });
    const state = (await app.inject({ method: 'GET', url: '/api/dashboard' })).json();
    expect(state.quickLinks[0].url).toBe('https://javascript:alert(1)');
  });

  it('imports the scratchpad only when the current one is empty', async () => {
    const setScratchpad = (content: string) =>
      app.inject({ method: 'PUT', url: '/api/dashboard/scratchpad', payload: { content } });
    const scratchpad = async () => (await app.inject({ method: 'GET', url: '/api/dashboard' })).json().scratchpad;
    const importScratchpad = (content: string) =>
      app.inject({ method: 'POST', url: '/api/import', payload: { tasks: [], projects: [], scratchpad: content } });

    await setScratchpad('Today');
    expect((await importScratchpad('Old backup')).statusCode).toBe(200);
    expect(await scratchpad()).toBe('Today');

    await setScratchpad('  ');
    await importScratchpad('Old backup');
    expect(await scratchpad()).toBe('Old backup');
  });

  it('manages scratchpad, quick links, widget config, and JSON export/import', async () => {
    // 1. Update scratchpad
    const scratchRes = await app.inject({
      method: 'PUT',
      url: '/api/dashboard/scratchpad',
      payload: { content: '- Draft release announcement\n- Check metrics' },
    });
    expect(scratchRes.statusCode).toBe(200);
    expect(scratchRes.json().scratchpad).toContain('Draft release announcement');

    // 2. Add a quick link (auto-prefixes https://)
    const linkRes = await app.inject({
      method: 'POST',
      url: '/api/quick-links',
      payload: { title: 'GitHub', url: 'github.com', category: 'Code' },
    });
    expect(linkRes.statusCode).toBe(201);
    const link = linkRes.json().quickLink;
    expect(link.url).toBe('https://github.com');

    // 2b. Edit the quick link
    const editRes = await app.inject({
      method: 'PUT',
      url: `/api/quick-links/${link.id}`,
      payload: { title: 'GitHub PRs', url: 'github.com/pulls', category: 'Work' },
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.json().quickLink).toMatchObject({
      id: link.id,
      title: 'GitHub PRs',
      url: 'https://github.com/pulls',
      category: 'Work',
    });
    const missingRes = await app.inject({
      method: 'PUT',
      url: '/api/quick-links/nope',
      payload: { title: 'X', url: 'x.com' },
    });
    expect(missingRes.statusCode).toBe(404);

    // 3. Update widget config
    const cfgRes = await app.inject({
      method: 'PUT',
      url: '/api/dashboard/widgets',
      payload: { showHeaderSummary: false },
    });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json().widgetConfig.showHeaderSummary).toBe(false);

    // 4. Export full backup
    const exportRes = await app.inject({
      method: 'GET',
      url: '/api/export',
    });
    expect(exportRes.statusCode).toBe(200);
    const exported = exportRes.json();
    expect(exported.scratchpad).toContain('Draft release announcement');
    expect(exported.quickLinks).toHaveLength(1);

    // 5. Delete quick link and re-import backup
    await app.inject({
      method: 'DELETE',
      url: `/api/quick-links/${link.id}`,
    });

    const importRes = await app.inject({
      method: 'POST',
      url: '/api/import',
      payload: exported,
    });
    expect(importRes.statusCode).toBe(200);

    const stateRes = await app.inject({
      method: 'GET',
      url: '/api/dashboard',
    });
    expect(stateRes.json().quickLinks).toHaveLength(1);
  });

  it('parses quick-add syntax tokens and computes dashboard stats & CSV', () => {
    const projects = [
      { id: 'proj-work', name: 'Work', color: '#6366f1', sortOrder: 1, createdAt: 1, adoEnabled: true },
    ];
    const parsed = parseQuickAddSyntax(
      'Fix login bug !urgent #work #Auth @2026-11-01',
      projects,
      {
        priority: 0,
        projectId: null,
        dueDate: null,
        tags: [],
      }
    );

    expect(parsed.title).toBe('Fix login bug');
    expect(parsed.priority).toBe(4);
    expect(parsed.projectId).toBe('proj-work');
    expect(parsed.tags).toEqual(['Auth']);
    expect(parsed.dueDate).toBe('2026-11-01');

    const now = Date.now();
    const sampleTasks = [
      {
        id: 't1',
        title: 'Task 1',
        description: '',
        status: 'done' as const,
        priority: 3 as const,
        projectId: 'proj-work',
        tags: ['Auth'],
        dueDate: null,
        sortOrder: 1,
        completedAt: now,
        createdAt: now,
        updatedAt: now,
        statusBeforeArchive: null,
        recurrence: null,
        recurrenceParentId: null,
        holdReason: null,
        heldSince: null,
        plannedFor: null,
        mainThingOn: null,
        reviewedAt: null,
        adoLinks: [],
        sourceUrls: [],
        subtasks: [],
      },
    ];
    const stats = computeDashboardStats(sampleTasks);
    expect(stats.totalCompleted).toBe(1);
    expect(stats.completedToday).toBe(1);
    expect(stats.streakDays).toBeGreaterThanOrEqual(1);

    const csv = tasksToCsv(sampleTasks, projects);
    expect(csv).toContain('Task 1');
    expect(csv).toContain('Work');
  });

  it('optionally steps over empty weekends when counting the streak', () => {
    // Thu 29, Fri 30 Oct and Mon 2 Nov 2026 done; counted from Tue 3 Nov (nothing yet today)
    const days = new Set(['2026-10-29', '2026-10-30', '2026-11-02']);
    const now = new Date(2026, 10, 3, 12);
    expect(countStreakDays(days, false, now)).toBe(1);
    expect(countStreakDays(days, true, now)).toBe(3);
    // A worked Saturday still counts
    days.add('2026-10-31');
    expect(countStreakDays(days, true, now)).toBe(4);
    // A missed weekday still breaks it
    expect(countStreakDays(new Set(['2026-10-30']), true, now)).toBe(0);
  });

  it('computes manual sort orders between neighbours', () => {
    expect(sortOrderForMove([], 0)).toBe(0);
    expect(sortOrderForMove([10, 20, 30], 0)).toBe(9);
    expect(sortOrderForMove([10, 20, 30], 3)).toBe(31);
    expect(sortOrderForMove([10, 20, 30], 1)).toBe(15);
    expect(sortOrderForMove([0, 0, 0], 1)).toBeNull(); // duplicates: caller renumbers
  });
});
