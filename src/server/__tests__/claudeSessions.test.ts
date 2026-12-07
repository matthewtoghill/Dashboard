import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../index.ts';
import {
  detailsForEvent,
  readHostSessionId,
  readTranscriptTitle,
  stateForEvent,
  titleFromPrompt,
} from '../routes/claude.ts';
import { ClaudeSession, ClaudeSessionSchema } from '../../shared/types.ts';
import { matchFolderLink } from '../../shared/claudeFolders.ts';
import {
  groupSessionsForPanel,
  primaryClaudeSession,
  sessionLink,
  matchesSessionFilter,
  taskFromSession,
} from '../../client/components/ClaudeSessions.tsx';

describe('stateForEvent', () => {
  const ev = (hook_event_name: string, extra = {}) => ({ session_id: 's', hook_event_name, ...extra });

  it('maps hook events to session states', () => {
    expect(stateForEvent(ev('SessionStart'))).toBe('idle');
    expect(stateForEvent(ev('UserPromptSubmit'))).toBe('running');
    expect(stateForEvent(ev('PostToolUse'))).toBe('running');
    expect(stateForEvent(ev('PreToolUse', { tool_name: 'Bash' }))).toBe('running');
    expect(stateForEvent(ev('PreToolUse', { tool_name: 'AskUserQuestion' }))).toBe('needs_attention');
    expect(stateForEvent(ev('PermissionRequest'))).toBe('needs_attention');
    expect(stateForEvent(ev('Stop'))).toBe('idle');
    expect(stateForEvent(ev('Notification', { notification_type: 'permission_prompt' }))).toBe(
      'needs_attention'
    );
    expect(stateForEvent(ev('Notification', { message: 'Claude needs your permission' }))).toBe(
      'needs_attention'
    );
    expect(stateForEvent(ev('SessionEnd'))).toBe('ended');
  });

  it('leaves the state alone for quiet notifications and unknown events', () => {
    expect(stateForEvent(ev('Notification', { notification_type: 'idle_prompt' }))).toBeNull();
    expect(stateForEvent(ev('PreCompact'))).toBeNull();
  });
});

describe('titleFromPrompt', () => {
  it('uses the first line, trimmed and capped at 80 characters', () => {
    expect(titleFromPrompt('  Fix the build\nmore detail')).toBe('Fix the build');
    expect(titleFromPrompt('x'.repeat(100))).toHaveLength(80);
  });
});

describe('detailsForEvent', () => {
  const ev = (hook_event_name: string, extra = {}) => ({ session_id: 's', hook_event_name, ...extra });

  it('records the last prompt and tool, and why the session needs the user', () => {
    expect(detailsForEvent(ev('UserPromptSubmit', { prompt: ' hi ' }), 'running')).toEqual({
      lastPrompt: 'hi',
      attentionMessage: '',
    });
    expect(detailsForEvent(ev('PermissionRequest', { tool_name: 'Bash' }), 'needs_attention')).toEqual({
      lastTool: 'Bash',
      attentionMessage: 'Claude needs permission to use Bash',
    });
    expect(detailsForEvent(ev('Notification', { message: 'Waiting' }), 'needs_attention')).toEqual({
      attentionMessage: 'Waiting',
    });
    // A quiet notification leaves the attention message alone
    expect(detailsForEvent(ev('Notification', { notification_type: 'idle_prompt' }), null)).toEqual({});
  });
});

