import React, { useEffect, useRef, useState } from 'react';
import { ArrowUpDown, Merge, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Task } from '../../shared/types.ts';
import { fetchClaudeSessions } from '../api.ts';
import { plural } from '../utils/taskUtils.ts';
import { TaskLinkDialog } from './ClaudeSessions.tsx';

type Part = 'links' | 'subtasks' | 'notes' | 'tags';
export interface MergeChoice {
  fromId: string;
  intoId: string;
  parts: Record<Part, boolean>;
  remove: 'delete' | 'close';
}

const iconButtonClass =
  'p-1.5 rounded-lg text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer';

/**
 * Merges `task` into another: first picks the task to keep, then confirms which parts move
 * over and whether the merged task is deleted or closed.
 */
export const MergeTaskDialog: React.FC<{
  task: Task | null;
  tasks: Task[];
  onClose: () => void;
  onMerge: (choice: MergeChoice) => void;
}> = ({ task, tasks, onClose, onMerge }) => {
  const [intoId, setIntoId] = useState<string | null>(null);
  const [swapped, setSwapped] = useState(false);
  const [parts, setParts] = useState<Record<Part, boolean>>({ links: true, subtasks: true, notes: true, tags: true });
  const [remove, setRemove] = useState<'delete' | 'close'>('delete');
  const ref = useRef<HTMLDialogElement>(null);
  /** The picker calls onLink then onClose: only a close without a pick ends the merge. */
  const picked = useRef(false);
  const { data: sessions = [] } = useQuery({ queryKey: ['claudeSessions'], queryFn: fetchClaudeSessions });

  // Each new merge starts at the picker with the defaults
  useEffect(() => {
    setIntoId(null);
    picked.current = false;
    setSwapped(false);
    setParts({ links: true, subtasks: true, notes: true, tags: true });
    setRemove('delete');
  }, [task?.id]);

  const target = tasks.find((t) => t.id === intoId) ?? null;
  const from = swapped ? target : task;
  const into = swapped ? task : target;
  const confirming = Boolean(task && from && into);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (confirming && !dialog.open) dialog.showModal();
    if (!confirming && dialog.open) dialog.close();
  }, [confirming]);

  if (!task) return null;
  if (!from || !into) {
    return (
      <TaskLinkDialog
        open
        heading={`Merge "${task.title}" into…`}
        tasks={tasks.filter((t) => t.id !== task.id)}
        projectId={task.projectId}
        onLink={(id) => {
          picked.current = Boolean(id);
          setIntoId(id);
        }}
        onClose={() => {
          if (!picked.current) onClose();
        }}
      />
    );
  }

  const sessionCount = sessions.filter((s) => s.taskId === from.id).length;
  const linkCount = from.adoLinks.length + from.sourceUrls.length + sessionCount;
  const newTags = from.tags.filter((t) => !into.tags.includes(t));
  const options: { part: Part; label: string; detail: string; show: boolean }[] = [
    {
      part: 'links',
      label: 'Links',
      detail: [
        from.adoLinks.length && plural(from.adoLinks.length, 'ADO item'),
        from.sourceUrls.length && plural(from.sourceUrls.length, 'source link'),
        sessionCount && plural(sessionCount, 'Claude session'),
      ]
        .filter(Boolean)
        .join(', '),
      show: linkCount > 0,
    },
    { part: 'subtasks', label: 'Subtasks', detail: plural(from.subtasks.length, 'subtask'), show: from.subtasks.length > 0 },
    { part: 'notes', label: 'Notes', detail: 'added below the kept notes', show: Boolean(from.description.trim()) },
    { part: 'tags', label: 'Tags', detail: newTags.join(', '), show: newTags.length > 0 },
  ];
  const shown = options.filter((o) => o.show);

  const submit = () => {
    onMerge({
      fromId: from.id,
      intoId: into.id,
      parts: { links: false, subtasks: false, notes: false, tags: false, ...Object.fromEntries(shown.map((o) => [o.part, parts[o.part]])) },
      remove,
    });
    onClose();
  };

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onKeyDown={(e) => e.stopPropagation()}
      aria-labelledby="merge-task-dialog-title"
      className="m-auto w-full max-w-lg rounded-2xl p-0 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 border border-zinc-200 dark:border-zinc-800 shadow-2xl backdrop:bg-black/40"
    >
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="flex flex-col text-sm"
      >
        <div className="px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3">
          <h2 id="merge-task-dialog-title" className="text-base font-semibold">
            Merge tasks
          </h2>
          <button type="button" onClick={onClose} aria-label="Close" className={iconButtonClass}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="flex items-center gap-2">
            <div className="flex-1 min-w-0 space-y-1.5">
              <p className="truncate">
                <span className="text-zinc-500 dark:text-zinc-400">Merge </span>
                <span className="font-medium">{from.title}</span>
              </p>
              <p className="truncate">
                <span className="text-zinc-500 dark:text-zinc-400">into </span>
                <span className="font-medium">{into.title}</span>
                <span className="text-zinc-500 dark:text-zinc-400"> (kept)</span>
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSwapped((s) => !s)}
              title="Swap which task is kept"
              className={`${iconButtonClass} inline-flex items-center gap-1.5 text-xs`}
            >
              <ArrowUpDown className="w-3.5 h-3.5" />
              Swap
            </button>
          </div>

          <fieldset className="space-y-1.5">
            <legend className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Move into the kept task</legend>
            {shown.length === 0 && <p className="text-xs text-zinc-500 dark:text-zinc-400">Nothing to move.</p>}
            {shown.map((o) => (
              <label key={o.part} className="flex items-baseline gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={parts[o.part]}
                  onChange={(e) => setParts((p) => ({ ...p, [o.part]: e.target.checked }))}
                />
                <span>{o.label}</span>
                <span className="min-w-0 truncate text-xs text-zinc-500 dark:text-zinc-400">{o.detail}</span>
              </label>
            ))}
          </fieldset>

          <fieldset className="space-y-1.5">
            <legend className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Then</legend>
            <label className="flex items-baseline gap-2 cursor-pointer">
              <input type="radio" name="merge-remove" checked={remove === 'delete'} onChange={() => setRemove('delete')} />
              <span>Delete "{from.title}"</span>
            </label>
            <label className="flex items-baseline gap-2 cursor-pointer">
              <input type="radio" name="merge-remove" checked={remove === 'close'} onChange={() => setRemove('close')} />
              <span>Close it as done, noting the merge</span>
            </label>
            {remove === 'delete' && (
              <p className="text-xs text-amber-700 dark:text-amber-300">Anything not moved is deleted with it. This can't be undone.</p>
            )}
          </fieldset>
        </div>

        <div className="px-5 py-3 border-t border-zinc-200 dark:border-zinc-800 flex justify-end gap-2">
          <button type="button" onClick={onClose} className={`${iconButtonClass} text-xs px-3`}>
            Cancel
          </button>
          <button
            type="submit"
            autoFocus
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary-600 hover:bg-primary-500 text-white text-xs font-medium cursor-pointer"
          >
            <Merge className="w-3.5 h-3.5" />
            Merge
          </button>
        </div>
      </form>
    </dialog>
  );
};
