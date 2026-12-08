import { FastifyInstance, FastifyReply } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { AppDatabase } from '../db/index.ts';
import { adoDismissed, adoProjectLinks, DbAdoProjectLink, keyValueStore, projects, taskAdoLinks, tasks } from '../db/schema.ts';
import { readSettings } from '../settings.ts';
import { recordTaskEvents } from '../taskEvents.ts';
import { toIsoDate } from '../../shared/dates.ts';
import {
  AdoDismissInputSchema,
  AdoFetchResult,
  AdoImportInputSchema,
  AdoLinkInputSchema,
  AdoItem,
  AdoMention,
  AdoProjectLink,
  AdoProjectLinkListSchema,
  AdoProjectNameSchema,
  AdoSyncResult,
} from '../../shared/types.ts';

/** Runs `az` with the given arguments and resolves with its stdout. */
export type AzRunner = (args: string[]) => Promise<string>;

export class AzError extends Error {}

const CLOSED_STATES = ['Done', 'Closed', 'Removed'];

const wiqlString = (value: string) => `'${value.replace(/'/g, "''")}'`;

const WORK_ITEM_FIELDS =
  '[System.Id], [System.Title], [System.State], [System.WorkItemType], [System.TeamProject], [System.ChangedDate]';
const inProjects = (projects?: string[]) =>
  projects ? `AND [System.TeamProject] IN (${projects.map(wiqlString).join(', ')}) ` : '';

/** Open work assigned to me, optionally limited to some projects. */
export function openWorkItemsWiql(projects?: string[]): string {
  return (
    `SELECT ${WORK_ITEM_FIELDS} FROM WorkItems WHERE [System.AssignedTo] = @Me ` +
    `AND [System.State] NOT IN (${CLOSED_STATES.map(wiqlString).join(', ')}) ` +
    inProjects(projects) +
    'ORDER BY [System.ChangedDate] DESC'
  );
}

/** Work items where someone @mentioned me lately (Azure DevOps keeps about 30 days). */
export function recentMentionsWiql(projects?: string[]): string {
  return (
    `SELECT ${WORK_ITEM_FIELDS} FROM WorkItems WHERE [System.Id] IN (@RecentMentions) ` +
    inProjects(projects) +
    'ORDER BY [System.ChangedDate] DESC'
  );
}

/** Azure DevOps' app id, so `az rest` gets a token for it. */
const ADO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';

interface AzComment {
  text?: string;
  createdDate?: string;
  createdBy?: { displayName?: string };
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };

/** The newest comment that mentions `meId` (comments come newest first), as plain text. */
export function findMention(comments: AzComment[], meId: string): AdoMention | null {
  const hit = comments.findIndex((c) => c.text?.toLowerCase().includes(meId.toLowerCase()));
  if (hit < 0) return null;
  const c = comments[hit];
  const text = (c.text ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (_, e: string) => ENTITIES[e])
    .replace(/\s+/g, ' ')
    .trim();
  return { by: c.createdBy?.displayName ?? '', at: c.createdDate ?? '', snippet: text.slice(0, 220), repliesAfter: hit };
}

/** "Reply to Sam on PBI 123: Title", the task a mention imports as. */
export function mentionTaskTitle(item: AdoItem): string {
  const who = item.mention?.by.split(' ')[0];
  const type = item.type === 'Product Backlog Item' ? 'PBI' : item.type || 'work item';
  return `Reply${who ? ` to ${who}` : ''} on ${type} ${item.externalId.split('/')[1]}: ${item.title}`;
}

/** Turns az's stderr into a message that says what to do about it. */
export function describeAzFailure(stderr: string, notFound = false): string {
  if (/misspelled or not recognized by the system/i.test(stderr)) {
    return 'The azure-devops extension for the Azure CLI is missing. Run: az extension add --name azure-devops';
  }
  if (notFound || /is not recognized as an internal or external command|command not found/i.test(stderr)) {
    return 'The Azure CLI (az) was not found. Install it, then run az login.';
  }
  if (/az login|az devops login|AADSTS|refresh token|not logged in/i.test(stderr)) {
    return 'Not signed in to Azure DevOps. Run az login, then try again.';
  }
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const error = lines.find((l) => l.startsWith('ERROR:')) ?? lines[0];
  return error ? `Azure CLI: ${error.replace(/^ERROR:\s*/, '')}` : 'The Azure CLI failed.';
}

const AZ_TIMEOUT_MS = 60_000;