describe('readHostSessionId', () => {
  it('reads the desktop id from the session registry only when the session id matches', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-'));
    const write = (pid: string, entry: object) =>
      fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify(entry));
    write('100', { sessionId: 'abc', hostSessionId: 'local_6e92-aa' });
    write('200', { sessionId: 'abc', hostSessionId: 'javascript:alert(1)' });
    try {
      expect(readHostSessionId('100', 'abc', dir)).toBe('local_6e92-aa');
      expect(readHostSessionId('100', 'other', dir)).toBeNull();
      expect(readHostSessionId('200', 'abc', dir)).toBeNull();
      expect(readHostSessionId('../100', 'abc', dir)).toBeNull();
      expect(readHostSessionId('999', 'abc', dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('readTranscriptTitle', () => {
  it('prefers the latest rename over the auto title, and only reads transcripts under the projects folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-projects-'));
    const write = (name: string, entries: (object | string)[]) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n'));
      return file;
    };
    const ai = { type: 'ai-title', aiTitle: 'Auto title' };
    const renamed = (customTitle: string) => ({ type: 'custom-title', customTitle });
    try {
      expect(await readTranscriptTitle(write('a.jsonl', [ai, { type: 'user' }]), dir)).toBe('Auto title');
      expect(await readTranscriptTitle(write('b.jsonl', [renamed('Old'), ai, renamed('New'), '{"type":"ai-title']), dir)).toBe('New');
      expect(await readTranscriptTitle(write('c.jsonl', [{ type: 'user' }]), dir)).toBe('');
      expect(await readTranscriptTitle(write('d.txt', [ai]), dir)).toBe('');
      expect(await readTranscriptTitle(path.join(dir, 'missing.jsonl'), dir)).toBe('');
      expect(await readTranscriptTitle(path.join(dir, 'a.jsonl'), path.join(dir, 'sub'))).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('session links and tasks', () => {
  const session: ClaudeSession = {
    ...ClaudeSessionSchema.parse({
      sessionId: '0f8e3c1a-2b4d-4e6f-8a9b-1c2d3e4f5a6b',
      cwd: 'C:\\Repos\\Dashboard',
      title: '',
      state: 'idle',
      taskId: null,
      startedAt: 1,
      lastEventAt: 1,
    }),
    projectId: null,
  };

  it('opens desktop sessions in the desktop app and others through the terminal handler', () => {
    expect(sessionLink({ ...session, entrypoint: 'claude-desktop', hostSessionId: 'local_abc' }).url).toBe(
      'claude://code/continue?session=local_abc'
    );
    expect(sessionLink({ ...session, entrypoint: 'claude-desktop' }).url).toBe(
      `claude-resume://${session.sessionId}`
    );
    expect(sessionLink({ ...session, entrypoint: 'cli' }).url).toBe(`claude-resume://${session.sessionId}`);
  });

  it('titles a task after the session, or its folder when untitled', () => {
    expect(taskFromSession(session).title).toBe('Claude session in Dashboard');
    expect(taskFromSession({ ...session, title: 'Fix login' }).title).toBe('Fix login');
    expect(taskFromSession(session).description).toContain(`claude --resume ${session.sessionId}`);
    // A task created from a session lands in the session's project
    expect(taskFromSession({ ...session, projectId: 'p1' }).projectId).toBe('p1');

    const inProject = { ...session, projectId: 'p1' };
    expect(matchesSessionFilter(inProject, null)).toBe(true);
    expect(matchesSessionFilter(inProject, { type: 'project', value: 'p1' })).toBe(true);
    expect(matchesSessionFilter(session, { type: 'project', value: 'p1' })).toBe(false);
    expect(matchesSessionFilter(session, { type: 'folder', value: 'Dashboard' })).toBe(true);
    expect(matchesSessionFilter(session, { type: 'folder', value: 'Other' })).toBe(false);
  });

  it('picks the most urgent and most recent session for a task row badge', () => {
    expect(primaryClaudeSession([])).toBeNull();
    const s1 = { ...session, sessionId: 's1', state: 'ended' as const, lastEventAt: 500 };
    const s2 = { ...session, sessionId: 's2', state: 'running' as const, lastEventAt: 100 };
    const s3 = { ...session, sessionId: 's3', state: 'running' as const, lastEventAt: 300 };
    const s4 = { ...session, sessionId: 's4', state: 'needs_attention' as const, lastEventAt: 50 };
    expect(primaryClaudeSession([s1, s2, s3])?.sessionId).toBe('s3');
    expect(primaryClaudeSession([s1, s2, s3, s4])?.sessionId).toBe('s4');
  });

  it('groups the side panel: needs attention first, then by activity, cleared apart', () => {
    const s = (sessionId: string, state: ClaudeSession['state'], lastEventAt: number, dismissedAt: number | null = null) =>
      ({ ...session, sessionId, state, lastEventAt, dismissedAt });
    const ids = (list: ClaudeSession[]) => list.map((x) => x.sessionId);
    const groups = groupSessionsForPanel([
      s('ended', 'ended', 400),
      s('old-wait', 'needs_attention', 10),
      s('idle', 'idle', 300),
      s('new-wait', 'needs_attention', 200),
      s('hidden', 'running', 500, 1),
    ]);
    expect(ids(groups.attention)).toEqual(['new-wait', 'old-wait']);
    expect(ids(groups.rest)).toEqual(['ended', 'idle']);
    expect(ids(groups.cleared)).toEqual(['hidden']);
  });
});

describe('Claude sessions API', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    ({ app } = await buildApp({ dbPath: ':memory:' }));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
  });

  const post = (body: object) =>
    app.inject({ method: 'POST', url: '/api/claude/events', payload: body });
  const list = async () =>
    (await app.inject({ method: 'GET', url: '/api/claude/sessions' })).json().sessions as ClaudeSession[];
  const createTask = async () =>
    (await app.inject({ method: 'POST', url: '/api/tasks', payload: { title: 'T' } })).json().task.id as string;

  it('tracks a session through its lifecycle and titles it from the first prompt', async () => {
    const base = { session_id: 'abc', cwd: 'C:\\Repos\\Dashboard' };
    expect((await post({ ...base, hook_event_name: 'SessionStart' })).statusCode).toBe(204);
    expect((await list())[0]).toMatchObject({ sessionId: 'abc', state: 'idle', title: '', taskId: null });

    await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'Add sessions\nplease' });
    await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'Second prompt' });
    expect((await list())[0]).toMatchObject({ state: 'running', title: 'Add sessions' });

    await post({ ...base, hook_event_name: 'Notification', notification_type: 'permission_prompt' });
    expect((await list())[0].state).toBe('needs_attention');
    await post({ ...base, hook_event_name: 'Notification', notification_type: 'idle_prompt' });
    expect((await list())[0].state).toBe('needs_attention');

    await post({ ...base, hook_event_name: 'SessionEnd' });
    expect((await list())[0].state).toBe('ended');
  });

  it("swaps the first-prompt title for Claude's own title after a turn", async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-config-'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    const transcript = path.join(configDir, 'projects', 'repo', 'abc.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    const base = { session_id: 'abc', transcript_path: transcript };
    try {
      await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'Fix the build' });
      fs.writeFileSync(transcript, JSON.stringify({ type: 'ai-title', aiTitle: 'Fix CI build' }));
      await post({ ...base, hook_event_name: 'PostToolUse' });
      expect((await list())[0].title).toBe('Fix the build');
      await post({ ...base, hook_event_name: 'Stop' });
      expect((await list())[0].title).toBe('Fix CI build');
      fs.appendFileSync(transcript, '\n' + JSON.stringify({ type: 'custom-title', customTitle: 'Renamed' }));
      const refreshed = await app.inject({ method: 'POST', url: '/api/claude/sessions/abc/refresh' });
      expect(refreshed.json().session.title).toBe('Renamed');
      // No registry folder: state is left alone
      expect(refreshed.json().session.state).toBe('idle');
      // In the registry with a live pid: still open; gone from it: ended
      const registry = path.join(configDir, 'sessions');
      fs.mkdirSync(registry);
      fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ sessionId: 'abc' }));
      const refresh = async () =>
        (await app.inject({ method: 'POST', url: '/api/claude/sessions/abc/refresh' })).json().session.state;
      expect(await refresh()).toBe('idle');
      fs.rmSync(path.join(registry, `${process.pid}.json`));
      expect(await refresh()).toBe('ended');
      expect((await app.inject({ method: 'POST', url: '/api/claude/sessions/nope/refresh' })).statusCode).toBe(404);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('records the client from the hook headers', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/claude/events',
      headers: { 'x-claude-entrypoint': 'cli', 'x-claude-pid': '1' },
      payload: { session_id: 's', hook_event_name: 'SessionStart' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/claude/events',
      headers: { 'x-claude-entrypoint': 'Bad Value!' },
      payload: { session_id: 's', hook_event_name: 'Stop' },
    });
    expect((await list())[0]).toMatchObject({ entrypoint: 'cli', hostSessionId: null });
  });

  it('clears a session until it starts again or needs the user', async () => {
    const dismiss = (dismissed: boolean) =>
      app.inject({ method: 'PATCH', url: '/api/claude/sessions/s', payload: { dismissed } });
    await post({ session_id: 's', hook_event_name: 'Stop' });
    expect((await dismiss(true)).json().session.dismissedAt).toEqual(expect.any(Number));

    await post({ session_id: 's', hook_event_name: 'PostToolUse' });
    await post({ session_id: 's', hook_event_name: 'SessionEnd' });
    expect((await list())[0].dismissedAt).not.toBeNull();

    await post({ session_id: 's', hook_event_name: 'PermissionRequest' });
    expect((await list())[0].dismissedAt).toBeNull();

    await dismiss(true);
    expect((await dismiss(false)).json().session.dismissedAt).toBeNull();
    expect(
      (await app.inject({ method: 'PATCH', url: '/api/claude/sessions/s', payload: {} })).statusCode
    ).toBe(400);
  });

  it('rejects events without a session id', async () => {
    expect((await post({ hook_event_name: 'Stop' })).statusCode).toBe(400);
  });

  it('accepts large tool payloads', async () => {
    const res = await post({
      session_id: 'big',
      hook_event_name: 'PostToolUse',
      tool_response: 'x'.repeat(2 * 1024 * 1024),
    });
    expect(res.statusCode).toBe(204);
  });

  it('links and unlinks a task; deleting the task unlinks it', async () => {
    await post({ session_id: 's1', hook_event_name: 'SessionStart', cwd: '/x' });
    const taskId = await createTask();

    const link = (id: string, taskId: string | null) =>
      app.inject({ method: 'PATCH', url: `/api/claude/sessions/${id}`, payload: { taskId } });
    expect((await link('s1', 'missing')).statusCode).toBe(400);
    expect((await link('nope', taskId)).statusCode).toBe(404);
    expect((await link('s1', taskId)).json().session.taskId).toBe(taskId);
    expect((await link('s1', null)).json().session.taskId).toBeNull();

    await link('s1', taskId);
    await app.inject({ method: 'DELETE', url: `/api/tasks/${taskId}` });
    expect((await list())[0].taskId).toBeNull();
  });

  it('bumps updatedAt on the task gaining and the task losing a session', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000);
    await post({ session_id: 's1', hook_event_name: 'SessionStart', cwd: '/x' });
    const a = await createTask();
    const b = await createTask();
    const updatedAt = async (id: string) =>
      (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks.find((t: { id: string }) => t.id === id)
        .updatedAt;

    vi.setSystemTime(2_000);
    await app.inject({ method: 'PATCH', url: '/api/claude/sessions/s1', payload: { taskId: a } });
    expect([await updatedAt(a), await updatedAt(b)]).toEqual([2_000, 1_000]);

    vi.setSystemTime(3_000);
    await app.inject({ method: 'PATCH', url: '/api/claude/sessions/s1', payload: { taskId: b } });
    expect([await updatedAt(a), await updatedAt(b)]).toEqual([3_000, 3_000]);
  });

  it('starts a linked todo task on the next prompt, not on linking, and leaves other statuses alone', async () => {
    const task = async (id: string) =>
      (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks.find((t: { id: string }) => t.id === id);
    await post({ session_id: 's1', hook_event_name: 'SessionStart', cwd: '/x' });
    const taskId = await createTask();
    await app.inject({
      method: 'PATCH',
      url: '/api/claude/sessions/s1',
      headers: { 'x-dashboard-source': 'claude' },
      payload: { taskId },
    });
    expect((await task(taskId)).status).toBe('todo');

    await post({ session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'go' });
    expect((await task(taskId)).status).toBe('in_progress');
    const events = (await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/events` })).json().events;
    expect(events.slice(0, 2).map((e: { kind: string; source: string }) => [e.kind, e.source])).toEqual([
      ['status', 'claude'],
      ['session_linked', 'claude'],
    ]);

    await app.inject({ method: 'PATCH', url: `/api/tasks/${taskId}`, payload: { status: 'on_hold' } });
    await post({ session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'again' });
    expect((await task(taskId)).status).toBe('on_hold');
  });

  it('prunes unlinked sessions after the configured days of silence but keeps linked ones', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000_000_000);
    await post({ session_id: 'old-unlinked', hook_event_name: 'SessionEnd', cwd: '/x' });
    await post({ session_id: 'old-linked', hook_event_name: 'SessionEnd', cwd: '/x' });
    const taskId = await createTask();
    await app.inject({ method: 'PATCH', url: '/api/claude/sessions/old-linked', payload: { taskId } });

    await app.inject({ method: 'PUT', url: '/api/settings', payload: { claudeSessionTtlDays: 2 } });
    vi.setSystemTime(1_000_000_000_000 + 2 * 24 * 60 * 60 * 1000 + 1);
    await post({ session_id: 'fresh', hook_event_name: 'SessionStart', cwd: '/x' });
    expect((await list()).map((s) => s.sessionId).sort()).toEqual(['fresh', 'old-linked']);
  });

  it('round-trips sessions through export and import, dropping links to missing tasks', async () => {
    await post({ session_id: 's1', hook_event_name: 'Stop', cwd: '/x' });
    const taskId = await createTask();
    await app.inject({ method: 'PATCH', url: '/api/claude/sessions/s1', payload: { taskId } });
    const exported = (await app.inject({ method: 'GET', url: '/api/export' })).json();
    expect(exported.version).toBe(12);
    expect(exported.claudeSessions).toHaveLength(1);

    const { app: fresh } = await buildApp({ dbPath: ':memory:' });
    const orphan = { ...exported.claudeSessions[0], sessionId: 's2', taskId: 'gone' };
    const res = await fresh.inject({
      method: 'POST',
      url: '/api/import',
      payload: { ...exported, claudeSessions: [...exported.claudeSessions, orphan] },
    });
    expect(res.json().importedClaudeSessions).toBe(2);
    const sessions = (await fresh.inject({ method: 'GET', url: '/api/claude/sessions' })).json()
      .sessions as ClaudeSession[];
    expect(Object.fromEntries(sessions.map((s) => [s.sessionId, s.taskId]))).toEqual({ s1: taskId, s2: null });
    await fresh.close();
  });
});

describe('matchFolderLink', () => {
  const links = [{ path: 'C:\\Repos' }, { path: 'C:/Repos/Dashboard/' }, { path: '/home/me/app' }];

  it('matches the folder and its subfolders, longest first, ignoring case and separators', () => {
    expect(matchFolderLink('c:\\repos\\dashboard\\src', links)?.path).toBe('C:/Repos/Dashboard/');
    expect(matchFolderLink('C:\\Repos\\Dashboard', links)?.path).toBe('C:/Repos/Dashboard/');
    expect(matchFolderLink('C:\\Repos\\Other', links)?.path).toBe('C:\\Repos');
    expect(matchFolderLink('/home/me/app/web', links)?.path).toBe('/home/me/app');
    // A sibling that only shares the prefix is not a subfolder
    expect(matchFolderLink('C:\\Repos2', links)).toBeNull();
    expect(matchFolderLink('/home/me/application', links)).toBeNull();
  });
});

describe('Claude folder mappings API', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    ({ app } = await buildApp({ dbPath: ':memory:' }));
  });

  afterEach(async () => {
    await app.close();
  });

  const project = async (name: string) =>
    (await app.inject({ method: 'POST', url: '/api/projects', payload: { name } })).json().project.id as string;
  const map = (path: string, projectId: string) =>
    app.inject({ method: 'PUT', url: '/api/claude/folders', payload: { path, projectId } });
  const sessionProjects = async () =>
    Object.fromEntries(
      ((await app.inject({ method: 'GET', url: '/api/claude/sessions' })).json().sessions as ClaudeSession[]).map(
        (s) => [s.sessionId, s.projectId]
      )
    );
  const start = (session_id: string, cwd: string) =>
    app.inject({ method: 'POST', url: '/api/claude/events', payload: { session_id, cwd, hook_event_name: 'SessionStart' } });

  it('gives sessions the project of their folder, unless a linked task has one', async () => {
    const work = await project('Work');
    const home = await project('Home');
    await start('repo', 'C:\\Repos\\Dashboard\\src');
    await start('other', 'D:\\Elsewhere');
    expect(await sessionProjects()).toEqual({ repo: null, other: null });

    expect((await map('C:\\Repos\\Dashboard\\', work)).statusCode).toBe(200);
    expect(await sessionProjects()).toEqual({ repo: work, other: null });

    // A linked task's project wins; a linked task without one falls back to the folder
    const taskId = (await app.inject({ method: 'POST', url: '/api/tasks', payload: { title: 'T', projectId: home } }))
      .json().task.id;
    const linked = await app.inject({ method: 'PATCH', url: '/api/claude/sessions/repo', payload: { taskId } });
    expect(linked.json().session.projectId).toBe(home);
    await app.inject({ method: 'PATCH', url: `/api/tasks/${taskId}`, payload: { projectId: null } });
    expect((await sessionProjects()).repo).toBe(work);
  });

  it('replaces a mapping written differently, validates input, and removes mappings', async () => {
    const work = await project('Work');
    const home = await project('Home');
    await map('C:\\Repos\\Dashboard', work);
    const remapped = await map('c:/repos/dashboard/', home);
    expect(remapped.json().links).toEqual([{ path: 'c:/repos/dashboard', projectId: home }]);

    expect((await map('relative\\folder', work)).statusCode).toBe(400);
    expect((await map('C:\\X', 'gone')).statusCode).toBe(400);
    expect((await map('   ', work)).statusCode).toBe(400);

    const del = (path: string) =>
      app.inject({ method: 'DELETE', url: `/api/claude/folders?path=${encodeURIComponent(path)}` });
    expect((await del('C:\\Repos\\Dashboard')).json().links).toEqual([]);
    expect((await del('C:\\Repos\\Dashboard')).statusCode).toBe(404);

    // Deleting the project removes its mappings
    await map('C:\\Repos', work);
    await app.inject({ method: 'DELETE', url: `/api/projects/${work}` });
    expect((await app.inject({ method: 'GET', url: '/api/claude/folders' })).json().links).toEqual([]);
  });

  it('exports mappings and imports them without replacing existing ones', async () => {
    const work = await project('Work');
    await map('C:\\Repos', work);
    const exported = (await app.inject({ method: 'GET', url: '/api/export' })).json();
    expect(exported.claudeFolderLinks).toEqual([{ path: 'C:\\Repos', projectId: work }]);

    const { app: fresh } = await buildApp({ dbPath: ':memory:' });
    const orphan = { path: 'D:\\Gone', projectId: 'missing' };
    const res = await fresh.inject({
      method: 'POST',
      url: '/api/import',
      payload: { ...exported, claudeFolderLinks: [...exported.claudeFolderLinks, orphan] },
    });
    expect(res.statusCode).toBe(200);
    expect((await fresh.inject({ method: 'GET', url: '/api/claude/folders' })).json().links).toEqual([
      { path: 'C:\\Repos', projectId: work },
    ]);
    await fresh.close();
  });
});
