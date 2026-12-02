import { describe, it, expect, vi } from 'vitest';
import { Task } from '../../shared/types.ts';
import { TaskMenuActions, taskMenuItems } from '../../client/utils/contextMenuItems.ts';

const base: Task = {
  id: 't1',
  title: 'Write report',
  description: '',
  status: 'todo',
  priority: 2,
  projectId: null,
  tags: ['work'],
  dueDate: '2026-10-22',
  sortOrder: 0,
  completedAt: null,
  createdAt: 1,
  updatedAt: 1,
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
};

const actions = (): TaskMenuActions => ({
  projects: [{ id: 'p1', name: 'Work', color: '#6366f1', sortOrder: 0, createdAt: 1, adoEnabled: true }],
  onOpen: vi.fn(),
  onRename: vi.fn(),
  onAddNote: vi.fn(),
  onSetStatus: vi.fn(),
  onUpdate: vi.fn(),
  onReschedule: vi.fn(),
  onCopyTitle: vi.fn(),
  onArchive: vi.fn(),
  onRestore: vi.fn(),
  onDelete: vi.fn(),
  onMerge: vi.fn(),
});

const labels = (task: Task, ghost = false) => taskMenuItems(task, ghost, actions()).map((i) => i.label);

describe('taskMenuItems', () => {
  it('offers only "Open task" for a ghost entry', () => {
    expect(labels(base, true)).toEqual(['Open task']);
  });

  it('lists the task actions, ticking the current status', () => {
    const items = taskMenuItems(base, false, actions());
    expect(items.map((i) => i.label)).toEqual([
      'Open task', 'Edit title', 'Status note…', 'Plan for today', 'Make main thing', 'To Do', 'In Progress', 'On Hold', 'Completed', 'Priority', 'Due date',
      'Move to project', 'Add tag', 'Copy title', 'Archive', 'Merge into…', 'Delete',
    ]);
    expect(items.find((i) => i.label === 'To Do')?.checked).toBe(true);
  });

  it('plans the task for today, and offers removal once planned', () => {
    const a = actions();
    taskMenuItems(base, false, a).find((i) => i.label === 'Plan for today')!.onSelect!();
    expect(a.onUpdate).toHaveBeenCalledWith('t1', { plannedFor: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    const today = (a.onUpdate as ReturnType<typeof vi.fn>).mock.calls[0][1].plannedFor;
    expect(labels({ ...base, plannedFor: today, mainThingOn: today })).toEqual(
      expect.arrayContaining(["Remove from today's plan", 'Clear main thing'])
    );
    expect(labels({ ...base, status: 'done' })).not.toContain('Plan for today');
  });

  it('swaps status and archive for restore on an archived task', () => {
    const list = labels({ ...base, status: 'archived' });
    expect(list).not.toContain('To Do');
    expect(list).toContain('Restore');
    expect(list).not.toContain('Archive');
    expect(list).not.toContain('Merge into…');
  });

  it('shows Azure DevOps only when linked, and skips moving to the same due date', () => {
    expect(labels(base)).not.toContain('Open in Azure DevOps');
    const link = { externalId: 'workitem/1', url: 'https://dev.azure.com/x', title: 'X', type: 'Task', state: 'New', linkedAt: 1 };
    expect(labels({ ...base, adoLinks: [link] })).toContain('Open in Azure DevOps');
    const both = taskMenuItems({ ...base, adoLinks: [link, { ...link, externalId: 'pr/2', title: 'Y' }] }, false, actions());
    expect(both.find((i) => i.label === 'Open in Azure DevOps')!.submenu!.map((i) => i.label)).toEqual(['X', 'Y']);

    const a = actions();
    const due = taskMenuItems(base, false, a).find((i) => i.label === 'Due date')!.submenu!;
    due.find((i) => i.label === 'Pick a date')!.input!.onSubmit('2026-10-22');
    expect(a.onReschedule).not.toHaveBeenCalled();
    due.find((i) => i.label === 'Pick a date')!.input!.onSubmit('2026-10-30');
    expect(a.onReschedule).toHaveBeenCalledWith(base, '2026-10-30');
  });

  it('shows Open source only with source links', () => {
    expect(labels(base)).not.toContain('Open source');
    expect(labels({ ...base, sourceUrls: ['https://acme.slack.com/x'] })).toContain('Open source');
    const two = taskMenuItems({ ...base, sourceUrls: ['https://acme.slack.com/x', 'https://example.com/y'] }, false, actions());
    expect(two.find((i) => i.label === 'Open source')!.submenu!.map((i) => i.label)).toEqual([
      'Slack: https://acme.slack.com/x',
      'Link: https://example.com/y',
    ]);
  });

  it('adds a cleaned tag once', () => {
    const a = actions();
    const tag = taskMenuItems(base, false, a).find((i) => i.label === 'Add tag')!.submenu![0].input!;
    tag.onSubmit('work');
    expect(a.onUpdate).not.toHaveBeenCalled();
    tag.onSubmit('urgent');
    expect(a.onUpdate).toHaveBeenCalledWith('t1', { tags: ['work', 'urgent'] });
  });
});