export const runAz: AzRunner = (args) =>
  new Promise((resolve, reject) => {
    const windows = process.platform === 'win32';
    let timedOut = false;
    // az is a .cmd script on Windows, which Node only starts through cmd.exe, so the command line is
    // built here (Node deprecates args with shell: true). Each argument is double-quoted; values
    // from users are validated to contain no " or % (see types.ts).
    const child = execFile(
      windows ? ['az', ...args.map((a) => `"${a}"`)].join(' ') : 'az',
      windows ? [] : args,
      { shell: windows, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        clearTimeout(timer);
        if (!err) return resolve(stdout);
        if (timedOut) return reject(new AzError(`The Azure CLI did not answer within ${AZ_TIMEOUT_MS / 1000} seconds.`));
        const notFound = (err as NodeJS.ErrnoException).code === 'ENOENT';
        reject(new AzError(describeAzFailure(String(stderr), notFound)));
      }
    );
    // Killing cmd.exe would leave az's Python process running, so on Windows the whole tree goes
    const timer = setTimeout(() => {
      timedOut = true;
      if (windows && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      else child.kill();
    }, AZ_TIMEOUT_MS);
  });

/** az prints nothing for an empty result, hence null. */
const parseJson = <T>(stdout: string): T | null => {
  try {
    return JSON.parse(stdout || 'null') as T | null;
  } catch {
    throw new AzError('The Azure CLI returned output that is not JSON.');
  }
};

const withSlash = (url: string) => (url.endsWith('/') ? url : `${url}/`);

interface AzWorkItem {
  id: number;
  fields: Record<string, string | undefined>;
}

interface AzPullRequest {
  pullRequestId: number;
  title: string;
  status: string;
  isDraft?: boolean;
  repository: { name: string; project: { name: string } };
  createdBy?: { id?: string };
  reviewers?: { id?: string; vote?: number }[];
}

/** Azure DevOps vote values; 0 is no vote. */
const VOTES: Record<number, string> = { 10: 'Approved', 5: 'Approved with suggestions', [-5]: 'Waiting for author', [-10]: 'Rejected' };

const myReview = (pr: AzPullRequest, meId: string) => pr.reviewers?.find((r) => r.id?.toLowerCase() === meId.toLowerCase());

export function workItemToItem(org: string, wi: AzWorkItem): AdoItem {
  return {
    externalId: `workitem/${wi.id}`,
    title: wi.fields['System.Title'] || `Work item ${wi.id}`,
    url: `${org}_workitems/edit/${wi.id}`,
    adoProject: wi.fields['System.TeamProject'] ?? '',
    type: wi.fields['System.WorkItemType'] ?? '',
    state: wi.fields['System.State'] ?? '',
    role: null,
    repo: null,
    mention: null,
  };
}

export function pullRequestToItem(org: string, pr: AzPullRequest, role: 'author' | 'reviewer'): AdoItem {
  const project = pr.repository.project.name;
  return {
    externalId: `pr/${pr.pullRequestId}`,
    title: pr.title || `Pull request ${pr.pullRequestId}`,
    url: `${org}${encodeURIComponent(project)}/_git/${encodeURIComponent(pr.repository.name)}/pullrequest/${pr.pullRequestId}`,
    adoProject: project,
    type: 'Pull Request',
    state: pr.isDraft ? 'Draft' : pr.status,
    role,
    repo: pr.repository.name,
    mention: null,
  };
}

/** True when `meId` (my identity id) is a reviewer on the PR who has not voted yet. */
export function awaitsMyVote(pr: AzPullRequest, meId: string): boolean {
  if (pr.isDraft) return false;
  const mine = myReview(pr, meId);
  return !!mine && !mine.vote;
}

/** https://acme.visualstudio.com/x and https://dev.azure.com/acme/x both become dev.azure.com/acme/x. */
const canonicalAdoUrl = (url: string) =>
  url.toLowerCase().replace(/^https:\/\/([\w-]+)\.visualstudio\.com\//, 'https://dev.azure.com/$1/');

/**
 * The external id for a pasted reference: 123 or #123 is a work item, !45 a pull request (as in
 * Azure DevOps mentions), or a work item or pull request URL in `org`.
 */
export function parseAdoRef(ref: string, org: string): { externalId: string } | { error: string } {
  const bare = /^([#!]?)(\d+)$/.exec(ref.trim());
  if (bare) return { externalId: `${bare[1] === '!' ? 'pr' : 'workitem'}/${bare[2]}` };
  let url: URL;
  try {
    url = new URL(ref.trim());
  } catch {
    return { error: 'Enter a work item id like 123, a pull request like !45, or an Azure DevOps link.' };
  }
  if (!canonicalAdoUrl(url.href).startsWith(canonicalAdoUrl(withSlash(org)))) {
    return { error: `That link is not in your Azure DevOps organization (${org}).` };
  }
  const pr = /\/pullrequest\/(\d+)/i.exec(url.pathname)?.[1];
  if (pr) return { externalId: `pr/${pr}` };
  const workItem = /\/_workitems\/edit\/(\d+)/i.exec(url.pathname)?.[1] ?? /^\d+$/.exec(url.searchParams.get('workitem') ?? '')?.[0];
  if (workItem) return { externalId: `workitem/${workItem}` };
  return { error: 'That link is not to a work item or pull request.' };
}

function parseStringList(json: string | null): string[] | null {
  try {
    const raw = json ? JSON.parse(json) : null;
    return Array.isArray(raw) ? raw.map(String) : null;
  } catch {
    return null;
  }
}

function serializeLink(row: DbAdoProjectLink): AdoProjectLink {
  return {
    adoProject: row.adoProject,
    projectId: row.projectId ?? null,
    workItemTypes: parseStringList(row.workItemTypes),
    ignoredStates: parseStringList(row.ignoredStates),
  };
}

export function listAdoProjectLinks(db: AppDatabase): AdoProjectLink[] {
  return db.select().from(adoProjectLinks).orderBy(adoProjectLinks.adoProject).all().map(serializeLink);
}

const TYPE_CACHE_KEY = 'ado_work_item_types';
/** Lets `size` az calls run at once, the rest wait their turn, since every call is its own Python process. */
// ponytail: 6 at a time, ~1s each; slow if mentions or linked PRs run into hundreds
export function limitAz(run: AzRunner, size = 6): AzRunner {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (args) => {
    if (active < size) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await run(args);
    } finally {
      // Hand the slot straight to the next waiting call
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** Cache entry for the az default project, used while no projects are mapped. */
const DEFAULT_PROJECT = '*default';

/**
 * Work item types by lower-cased project name. Keyed by the organization setting as saved
 * (empty = az default), so changing it starts a fresh cache without asking az.
 */
interface TypeCache {
  org: string;
  /** `states` is the union over the enabled types; missing in caches written before it existed. */
  projects: Record<string, { types: string[]; states?: string[]; fetchedAt: number }>;
}

function readTypeCache(db: AppDatabase): TypeCache {
  const org = readSettings(db.$client).adoOrganization;
  const row = db.select().from(keyValueStore).where(eq(keyValueStore.key, TYPE_CACHE_KEY)).get();
  try {
    const cache = row ? (JSON.parse(row.value) as TypeCache) : null;
    if (cache?.org === org && cache.projects) return cache;
  } catch {
    // Unreadable: start again
  }
  return { org, projects: {} };
}

function writeValue(db: AppDatabase, key: string, data: unknown): void {
  const value = JSON.stringify(data);
  db.insert(keyValueStore)
    .values({ key, value, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: keyValueStore.key, set: { value, updatedAt: Date.now() } })
    .run();
}

const SYNC_KEY = 'ado_sync';

/** The last check's result, kept when a later check fails. */
interface SyncState {
  result: AdoFetchResult | null;
  checkedAt: number | null;
  error: string | null;
  lastErrorAt: number | null;
}

function readSyncState(db: AppDatabase): SyncState {
  const row = db.select().from(keyValueStore).where(eq(keyValueStore.key, SYNC_KEY)).get();
  try {
    if (row) return JSON.parse(row.value) as SyncState;
  } catch {
    // Unreadable: start again
  }
  return { result: null, checkedAt: null, error: null, lastErrorAt: null };
}

/** How often the background timer looks at whether a check is due. */
const SYNC_TICK_MS = 60_000;
/** The first look after startup, so a check that fell due while the server was down runs soon. */
const SYNC_STARTUP_DELAY_MS = 10_000;

export async function registerAdoRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  runner: AzRunner = runAz,
  options: { backgroundSync?: boolean } = {}
) {
  const az = limitAz(runner);
  const linkFor = (links: AdoProjectLink[], adoProject: string) =>
    links.find((l) => l.adoProject.toLowerCase() === adoProject.toLowerCase());

  const resolveOrg = async (): Promise<string> => {
    const configured = readSettings(db.$client).adoOrganization;
    if (configured) return withSlash(configured);
    const defaults = await az(['devops', 'configure', '--list']);
    const match = /^\s*organization\s*=\s*(https:\/\/\S+)/m.exec(defaults);
    if (!match) {
      throw new AzError(
        'No Azure DevOps organization set. Add it under Settings > Integrations, or run ' +
          'az devops configure --defaults organization=https://dev.azure.com/<org>'
      );
    }
    return withSlash(match[1]);
  };

  const sendAzError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof AzError) return reply.status(502).send({ error: err.message });
    throw err;
  };

  // GET /api/ado/projects
  app.get('/api/ado/projects', async () => ({ links: listAdoProjectLinks(db) }));

  // PUT /api/ado/projects — replaces the whole list
  app.put('/api/ado/projects', async (request, reply) => {
    const body = request.body as { links?: unknown } | null;
    const parsed = AdoProjectLinkListSchema.safeParse(body?.links);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid project mappings', details: parsed.error.flatten() });
    }
    const projectIds = [...new Set(parsed.data.flatMap((l) => (l.projectId ? [l.projectId] : [])))];
    const known = projectIds.length
      ? db.select({ id: projects.id }).from(projects).where(inArray(projects.id, projectIds)).all()
      : [];
    if (known.length !== projectIds.length) {
      return reply.status(400).send({ error: 'Unknown Dashboard project' });
    }
    db.transaction((tx) => {
      tx.delete(adoProjectLinks).run();
      for (const link of parsed.data) {
        tx.insert(adoProjectLinks)
          .values({
            adoProject: link.adoProject,
            projectId: link.projectId,
            workItemTypes: link.workItemTypes ? JSON.stringify(link.workItemTypes) : null,
            ignoredStates: link.ignoredStates ? JSON.stringify(link.ignoredStates) : null,
          })
          .run();
      }
    });
    return { links: listAdoProjectLinks(db) };
  });

  // GET /api/ado/work-item-types?project=&refresh=1 — enabled types for the settings pickers: for
  // one project, or for every mapped project (the az default project when none are mapped).
  // Types rarely change, so they are cached in the database; refresh=1 asks Azure DevOps again.
  app.get<{ Querystring: { project?: string; refresh?: string } }>(
    '/api/ado/work-item-types',
    async (request, reply) => {
      const single = request.query.project !== undefined;
      let names: string[];
      if (single) {
        const parsed = AdoProjectNameSchema.safeParse(request.query.project);
        if (!parsed.success) return reply.status(400).send({ error: 'Invalid project name' });
        names = [parsed.data];
      } else {
        names = listAdoProjectLinks(db).map((l) => l.adoProject);
        if (names.length === 0) names = [DEFAULT_PROJECT];
      }

      const cache = readTypeCache(db);
      const missing = names.filter((n) => request.query.refresh === '1' || !cache.projects[n.toLowerCase()]?.states);
      try {
        if (missing.length > 0) {
          const org = await resolveOrg();
          await Promise.all(
            missing.map(async (name) => {
              try {
                let project: string | undefined = name;
                if (name === DEFAULT_PROJECT) {
                  const defaults = await az(['devops', 'configure', '--list']);
                  const parsed = AdoProjectNameSchema.safeParse(/^\s*project\s*=\s*(.+)$/m.exec(defaults)?.[1]);
                  project = parsed.success ? parsed.data : undefined;
                }
                const out = project
                  ? await az([
                      'devops', 'invoke', '--org', org, '--detect', 'false', '--output', 'json',
                      '--area', 'wit', '--resource', 'workitemtypes', '--api-version', '7.1',
                      '--route-parameters', `project=${project}`,
                    ])
                  : '{}';
                const enabled = (
                  parseJson<{ value?: { name: string; isDisabled?: boolean; states?: { name: string }[] }[] }>(out)
                    ?.value ?? []
                ).filter((t) => !t.isDisabled);
                cache.projects[name.toLowerCase()] = {
                  types: enabled.map((t) => t.name),
                  states: [...new Set(enabled.flatMap((t) => (t.states ?? []).map((st) => st.name)))],
                  fetchedAt: Date.now(),
                };
              } catch (err) {
                // One bad mapped project shouldn't hide the others' types (stale ones stay cached)
                if (single || !(err instanceof AzError)) throw err;
              }
            })
          );
          writeValue(db, TYPE_CACHE_KEY, cache);
        }
      } catch (err) {
        return sendAzError(reply, err);
      }

      const entries = names.flatMap((n) => cache.projects[n.toLowerCase()] ?? []);
      const sorted = (list: string[]) => [...new Set(list)].sort((a, b) => a.localeCompare(b));
      return {
        types: sorted(entries.flatMap((e) => e.types)),
        states: sorted(entries.flatMap((e) => e.states ?? [])),
        /** When the oldest of these lists was fetched; null if none could be. */
        fetchedAt: entries.length ? Math.min(...entries.map((e) => e.fetchedAt)) : null,
      };
    }
  );

  /** Open work assigned to me, plus linked tasks whose items have all closed. */
  const fetchItems = async (): Promise<AdoFetchResult> => {
    const org = await resolveOrg();
    const scope = ['--org', org, '--detect', 'false', '--output', 'json'];
    const settings = readSettings(db.$client);
    // ADO projects mapped to a Dashboard project with Azure DevOps switched off are skipped entirely
    const offProjectIds = new Set(
      db.select({ id: projects.id }).from(projects).where(eq(projects.adoEnabled, false)).all().map((p) => p.id)
    );
    const allLinks = listAdoProjectLinks(db);
    const isOff = (adoProject: string) => {
      const projectId = linkFor(allLinks, adoProject)?.projectId;
      return !!projectId && offProjectIds.has(projectId);
    };
    const linkedOnly = settings.adoLinkedProjectsOnly;
    const links = allLinks.filter((l) => !isOff(l.adoProject) && (!linkedOnly || l.projectId));
    const lower = (list: string[]) => list.map((t) => t.toLowerCase());
    const typesFor = (project: string) =>
      lower(linkFor(allLinks, project)?.workItemTypes ?? settings.adoWorkItemTypes);
    const ignoredFor = (project: string) =>
      lower(linkFor(allLinks, project)?.ignoredStates ?? settings.adoIgnoredStates);
    const warnings: string[] = [];
    if (linkedOnly && links.length === 0) {
      warnings.push('No Azure DevOps project is mapped to a Dashboard project, so no work was fetched.');
    }

    // PRs can only be listed per project, so only mapped projects are searched
    const listPrs = async (project: string, filter: string[]) => {
      try {
        return (
          parseJson<AzPullRequest[]>(
            await az(['repos', 'pr', 'list', ...scope, '--project', project, '--status', 'active', ...filter])
          ) ?? []
        );
      } catch (err) {
        if (!(err instanceof AzError)) throw err;
        warnings.push(`${project}: ${err.message}`);
        return [];
      }
    };

    // My Azure DevOps identity id, which reviewer lists and @mentions in comments both use
    const meIdRequest = az([
      'rest', '--method', 'get', '--resource', ADO_RESOURCE, '--url', `${org}_apis/connectionData`,
      '--query', 'authenticatedUser.id', '--output', 'tsv',
    ]).then((out) => out.trim());

    // Mentions already imported keep their task; only new ones need their comment looked up. A
    // dismissed or unchanged one keeps the comment found last time.
    const linkedIds = new Set(db.select({ id: taskAdoLinks.externalId }).from(taskAdoLinks).all().map((r) => r.id));
    const dismissedIds = new Set(db.select().from(adoDismissed).all().map((d) => d.externalId));
    const previous = new Map((readSyncState(db).result?.items ?? []).map((i) => [i.externalId, i]));
    const fetchMentions = async (): Promise<AdoItem[]> => {
      try {
        const mentioned = (
          parseJson<AzWorkItem[]>(
            await az([
              'boards', 'query', ...scope, '--wiql',
              recentMentionsWiql(linkedOnly ? links.map((l) => l.adoProject) : undefined),
            ])
          ) ?? []
        ).map((wi) => ({
          ...workItemToItem(org, wi),
          externalId: `mention/${wi.id}`,
          role: 'mention' as const,
          changedAt: wi.fields['System.ChangedDate'],
        }))
          .filter((item) => !isOff(item.adoProject));
        const unlinked = mentioned.filter((item) => {
          if (linkedIds.has(item.externalId)) return false;
          const prev = previous.get(item.externalId);
          const dismissed = dismissedIds.has(item.externalId);
          // A failed lookup (mention null) is tried again while the item is still listed
          if (prev && (dismissed || (prev.changedAt === item.changedAt && prev.mention))) {
            item.mention = prev.mention;
            return false;
          }
          return !dismissed;
        });
        if (unlinked.length === 0) return mentioned;
        const meId = await meIdRequest;
        await Promise.all(unlinked.map(async (item) => {
          try {
            const out = await az([
              'devops', 'invoke', ...scope, '--area', 'wit', '--resource', 'comments',
              '--api-version', '7.1-preview', '--route-parameters',
              `project=${item.adoProject}`, `workItemId=${item.externalId.split('/')[1]}`,
            ]);
            item.mention = findMention(parseJson<{ comments?: AzComment[] }>(out)?.comments ?? [], meId);
          } catch (err) {
            // Without the comment the mention is still listed
            if (!(err instanceof AzError)) throw err;
          }
        }));
        return mentioned;
      } catch (err) {
        if (!(err instanceof AzError)) throw err;
        warnings.push(`Mentions: ${err.message}`);
        return [];
      }
    };

    const [workItems, meId, prLists, mentions] = await Promise.all([
      linkedOnly && links.length === 0
        ? []
        : az([
            'boards', 'query', ...scope, '--wiql',
            openWorkItemsWiql(linkedOnly ? links.map((l) => l.adoProject) : undefined),
          ]).then((out) => parseJson<AzWorkItem[]>(out)),
      meIdRequest,
      Promise.all(
        links.map(async (l) => ({
          authored: await listPrs(l.adoProject, ['--creator', 'me']),
          reviewing: await listPrs(l.adoProject, ['--reviewer', 'me']),
        }))
      ),
      linkedOnly && links.length === 0 ? [] : fetchMentions(),
    ]);

    const found = new Map<string, AdoItem>();
    for (const wi of workItems ?? []) {
      const item = workItemToItem(org, wi);
      if (
        !isOff(item.adoProject) &&
        typesFor(item.adoProject).includes(item.type.toLowerCase()) &&
        !ignoredFor(item.adoProject).includes(item.state.toLowerCase())
      ) {
        found.set(item.externalId, item);
      }
    }
    for (const { authored, reviewing } of prLists) {
      for (const pr of authored) found.set(`pr/${pr.pullRequestId}`, pullRequestToItem(org, pr, 'author'));
      for (const pr of reviewing) {
        const id = `pr/${pr.pullRequestId}`;
        if (!found.has(id) && awaitsMyVote(pr, meId)) found.set(id, pullRequestToItem(org, pr, 'reviewer'));
      }
    }
    for (const item of mentions) found.set(item.externalId, item);

    const linked = db
      .select({
        externalId: taskAdoLinks.externalId,
        taskId: tasks.id,
        title: tasks.title,
        status: tasks.status,
        projectId: tasks.projectId,
      })
      .from(taskAdoLinks)
      .innerJoin(tasks, eq(taskAdoLinks.taskId, tasks.id))
      .all();

    // Items of unfinished linked tasks that dropped off the open list: look up their state. A mention
    // is done when I reply, which Azure DevOps can't tell us, so it never closes a task.
    const watched = linked.filter(
      (l) =>
        (l.status === 'todo' || l.status === 'in_progress' || l.status === 'on_hold') &&
        !(l.projectId && offProjectIds.has(l.projectId)) &&
        !l.externalId.startsWith('mention/')
    );
    const toCheck = watched.filter((l) => !found.has(l.externalId));
    const seen = new Map<string, { title: string; type?: string; state: string; closed: boolean }>();
    const workItemIds = toCheck.flatMap((l) => /^workitem\/(\d+)$/.exec(l.externalId)?.[1] ?? []);
    const prIds = toCheck.flatMap((l) => /^pr\/(\d+)$/.exec(l.externalId)?.[1] ?? []);
    // A review is done when the PR closes or, if settings say so, once I vote or approve
    const reviewing = new Map(prLists.flatMap((l) => l.reviewing).map((pr) => [String(pr.pullRequestId), pr]));
    const seePr = (pr: AzPullRequest) => {
      const mine = pr.createdBy?.id?.toLowerCase() === meId.toLowerCase() ? undefined : myReview(pr, meId);
      const vote = mine?.vote ?? 0;
      const reviewed = settings.adoReviewDoneWhen === 'voted' ? vote !== 0 : settings.adoReviewDoneWhen === 'approved' && vote > 0;
      const state =
        pr.status === 'completed' ? 'Completed'
        : pr.status === 'abandoned' ? 'Abandoned'
        : reviewed ? (VOTES[vote] ?? 'Voted')
        : pr.isDraft ? 'Draft'
        : pr.status;
      const closed = pr.status === 'completed' || pr.status === 'abandoned' || reviewed;
      seen.set(`pr/${pr.pullRequestId}`, { title: pr.title, state, closed });
    };
    for (const id of prIds) {
      const pr = reviewing.get(id);
      if (pr) seePr(pr);
    }
    await Promise.all([
      workItemIds.length > 0 &&
        az([
          'boards', 'query', ...scope, '--wiql',
          'SELECT [System.Id], [System.Title], [System.WorkItemType], [System.State], [System.TeamProject] ' +
            `FROM WorkItems WHERE [System.Id] IN (${workItemIds.join(', ')})`,
        ])
          .then((out) => {
            // An ignored state (e.g. Ready for QA) means the work is off my plate, as closed does
            for (const wi of parseJson<AzWorkItem[]>(out) ?? []) {
              const item = workItemToItem(org, wi);
              const closed =
                CLOSED_STATES.includes(item.state) || ignoredFor(item.adoProject).includes(item.state.toLowerCase());
              seen.set(item.externalId, { title: item.title, type: item.type, state: item.state, closed });
            }
          })
          .catch((err) => {
            if (!(err instanceof AzError)) throw err;
            warnings.push(`Checking linked work items: ${err.message}`);
          }),
      // PRs from the reviewer lists are already known; only the rest need looking up
      ...prIds.filter((id) => !reviewing.has(id)).map((id) =>
        az(['repos', 'pr', 'show', ...scope, '--id', id])
          .then((out) => {
            const pr = parseJson<AzPullRequest>(out);
            if (pr) seePr(pr);
          })
          .catch((err) => {
            if (!(err instanceof AzError)) throw err;
            warnings.push(`Checking pull request ${id}: ${err.message}`);
          })
      ),
    ]);

    // Keep the linked items' snapshots current with what this check saw
    db.transaction((tx) => {
      for (const { externalId } of linked) {
        const fresh = found.get(externalId) ?? seen.get(externalId);
        if (!fresh) continue;
        tx.update(taskAdoLinks)
          .set({ title: fresh.title || undefined, state: fresh.state, type: fresh.type || undefined })
          .where(eq(taskAdoLinks.externalId, externalId))
          .run();
      }
    });

    // A task counts as closed once every item linked to it is
    const linksByTask = new Map<string, typeof watched>();
    for (const l of watched) linksByTask.set(l.taskId, [...(linksByTask.get(l.taskId) ?? []), l]);
    const closed = [...linksByTask.values()].flatMap((links) =>
      links.every((l) => seen.get(l.externalId)?.closed)
        ? [
            {
              taskId: links[0].taskId,
              title: links[0].title,
              state: [...new Set(links.map((l) => seen.get(l.externalId)!.state))].join(', '),
              externalIds: links.map((l) => l.externalId),
            },
          ]
        : []
    );

    const taskByExternalId = new Map(linked.map((l) => [l.externalId, l.taskId]));
    return {
      items: [...found.values()].map((item) => ({ ...item, taskId: taskByExternalId.get(item.externalId) ?? null })),
      closed,
      warnings,
    };
  };

  // One check at a time: a slow az run is shared rather than started again
  let running: Promise<void> | null = null;
  const check = () =>
    (running ??= (async () => {
      const previous = readSyncState(db);
      try {
        const result = await fetchItems();
        writeValue(db, SYNC_KEY, { result, checkedAt: Date.now(), error: null, lastErrorAt: null } satisfies SyncState);
      } catch (err) {
        const error = err instanceof AzError ? err.message : 'The Azure DevOps check failed unexpectedly.';
        writeValue(db, SYNC_KEY, { ...previous, error, lastErrorAt: Date.now() } satisfies SyncState);
        throw err;
      }
    })().finally(() => {
      running = null;
    }));

  /** The stored result, with imports and completions made since the check applied. */
  const syncResult = (): AdoSyncResult => {
    const state = readSyncState(db);
    const linkRows = db.select().from(taskAdoLinks).all();
    const byExternalId = new Map(linkRows.map((l) => [l.externalId, l.taskId]));
    const linkIdsByTask = new Map<string, string[]>();
    for (const l of linkRows) linkIdsByTask.set(l.taskId, [...(linkIdsByTask.get(l.taskId) ?? []), l.externalId]);
    const dismissedIds = new Set(db.select().from(adoDismissed).all().map((d) => d.externalId));
    const items = (state.result?.items ?? []).map((item) => ({ ...item, taskId: byExternalId.get(item.externalId) ?? null }));
    const unfinished = new Map(
      db
        .select({ id: tasks.id, title: tasks.title })
        .from(tasks)
        .where(inArray(tasks.status, ['todo', 'in_progress', 'on_hold']))
        .all()
        .map((t) => [t.id, t])
    );
    return {
      items: items.filter((i) => !dismissedIds.has(i.externalId)),
      dismissed: items.filter((i) => dismissedIds.has(i.externalId)),
      closed: (state.result?.closed ?? []).flatMap(({ externalIds, ...c }) => {
        const task = unfinished.get(c.taskId);
        // An item linked since the check may still be open; a task with no links left isn't from ADO now
        const current = linkIdsByTask.get(c.taskId) ?? [];
        const sameLinks = !externalIds || (current.length > 0 && current.every((id) => externalIds.includes(id)));
        return task && sameLinks ? [{ ...c, title: task.title }] : [];
      }),
      warnings: state.result?.warnings ?? [],
      checkedAt: state.checkedAt,
      error: state.error,
      lastErrorAt: state.lastErrorAt,
    };
  };

  // GET /api/ado/items?refresh=1 — the last check's result; refresh=1 (or no check tried yet)
  // checks now. A failed first check is retried by refresh or the background timer, not every read.
  app.get<{ Querystring: { refresh?: string } }>('/api/ado/items', async (request, reply) => {
    const { checkedAt, lastErrorAt } = readSyncState(db);
    if (request.query.refresh === '1' || (checkedAt === null && lastErrorAt === null)) {
      try {
        await check();
      } catch (err) {
        return sendAzError(reply, err);
      }
    }
    return syncResult();
  });

  // Background check. Due once the interval has passed since the last attempt, failed or not, so a
  // missing or signed-out az is retried at the interval rather than on every tick.
  if (options.backgroundSync) {
    const tick = () => {
      const minutes = readSettings(db.$client).adoSyncMinutes;
      const { checkedAt, lastErrorAt } = readSyncState(db);
      const last = Math.max(checkedAt ?? 0, lastErrorAt ?? 0);
      if (minutes === 0 || Date.now() - last < minutes * 60_000) return;
      check().catch((err) => {
        if (!(err instanceof AzError)) app.log.error(err, 'Azure DevOps check failed');
      });
    };
    const startup = setTimeout(tick, SYNC_STARTUP_DELAY_MS).unref();
    const timer = setInterval(tick, SYNC_TICK_MS).unref();
    app.addHook('onClose', async () => {
      clearTimeout(startup);
      clearInterval(timer);
    });
  }

  // POST /api/ado/import — creates a task per item, or with taskId links the items to that task.
  // Items already linked to a task are skipped.
  app.post('/api/ado/import', async (request, reply) => {
    const parsed = AdoImportInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid import payload', details: parsed.error.flatten() });
    }
    const { items, taskId } = parsed.data;
    if (taskId && !db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).get()) {
      return reply.status(404).send({ error: 'Task not found' });
    }
    const links = listAdoProjectLinks(db);
    const repoInTitle = readSettings(db.$client).adoRepoInPrTitle;
    const now = Date.now();
    let importedCount = 0;
    db.transaction((tx) => {
      items.forEach((item, i) => {
        if (tx.select().from(taskAdoLinks).where(eq(taskAdoLinks.externalId, item.externalId)).get()) return;
        const id = taskId ?? crypto.randomUUID();
        if (!taskId) {
          const title = repoInTitle && item.repo ? `[${item.repo}] ${item.title}` : item.title;
          tx.insert(tasks)
            .values({
              id,
              title:
                item.role === 'reviewer'
                  ? `Review: ${title}`
                  : item.role === 'mention'
                    ? mentionTaskTitle(item)
                    : title,
              status: 'todo',
              // PR reviews are time-sensitive: due today, medium priority
              ...(item.role === 'reviewer' && { dueDate: toIsoDate(new Date(now)), priority: 2 }),
              projectId: linkFor(links, item.adoProject)?.projectId ?? null,
              sortOrder: i - now, // above existing tasks, in the order given
              createdAt: now,
              updatedAt: now,
            })
            .run();
          recordTaskEvents(db, id, [{ kind: 'created' }], 'ado', now);
        }
        tx.insert(taskAdoLinks)
          .values({
            externalId: item.externalId,
            taskId: id,
            url: item.url,
            title: item.title,
            type: item.type,
            state: item.state,
            linkedAt: now + i, // keeps the given order
          })
          .run();
        importedCount++;
      });
      if (taskId && importedCount > 0) tx.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).run();
    });
    return { importedCount };
  });

  // POST /api/ado/link — { taskId, ref, move } links one item, given by id or URL, to the task after
  // looking it up. An item on another task is only moved with move: true; otherwise 409 names it.
  app.post('/api/ado/link', async (request, reply) => {
    const parsed = AdoLinkInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid link payload', details: parsed.error.flatten() });
    }
    const { taskId, ref, move } = parsed.data;
    if (!db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).get()) {
      return reply.status(404).send({ error: 'Task not found' });
    }
    try {
      const org = await resolveOrg();
      const target = parseAdoRef(ref, org);
      if ('error' in target) return reply.status(400).send({ error: target.error });
      const { externalId } = target;
      const existing = db
        .select({ taskId: tasks.id, title: tasks.title })
        .from(taskAdoLinks)
        .innerJoin(tasks, eq(taskAdoLinks.taskId, tasks.id))
        .where(eq(taskAdoLinks.externalId, externalId))
        .get();
      if (existing?.taskId === taskId) return reply.status(409).send({ error: 'Already linked to this task.' });
      if (existing && !move) {
        return reply.status(409).send({ error: `Linked to "${existing.title}".`, taskId: existing.taskId, taskTitle: existing.title });
      }

      const [kind, id] = externalId.split('/');
      const scope = ['--org', org, '--detect', 'false', '--output', 'json'];
      // az fails with "does not exist" for an unknown id; an empty answer is treated the same
      let found: AdoItem | null;
      if (kind === 'pr') {
        const pr = parseJson<AzPullRequest>(await az(['repos', 'pr', 'show', ...scope, '--id', id]));
        found = pr && pullRequestToItem(org, pr, 'author');
      } else {
        const wi = parseJson<AzWorkItem>(await az(['boards', 'work-item', 'show', ...scope, '--id', id]));
        found = wi && workItemToItem(org, wi);
      }
      if (!found) return reply.status(404).send({ error: `Azure DevOps has no ${kind === 'pr' ? 'pull request' : 'work item'} ${id}.` });

      const now = Date.now();
      const link = { externalId, taskId, url: found.url, title: found.title, type: found.type, state: found.state, linkedAt: now };
      db.transaction((tx) => {
        tx.insert(taskAdoLinks).values(link).onConflictDoUpdate({ target: taskAdoLinks.externalId, set: link }).run();
        const touched = existing ? [taskId, existing.taskId] : [taskId];
        tx.update(tasks).set({ updatedAt: now }).where(inArray(tasks.id, touched)).run();
      });
      const { taskId: _taskId, ...saved } = link;
      return reply.status(201).send({ link: saved });
    } catch (err) {
      return sendAzError(reply, err);
    }
  });

  // POST /api/ado/dismissed — { externalIds, dismissed } hides items from the New list, or restores them
  app.post('/api/ado/dismissed', async (request, reply) => {
    const parsed = AdoDismissInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid dismiss payload', details: parsed.error.flatten() });
    }
    const { externalIds, dismissed } = parsed.data;
    if (dismissed) {
      const now = Date.now();
      db.insert(adoDismissed)
        .values(externalIds.map((externalId) => ({ externalId, dismissedAt: now })))
        .onConflictDoNothing()
        .run();
    } else {
      db.delete(adoDismissed).where(inArray(adoDismissed.externalId, externalIds)).run();
    }
    return reply.status(204).send();
  });

  // DELETE /api/ado/links/:kind/:id — unlinks an item from its task; the task is kept
  app.delete<{ Params: { kind: string; id: string } }>('/api/ado/links/:kind/:id', async (request, reply) => {
    const externalId = `${request.params.kind}/${request.params.id}`;
    const link = db.select().from(taskAdoLinks).where(eq(taskAdoLinks.externalId, externalId)).get();
    if (!link) return reply.status(404).send({ error: 'Link not found' });
    db.transaction((tx) => {
      tx.delete(taskAdoLinks).where(eq(taskAdoLinks.externalId, externalId)).run();
      tx.update(tasks).set({ updatedAt: Date.now() }).where(eq(tasks.id, link.taskId)).run();
    });
    return reply.status(204).send();
  });
}
