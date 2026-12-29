import { host, TITLEBAR_AREAS, COMPOSER_AREAS, Codicon, DisclosureCaret, SidebarRowLead, Button, Popover, PopoverContent, PopoverTrigger, useI18n, usePortalShell } from '@hermes/plugin-sdk';
import { createElement as h, useLayoutEffect, useRef, useState, Component } from 'react';

const validId = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const record = value => value != null && typeof value === 'object' && !Array.isArray(value);
const only = values => values.length === 1 ? values[0] : null;
const setLike = value => typeof value?.has === 'function' && typeof value?.size === 'number';
const sameOwner = (left, right) => left?.connectionId === right?.connectionId && left?.profile === right?.profile;
const sameSource = (left, right) => sameOwner(left, right) && left.gateway === right.gateway;
const sourceNames = ['gateway', 'connectionId', 'profile'];
const readSource = () => Object.fromEntries(sourceNames.map(key => [key, host.state[key].get()]));
const knownSource = source => source?.gateway === 'open' && validId(source.connectionId) && validId(source.profile);
const readFocus = () => ({ runtimeId: host.state.focusedSessionId.get(), storedId: host.state.focusedStoredSessionId.get(), owner: host.state.focusedSessionOwner.get() });

export const sessionKey = session => JSON.stringify([session.connection_id ?? null, session.profile ?? null, session.id]);
const nativeRowKey = row => JSON.stringify([row.connection_id || '', row.profile?.trim() || 'default', row.id]);
const recency = entry => entry.session.last_active || entry.session.started_at || 0;
const entryClusters = entries => {
  const clusters = new Map();
  for (const entry of entries) {
    const key = entry.clusterKey ?? sessionKey(entry.session);
    if (!clusters.has(key)) clusters.set(key, []);
    clusters.get(key).push(entry);
  }
  // The branch's parent, when present, determines the native top-level order.
  const rank = new Map(entries.map((entry, index) => [sessionKey(entry.session), index]));
  return [...clusters].sort(([a, left], [b, right]) => (rank.get(a) ?? rank.get(sessionKey(left[0].session))) - (rank.get(b) ?? rank.get(sessionKey(right[0].session))))
    .map(([key, cluster]) => cluster.slice().sort((a, b) => Number(sessionKey(b.session) === key) - Number(sessionKey(a.session) === key)));
};

// Calendar and activity-run rules mirror Hermes lib/time.ts and session-date-groups.ts.
// The source-contract check compares these against the installed native functions.
const HOUR = 3600000, DAY = 86400000;
function localeWeekStartDay() {
  try {
    const locale = new Intl.Locale(new Intl.DateTimeFormat().resolvedOptions().locale);
    const firstDay = (locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay;
    return typeof firstDay === 'number' ? firstDay % 7 : 1;
  } catch { return 1; }
}
const dayStart = ms => {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
};
export function calendarBucket(seconds, nowMs = Date.now(), weekStartsOn = localeWeekStartDay()) {
  const nominal = dayStart(seconds * 1000 - 4 * HOUR), today = dayStart(nowMs - 4 * HOUR);
  const difference = Math.round((today - nominal) / DAY);
  const bucket = (key, kind = key) => ({ at: nominal, key, kind });
  if (difference <= 0) return bucket('today');
  if (difference === 1) return bucket('yesterday');
  const now = new Date(today), week = new Date(today);
  week.setDate(week.getDate() - (week.getDay() - weekStartsOn + 7) % 7);
  if (nominal >= week.getTime()) return bucket('this-week', 'thisWeek');
  week.setDate(week.getDate() - 7);
  if (nominal >= week.getTime()) return bucket('last-week', 'lastWeek');
  const date = new Date(nominal), sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear && date.getMonth() === now.getMonth()) return bucket('this-month', 'thisMonth');
  return bucket(`${sameYear ? 'm' : 'my'}-${date.getFullYear()}-${date.getMonth()}`, sameYear ? 'month' : 'monthYear');
}
function dateGroups(entries, nowMs, weekStartsOn) {
  const times = entries.filter(entry => !entry.branchStem).map(entry => recency(entry) * 1000).sort((a, b) => b - a);
  let index = -1, score = Infinity, ended = false;
  for (let i = 1; i < times.length; i += 1) {
    const gap = times[i - 1] - times[i];
    if (gap >= 1800000) {
      const candidate = Math.abs(Math.log(i / 5));
      if (candidate < score) { score = candidate; index = i; ended = gap > 8 * HOUR; }
    }
    if (gap > 8 * HOUR) break;
  }
  let cutoff = index === -1 ? -Infinity : times[index - 1];
  if (ended && calendarBucket(times[0] / 1000, nowMs, weekStartsOn).key === calendarBucket(times[index] / 1000, nowMs, weekStartsOn).key) cutoff = Infinity;
  const groups = [], emitted = new Set();
  let lastKey = null;
  for (const entry of entries) {
    if (entry.branchStem && groups.length) { groups.at(-1).entries.push(entry); continue; }
    const bucket = recency(entry) * 1000 >= cutoff ? null : calendarBucket(recency(entry), nowMs, weekStartsOn);
    if (!bucket) {
      if (!groups.length) groups.push({ id: '__recent__', bucket: null, unlabelled: true, entries: [] });
      groups.at(-1).entries.push(entry); lastKey = '__recent__'; continue;
    }
    const key = bucket?.key ?? '__recent__';
    if (!groups.length || (key !== lastKey && !emitted.has(key))) {
      groups.push({ id: key, bucket, unlabelled: groups.length === 0, entries: [] });
      emitted.add(key);
    }
    lastKey = key;
    groups.at(-1).entries.push(entry);
  }
  return groups;
}

export function groupPinnedEntries({ entries, mode, projectMembership, working, nowMs = Date.now(), weekStartsOn = localeWeekStartDay() }) {
  if (!Array.isArray(entries) || entries.some(entry => !validId(entry?.session?.id))) return null;
  if (new Set(entries.map(entry => sessionKey(entry.session))).size !== entries.length) return null;
  if (mode === 'status') {
    if (!setLike(working)) return null;
    const active = [], done = [];
    for (const cluster of entryClusters(entries)) (cluster.some(entry => working.has(sessionKey(entry.session))) ? active : done).push(...cluster);
    return [{ id: 'status:working', entries: active }, { id: 'status:done', entries: done }].filter(group => group.entries.length);
  }
  if (mode === 'gateway') {
    const gateways = new Map();
    for (const entry of entries) {
      const { connection_id: connectionId, profile } = entry.session;
      if (!validId(connectionId) || !validId(profile)) return null;
      const gatewayId = JSON.stringify(['gateway', connectionId]);
      if (!gateways.has(gatewayId)) gateways.set(gatewayId, { id: gatewayId, connectionId, children: [] });
      const gateway = gateways.get(gatewayId);
      let group = gateway.children.find(child => child.profile === profile);
      if (!group) {
        group = { id: JSON.stringify([connectionId, profile]), profile, connectionId, entries: [] };
        gateway.children.push(group);
      }
      group.entries.push(entry);
    }
    return [...gateways.values()];
  }
  if (mode === 'date') {
    const clusters = entryClusters(entries);
    clusters.sort((a, b) => Math.max(...b.map(recency)) - Math.max(...a.map(recency)));
    return dateGroups(clusters.flatMap(cluster => cluster.map((entry, i) => ({ ...entry, branchStem: i > 0 }))), nowMs, weekStartsOn);
  }
  if (mode !== 'project' || typeof projectMembership?.get !== 'function') return null;
  const groups = new Map();
  for (const entry of entries) {
    const owner = projectMembership.get(sessionKey(entry.session));
    if (!validId(owner?.id)) return null;
    if (!groups.has(owner.id)) groups.set(owner.id, { ...owner, entries: [] });
    groups.get(owner.id).entries.push(entry);
  }
  return [...groups.values()];
}

const ROW_CALLBACKS = ['onResumeSession', 'onDeleteSession', 'onArchiveSession', 'onBranchSession', 'onUpdate'];

const GROUPING_OPTIONS = [['date', 'clock'], ['project', 'root-folder'], ['status', 'pulse'], ['profile', 'account']];
const validGrouping = value => GROUPING_OPTIONS.some(([id]) => id === value);

export function createPinnedPreferences(storage) {
  const remembered = new Map(), temporary = new Map();
  const validFolds = value => value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(open => typeof open === 'boolean');
  function slot(snapshot, kind) {
    const { source, viewScope } = snapshot;
    const known = validId(source?.connectionId) && (viewScope === 'all' || validId(viewScope?.profile));
    const parts = [source?.connectionId, viewScope, ...(kind === 'groups' ? [snapshot.mode] : [])];
    return { map: known ? remembered : temporary, key: known ? `${kind}:pinned:redesign:v1:${JSON.stringify(parts)}` : `${kind}:${kind === 'groups' ? snapshot.mode : ''}`, known };
  }
  function read(snapshot, kind, valid, fallback) {
    const { map, key, known } = slot(snapshot, kind);
    if (!map.has(key)) {
      let value;
      try { value = known ? storage?.get(key, fallback) : undefined; } catch { /* Keep mount-local preferences usable. */ }
      map.set(key, valid(value) ? value : fallback);
    }
    return map.get(key);
  }
  function write(snapshot, kind, value) {
    const { map, key, known } = slot(snapshot, kind);
    map.set(key, value);
    try { if (known) storage?.set(key, value); } catch { /* A denied save does not undo this selection. */ }
  }
  return {
    readMode: snapshot => read(snapshot, 'mode', validGrouping, 'project'),
    writeMode(snapshot, value) { if (!validGrouping(value)) return false; write(snapshot, 'mode', value); return true; },
    readGroups: snapshot => read(snapshot, 'groups', validFolds, {}),
    writeGroups(snapshot, value) { if (validFolds(value)) write(snapshot, 'groups', { ...value }); },
    invalidate() { temporary.clear(); }
  };
}

export function projectPinnedSnapshot(snapshot, selection) {
  try {
    if (!snapshot || !validGrouping(selection)) return null;
    const mode = selection === 'profile' ? 'gateway' : selection;
    const groups = groupPinnedEntries({ ...snapshot, mode });
    if (!groups?.length) return null;
    return { ...snapshot, mode, selection, groups };
  } catch { return null; }
}

const SIDEBAR = '.portal-sidebar[data-tour="sessions-sidebar"]';
const PINS = '[data-slot="pinned-section"]';
const PLUGIN_DOM = '[data-bsp-root], [data-bsp-contribution], [data-bsp-menu-owner]';
const NATIVE_ROW_MENU = '[role="menu"]:is([data-slot="dropdown-menu-content"], [data-slot="context-menu-content"])';
const LIVE_DOTS = new Set(['working', 'stalled', 'background', 'delegating', 'needs-input']);
const DOTS = new Set([...LIVE_DOTS, 'unread', 'idle', 'draft']);
const durableId = row => row._lineage_root_id ?? row.id;
const aliasesOf = row => new Set([row.id, durableId(row), ...(row._lineage_ids ?? [])].filter(validId));
const parentIdOf = row => row._reset_from?.trim() || row.is_internal_child || row.source === 'subagent'
  ? null : row._branched_from?.trim() || row.parent_session_id?.trim() || null;
const ownerKey = (connectionId, profile) => JSON.stringify([connectionId === 'local' ? null : connectionId, profile]);
const EMPTY_PROJECTS = Object.freeze({ projects: Object.freeze([]), sessionProject: Object.freeze({}) });

function interactable(element, ownModal = false) {
  if (!element?.isConnected || element.ownerDocument.visibilityState === 'hidden' || !element.getClientRects().length) return false;
  const body = element.ownerDocument.body;
  const modalLock = ownModal && body?.style.pointerEvents === 'none';
  for (let current = element; current; current = current.parentElement) {
    if (current.matches('[inert], [hidden], [data-route-covered="true"]')) return false;
    if (current.matches('[aria-hidden="true"]') && !(ownModal && current.matches('[data-aria-hidden="true"]'))) return false;
    const style = element.ownerDocument.defaultView.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden' || style.contentVisibility === 'hidden') return false;
    if (style.pointerEvents === 'none' && !(modalLock && (current === body || current.style?.pointerEvents !== 'none'))) return false;
  }
  return true;
}

// Walk the committed tree, not the host node's possibly stale React alternate. No function
// names, hook indexes relative to the component, DOM row counts, or private imports.
function* fiberPaths(root, spend) {
  const work = [{ fiber: root, parent: null }], visited = new Set();
  while (work.length) {
    spend();
    const path = work.pop(), { fiber, parent } = path;
    if (visited.has(fiber)) throw new Error('Fiber cycle');
    visited.add(fiber);
    yield path;
    if (parent && fiber.sibling) work.push({ fiber: fiber.sibling, parent });
    if (fiber.child) work.push({ fiber: fiber.child, parent: path });
  }
}
function pathFor(element, spend) {
  const key = only(Object.keys(element).filter(key => key.startsWith('__reactFiber$')));
  let root = key && element[key];
  while (root?.return) { spend(); root = root.return; }
  const current = root?.stateNode?.current;
  if (!current) return null;
  for (const path of fiberPaths(current, spend)) if (path.fiber.stateNode === element) return path;
  return null;
}

// A real Radix row menu masks the app behind it, including its own trigger. Keep the
// grouped row mounted only for such menus rendered by its committed subtree; a route
// cover, unrelated modal, or merely similar DOM elsewhere must still fall back.
function ownsRowMenu(container, spend) {
  if (!container?.ownerDocument.body?.querySelector(NATIVE_ROW_MENU)) return false;
  const groups = only([...container.querySelectorAll(`${PINS} [data-bsp-root="groups"]`)]);
  const root = groups && pathFor(groups, spend)?.fiber;
  if (!root) return false;
  for (const { fiber } of fiberPaths(root, spend)) {
    const node = fiber.stateNode;
    if (node?.isConnected && node.matches?.(NATIVE_ROW_MENU) && node.getClientRects().length) return true;
  }
  return false;
}

function visiblePortal(container) {
  if (interactable(container)) return true;
  let budget = 40000;
  try {
    return ownsRowMenu(container, () => { if (--budget < 0) throw new Error('Portal menu budget'); }) && interactable(container, true);
  } catch { return false; }
}
function hookState(fiber, spend) {
  const hooks = [];
  for (let hook = fiber.memoizedState; record(hook); hook = hook.next) { spend(); hooks.push(hook.memoizedState); }
  return hooks;
}
const isMemo = hook => Array.isArray(hook) && hook.length === 2 && Array.isArray(hook[1]);
function storeReads(hooks) {
  return hooks.flatMap((hook, i) => {
    // @nanostores/react useStore: ref, memoized subscribe, useSyncExternalStore.
    const store = isMemo(hook) && typeof hook[0] === 'function' && hook[1].length === 2 && hook[1][1] === undefined && hook[1][0];
    const value = hooks[i + 1];
    return typeof store?.get === 'function' && typeof store?.listen === 'function' && record(hooks[i - 1])
      && Object.hasOwn(hooks[i - 1], 'current')
      && (Object.is(hooks[i - 1].current, value) || Object.is(hooks[i - 1].current, store.get())) ? [{ store, value }] : [];
  });
}
function portalFrame(container, spend) {
  if (!container?.matches(SIDEBAR) || !container.isConnected) return null;
  const located = pathFor(container, spend);
  if (!located) return null;
  let portal = located.parent;
  while (portal && !(typeof portal.fiber.type === 'function' && typeof portal.fiber.memoizedProps?.onRetrySessions === 'function'
    && typeof portal.fiber.memoizedProps?.onNavigate === 'function' && typeof portal.fiber.memoizedProps?.onResumeSession === 'function')) {
    spend(); portal = portal.parent;
  }
  if (!portal) return null;
  const hooks = hookState(portal.fiber, spend), memos = hooks.filter(isMemo);
  const matchesAgents = props => Array.isArray(props?.allSessions) && Array.isArray(props.agents?.agents)
    && typeof props.agents.sessionsByAgent?.get === 'function' && typeof props.renderSessions === 'function';
  let outerList = null;
  for (const path of fiberPaths(located.fiber, spend)) {
    if (!matchesAgents(path.fiber.memoizedProps)) continue;
    // SimplifiedAgentList forwards the same props to its nested PortalAgentGroups in v1.
    // Allow that forwarding, but reject a second independent list or a changed projection.
    let ancestor = path.parent;
    while (ancestor && ancestor !== outerList) { spend(); ancestor = ancestor.parent; }
    if (!outerList) outerList = path;
    else if (!ancestor || path.fiber.memoizedProps.allSessions !== outerList.fiber.memoizedProps.allSessions
      || path.fiber.memoizedProps.agents !== outerList.fiber.memoizedProps.agents) return null;
  }
  const agentList = outerList?.fiber.memoizedProps;
  if (!agentList) return null;
  const all = agentList.allSessions, owner = agentList.agents.owner;
  // The exact `all` handed to the Agents list points back to useAgentSidebar's loaded-slice
  // memo. Require the connected dependency shapes before reading owner/registry/slices.
  const allMemo = only(memos.filter(([value, deps]) => value === all && deps.length === 1 && Array.isArray(deps[0])));
  const pools = allMemo && only(memos.filter(([value, deps]) => {
    // v1.0.8 inserts turnActivity (a Map only for activity sorting) before pinWrites.rows.
    if (value !== allMemo[1][0] || !Array.isArray(deps.at(-1))) return false;
    const activity = deps[10];
    const hasActivitySlot = deps.length === 12 && (activity === undefined || (setLike(activity) && typeof activity.get === 'function'));
    if (deps.length !== 11 && !hasActivitySlot) return false;
    return deps[5] === owner && deps.slice(6, 9).every(Array.isArray) && setLike(deps[9]);
  }))?.[1];
  if (!pools) return null;
  const paging = only(memos.filter(([value, deps]) => record(value) && setLike(value.maybe) && setLike(value.owners) && typeof value.unknown === 'boolean'
    && deps.length === 5 && deps[0] === pools[7] && validId(deps[1]) && record(deps[2]) && Array.isArray(deps[3])
    && deps[4] === portal.fiber.memoizedProps.onLoadMoreMessaging));
  const reads = storeReads(hooks);
  const scope = paging?.[1][1];
  const viewScope = scope === 'all' && reads.some(read => read.value === '__all__') ? 'all'
    : validId(scope) && scope !== 'all' && reads.some(read => read.value === scope) ? { profile: scope } : null;
  return { container, located: located.fiber, memos, reads, all, owner, viewScope, agentList,
    registry: pools[1], homePreview: pools[2], nonExplicitShelf: pools[3], projectCache: pools[4], carried: pools[0],
    slices: pools.slice(6, 9), removed: pools[9] };
}

function sidebarStoreReads({ reads, slices: [recents, messaging, cron], carried, removed, projectCache }) {
  // The same committed useAgentSidebar reads used by the loaded-slice memo. Read the
  // bound stores now: after native create/resume, the new row or an owner collision may
  // reach the SDK's write index before React commits its next sidebar render.
  const index = only(reads.flatMap(({ value }, i) => value === recents && typeof reads[i + 1]?.value === 'number'
    && record(reads[i + 2]?.value) && reads[i + 3]?.value === messaging && reads[i + 4]?.value === cron
    && reads[i + 5]?.value === removed && reads[i + 6]?.value === carried && reads[i + 7]?.value === projectCache ? [i] : []));
  return index === null ? null : reads.slice(index, index + 12);
}
function livePinStores(frame, reads = sidebarStoreReads(frame)) {
  if (!reads) return null;
  const stores = [0, 3, 4].map(offset => reads[offset].store);
  return new Set(stores).size === stores.length ? stores : null;
}

function nativePinnedBase(frame, projection) {
  return only(frame.memos.flatMap(([value, deps]) => {
    if (!Array.isArray(value) || (projection !== undefined && value !== projection) || deps[0] !== frame.all) return [];
    // v1.0.3 inserted hideMessaging before the five unchanged tail inputs.
    if (deps.length !== 8 && !(deps.length === 9 && typeof deps[3] === 'boolean')) return [];
    const [, ambient, dotStates] = deps;
    const [rank, pinValue, showArchived, status, unconfirmed] = deps.slice(-5);
    return (ambient == null || ambient === frame.owner) && record(dotStates) && Array.isArray(rank)
      && typeof pinValue === 'function' && typeof showArchived === 'boolean' && Array.isArray(status) && setLike(unconfirmed)
      ? [{ ambient, dotStates, rank, showArchived, unconfirmed }] : [];
  }));
}

function portalShelfReads(frame, reads = sidebarStoreReads(frame)) {
  // Always-mounted useAgentSidebar, not an Agent card's disclosure body. The
  // two shelf reads are also inputs of the exact allCandidates memo above.
  return reads?.[8]?.value === frame.nonExplicitShelf && record(frame.nonExplicitShelf)
    && reads[9]?.value === frame.homePreview && record(frame.homePreview) ? reads : null;
}
function readPinSlices(stores) {
  const slices = stores?.map(store => store.get());
  return slices?.every(Array.isArray) ? slices : null;
}
export function livePinSlices(frame) {
  return readPinSlices(livePinStores(frame));
}
function rowIdentity(row, ambient) {
  const connection_id = row.connection_id || ambient, profile = row.profile;
  if (!validId(connection_id) || !validId(profile) || !validId(durableId(row))) return null;
  return { connection_id, profile, id: durableId(row), last_active: row.last_active, started_at: row.started_at };
}
function branchIndex(rows, ambient, spend) {
  const byAlias = new Map();
  for (const row of rows) {
    spend();
    const session = rowIdentity(row, ambient);
    if (!session) continue;
    for (const id of aliasesOf(row)) {
      spend();
      const key = sessionKey({ ...session, id });
      byAlias.set(key, byAlias.has(key) && byAlias.get(key) !== row ? null : row);
    }
  }
  return (session, id) => byAlias.get(sessionKey({ ...session, id }));
}
function branchAncestors(entry, find, spend) {
  const seen = new Set([entry.row]);
  const parents = [];
  let row = entry.row;
  for (let id = parentIdOf(row); id; id = parentIdOf(row)) {
    spend();
    row = find(entry.session, id);
    if (row === null || seen.has(row)) return null;
    if (!row) return { parents, missing: true };
    seen.add(row); parents.push(row);
  }
  return { parents, missing: false };
}

// v1's owner model is authoritative even when Pinned is excluded from the Agents
// rendering projection. Replay portal-project-folder-match.ts against its registered
// roots (not titles, DOM previews, path prefixes, or a partial page). The host's
// deepest segment match wins; cwd and inventory order break ties.
function nativeFolderSegments(value) {
  const path = value?.trim() ?? '';
  const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\') || path.startsWith('//');
  return path.split(/[/\\]/).filter(Boolean).map(segment => {
    const normalized = segment.normalize('NFC');
    return windows ? normalized.replace(/[^\u0131]+/g, chunk => chunk.toLowerCase().toUpperCase().toLowerCase()).normalize('NFC') : normalized;
  });
}
function folderRoots(projects, spend) {
  const roots = [];
  for (const [id, project] of projects) {
    spend();
    if ((project.folders != null && !Array.isArray(project.folders)) || (project.path != null && typeof project.path !== 'string')) return null;
    for (const folder of project.folders?.length ? project.folders : project.path ? [project.path] : []) {
      spend();
      if (typeof folder !== 'string') return null;
      const segments = nativeFolderSegments(folder);
      if (segments.length) roots.push({ id, segments });
    }
  }
  return roots;
}
function folderProjectForRow(roots, { cwd, git_repo_root }, spend) {
  if (!roots) return undefined;
  let winner = null, depth = 0;
  for (const path of [cwd, git_repo_root]) {
    if (path != null && typeof path !== 'string') return undefined;
    const target = nativeFolderSegments(path);
    for (const { id, segments } of roots) {
      spend();
      if (segments.length > depth && segments.length <= target.length && segments.every((part, i) => part === target[i])) {
        winner = id; depth = segments.length;
      }
    }
  }
  return winner;
}
export function resolvePinnedProjects(entries, { inventory, support, optimistic, cache, homePreview, emptyOwners }, spend = () => {}) {
  if (![inventory, support, optimistic, cache].every(record)) return null;
  const result = new Map(), perOwner = new Map();
  for (const { row, session, lineage } of entries) {
    spend();
    const key = ownerKey(session.connection_id, session.profile);
    const explicitBackend = support[key];
    // The native store elides empty inventories. No owner capability yet, or
    // pages present without the inventory describing them, are not proof of Home.
    if (typeof explicitBackend !== 'boolean') return null;
    if (!perOwner.has(key)) {
      const model = Object.hasOwn(inventory, key) ? inventory[key] : EMPTY_PROJECTS;
      if (!Array.isArray(model?.projects) || !record(model.sessionProject)) return null;
      if (model === EMPTY_PROJECTS && Object.keys(cache).some(entry => entry.startsWith(`${key}::`))) return null;
      const projects = new Map();
      for (const project of model.projects) {
        spend();
        if (!validId(project?.id)) return null;
        if (project.archived) continue;
        if (projects.has(project.id)) return null;
        projects.set(project.id, project);
      }
      perOwner.set(key, { model, projects, roots: folderRoots(projects, spend) });
    }
    const { model, projects, roots } = perOwner.get(key);
    // '' explicitly detached; null verifiably unassigned (may inherit);
    // undefined is insufficient/conflicting evidence, not a Home assignment.
    const membership = candidate => {
      spend();
      const aliases = aliasesOf(candidate);
      const overrides = [...aliases].map(id => optimistic[`${key}\0${id}`]).filter(value => value !== undefined);
      if (overrides.length) {
        if (new Set(overrides).size !== 1) return undefined;
        const [target] = overrides;
        if (target === '' || projects.has(target)) return target;
        if (target !== null) return undefined;
        // A native optimistic null resets explicit filing to automatic matching.
      } else {
        if (candidate.project_id === '' || projects.has(candidate.project_id)) return candidate.project_id;
        const local = new Set([...aliases].map(id => Object.hasOwn(model.sessionProject, id) ? model.sessionProject[id] : undefined)
          .filter(id => (id === '' && !explicitBackend) || (projects.has(id) && (!explicitBackend || !projects.get(id).backend))));
        if (local.size) return local.size === 1 ? [...local][0] : undefined;
      }
      if (model === EMPTY_PROJECTS) {
        // An absent inventory is not an empty tree. The native Home preview
        // can prove an individual row, and a complete same-owner tree can
        // prove there are no explicit projects (including for unloaded previews).
        if (candidate.project_id != null) return undefined;
        if (emptyOwners?.has(key)) return null;
        const preview = homePreview?.[key];
        return candidate.project_id === null && Array.isArray(preview) && preview.some(witness => {
          spend();
          return witness?.project_id === null && (witness.connection_id || 'local') === session.connection_id
            && witness.profile === session.profile && aliases.has(witness.id);
        }) ? null : undefined;
      }
      const folder = folderProjectForRow(roots, candidate, spend);
      if (folder !== null) return folder;
      let backendId = null;
      for (const [id, project] of projects) {
        spend();
        if (!project.backend) continue;
        const page = cache[`${key}::${id}`];
        if (page?.loading || page?.failed || !Array.isArray(page?.sessionIds)) return undefined;
        if (page.sessionIds.some(member => { spend(); return aliases.has(member); })) {
          if (backendId) return undefined;
          backendId = id;
        } else if (page.hasMore !== false) return undefined;
      }
      return backendId;
    };
    let projectId = membership(row);
    if (projectId === null && row.project_id !== '') {
      const parent = lineage?.parents?.[0];
      if (parent) projectId = membership(parent);
      else if (lineage?.missing) return null;
    }
    if (projectId === undefined) return null;
    const project = projects.get(projectId);
    const id = JSON.stringify([session.connection_id, session.profile, projectId ?? '']);
    result.set(sessionKey(session), project ? { id, label: project.name, color: project.color, icon: project.icon } : { id, isNoProject: true });
  }
  return result;
}
function readProjectInputs(frame, props, emptyOwners, spend) {
  // In PortalSidebar the project reads end in the same cache also consumed in the
  // loaded-slice memo. Anchor the five reads between that cache and pinnedAgentLabel.
  const indices = frame.reads.flatMap((read, i) => read.value === frame.projectCache ? [i] : []);
  const end = indices.at(-1);
  if (indices.length !== 2 || frame.reads[indices[0]].store !== frame.reads[end].store || end < 4) return null;
  if (!only(frame.memos.filter(([value, deps]) => value === props.agentLabel && deps.length === 1 && deps[0] === frame.agentList.agents))) return null;
  const projectReads = frame.reads.slice(end - 4, end + 1);
  const [inventory, support, optimistic, expanded, cache] = projectReads.map(read => read.value);
  if (![inventory, support, optimistic, expanded, cache].every(record) || !Object.values(support).every(value => typeof value === 'boolean')) return null;
  for (const [key, model] of Object.entries(inventory)) {
    spend();
    if (!Array.isArray(model?.projects) || !record(model.sessionProject) || !model.projects.every(project => {
      spend(); return validId(project?.id) && typeof project.name === 'string' && typeof project.createdAt === 'number';
    })) return null;
    const pair = JSON.parse(key);
    if (!Array.isArray(pair) || pair.length !== 2 || (pair[0] !== null && !validId(pair[0])) || !validId(pair[1])) return null;
  }
  const homePreview = portalShelfReads(frame)?.[9].value;
  return { inventory, support, optimistic, cache, homePreview, emptyOwners };
}

export function readPortalPinnedSnapshot(container, source, budget = 40000, emptyOwners) {
  try {
    if (!knownSource(source) || !container || container.querySelector('.portal-sidebar-search-row')) return null;
    const spend = () => { if (--budget < 0) throw new Error('Portal snapshot budget'); };
    const ownModal = !interactable(container) && ownsRowMenu(container, spend);
    if (!interactable(container, ownModal)) return null;
    const frame = portalFrame(container, spend);
    if (!frame || frame.owner !== source.connectionId) return null;
    const element = only([...container.querySelectorAll(PINS)]);
    if (!element?.matches('.portal-sidebar-sections > section[data-open="true"][data-session-pin-drop]')
      || !interactable(element, ownModal)) return null;
    const header = element.querySelector(':scope > [data-slot="sidebar-section-label"]');
    const list = only([...element.querySelectorAll('.portal-session-list')].filter(node => !node.closest(PLUGIN_DOM)));
    if (!header || !list) return null;
    const listPath = pathFor(list, spend);
    const listFiber = listPath?.parent?.fiber;
    const props = listFiber?.memoizedProps;
    if (typeof listFiber?.type !== 'function' || props?.showAgent !== true || props.searching !== false
      || props.contextSessions !== frame.all || !Array.isArray(props.sessions) || !props.sessions.length
      || !setLike(props.pinnedIds) || !setLike(props.ambiguousIds) || !ROW_CALLBACKS.every(key => typeof props[key] === 'function')) return null;
    const pinMemo = only(frame.memos.filter(([value, deps]) => value === props.pinnedIds && deps.length === 1 && Array.isArray(deps[0])));
    const pinBase = pinMemo && nativePinnedBase(frame, pinMemo[1][0]);
    if (!pinBase || pinBase.showArchived) return null;
    const { ambient, dotStates } = pinBase;
    const find = branchIndex(frame.all, ambient, spend);
    const nativeRows = new Set(frame.all), entries = [], keys = new Set();
    for (const row of props.sessions) {
      spend();
      if (!row || !nativeRows.has(row) || row.provisional || row.archived || row.hidden || row.is_internal_child || row.source === 'subagent'
        || !validId(row.id) || !props.pinnedIds.has(nativeRowKey(row))) return null;
      const session = rowIdentity(row, ambient);
      if (!session) return null;
      const key = sessionKey(session);
      if (keys.has(key)) return null;
      keys.add(key); entries.push({ row, session, key });
    }
    for (const entry of entries) {
      entry.lineage = branchAncestors(entry, find, spend);
      if (!entry.lineage) return null;
      for (const parent of entry.lineage.parents) {
        const parentKey = sessionKey(rowIdentity(parent, ambient));
        if (keys.has(parentKey)) entry.clusterKey = parentKey;
      }
    }
    const dotValues = entries.map(({ row }) => dotStates?.[row.id] ?? 'idle');
    const working = record(dotStates) && dotValues.every(state => DOTS.has(state))
      && !entries.some(({ row }) => props.ambiguousIds.has(row.id))
      ? new Set(entries.filter((_, i) => LIVE_DOTS.has(dotValues[i])).map(entry => entry.key)) : null;
    const projectInputs = readProjectInputs(frame, props, emptyOwners, spend);
    const projectMembership = projectInputs ? resolvePinnedProjects(entries, projectInputs, spend) : null;
    const labels = frame.agentList.agents.agents;
    const nativeFocus = pathFor(element.parentElement, spend)?.fiber.memoizedProps?.onKeyDown;
    if (typeof nativeFocus !== 'function') return null;
    return { container, element, list, header, label: element.getAttribute('aria-label'), type: listFiber.type,
      props, entries, keys, working, projectMembership, viewScope: frame.viewScope, source, labels,
      registry: frame.registry, nativeFocus };
  } catch { return null; }
}

const PANEL_CSS = `
[data-bsp-root="groups"]{flex:none;min-width:0;color:var(--ui-text-primary)}
[hidden][data-bsp-root],[hidden][data-bsp-native-hidden]{display:none!important}
[data-bsp-root="filter"]{display:flex;align-items:center;margin-inline-start:auto;-webkit-app-region:no-drag}
[data-bsp-root="filter"] .bsp-filter{flex:none;opacity:.65}
[data-bsp-root] .bsp-filter:hover,[data-bsp-root] .bsp-filter[data-state=open]{opacity:1}
[data-bsp-root] .bsp-filter[data-state=open]{background:var(--ui-control-active-background);color:var(--ui-text-primary)}
[data-bsp-menu-owner]{-webkit-app-region:no-drag}
[data-bsp-menu-owner] .bsp-menu-item{display:flex;align-items:center;gap:.5rem;width:100%;border:0;border-radius:.375rem;padding:.25rem .5rem;background:transparent;color:var(--ui-text-primary);font:inherit;font-size:.75rem;text-align:left;white-space:nowrap;cursor:pointer;outline:none;user-select:none}
[data-bsp-menu-owner] .bsp-menu-item:hover,[data-bsp-menu-owner] .bsp-menu-item:focus,[data-bsp-menu-owner] .bsp-menu-item[data-state=open]{background:var(--ui-control-active-background);color:var(--foreground)}
[data-bsp-menu-owner] .bsp-menu-current{display:flex;align-items:center;gap:.25rem;margin-left:auto;padding-left:1rem;color:var(--ui-text-tertiary)}
[data-bsp-menu-owner] .bsp-menu-glyph{display:flex;flex:none;color:var(--ui-text-tertiary)}
[data-bsp-menu-owner] .bsp-menu-check{display:flex;align-items:center;margin-left:auto;padding-left:.5rem}
[data-bsp-root] .bsp-group-head{display:flex;align-items:center;gap:.375rem;width:100%;min-height:1.625rem;padding:.125rem .5rem;border:0;background:transparent;color:var(--ui-text-secondary);font:inherit;font-size:.8125rem;text-align:left;cursor:pointer}
[data-bsp-root] .bsp-group-head:hover{background:var(--ui-control-hover-background)}
[data-bsp-root] .bsp-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;line-height:1.35}
[data-bsp-root] .bsp-count{font-size:.625rem;color:var(--ui-text-tertiary)}
[data-bsp-root] .bsp-divider{display:flex;align-items:center;gap:.5rem;width:100%;border:0;background:transparent;padding:.5rem .5rem .125rem;color:var(--ui-text-quaternary);font:inherit;font-size:.64rem;font-weight:600;letter-spacing:.12em;text-align:left;cursor:pointer}
[data-bsp-root] .bsp-rule{flex:1;height:1px;background:var(--ui-stroke-tertiary)}
[data-bsp-root] .bsp-nest{padding:0 0 .25rem .5rem}
[data-bsp-root] .bsp-gateway-nest{margin-left:.75rem;padding-left:.25rem;border-left:1px solid var(--border)}
`;

class PinnedBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError(); }
  render() { return this.state.failed ? null : this.props.children; }
}

function PinnedGroups({ snapshot, control }) {
  const { t } = useI18n(), copy = t.sidebar;
  const [preferences, setPreferences] = useState(() => control.preferences.readGroups(snapshot));
  const valueOf = (key, fallback) => Object.hasOwn(preferences, key) ? preferences[key] : fallback;
  const toggle = (key, fallback) => {
    if (!control.valid(snapshot)) return;
    const previous = control.preferences.readGroups(snapshot);
    const next = { ...previous, [key]: !(Object.hasOwn(previous, key) ? previous[key] : fallback) };
    control.preferences.writeGroups(snapshot, next); setPreferences(next);
  };
  function leaf(entries) {
    if (!entries.length) return null;
    const invoke = (name, row, call) => {
      const key = entries.find(entry => entry.row === row)?.key;
      const current = key && control.current(snapshot);
      const target = current?.entries.find(entry => entry.key === key)?.row;
      if (!target) return;
      // The original row component gates an open by owner, not bare id. Keep
      // its decision across the clone; ambiguous mutations remain disabled.
      if (name === 'onResumeSession' ? target.id !== row.id : current.props.ambiguousIds.has(target.id)) return;
      return call(current.props[name], target);
    };
    const nativeActions = {
      onResumeSession: (id, row) => row?.id === id && invoke('onResumeSession', row, (fn, current) => fn(current.id, current)),
      onArchiveSession: (id, row) => row?.id === id && invoke('onArchiveSession', row, (fn, current) => fn(current.id, current)),
      onDeleteSession: (id, row) => row?.id === id && invoke('onDeleteSession', row, (fn, current) => fn(current.id, current)),
      onBranchSession: (id, profile, row) => row?.id === id && row.profile === profile
        && invoke('onBranchSession', row, (fn, current) => fn(current.id, current.profile, current)),
      onUpdate: (row, field, value) => ['pinned', 'unread'].includes(field) && typeof value === 'boolean'
        && invoke('onUpdate', row, (fn, current) => fn(current, field, value))
    };
    // Drop-carry still belongs to StoredSessionRow. Disable only this list's reorder sensor.
    return h(snapshot.type, { ...snapshot.props, ...nativeActions, key: 'rows', sessions: entries.map(entry => entry.row), cap: undefined, onReorder: undefined });
  }
  function group(group, nested = false) {

    const openKey = `open:${group.id}`, open = valueOf(openKey, true);
    const divider = snapshot.mode === 'date' || snapshot.mode === 'status';
    let label = group.isNoProject ? (copy.projects.home ?? 'Home') : group.label;
    if (snapshot.mode === 'status') label = copy.statusDivider[group.id === 'status:working' ? 'working' : 'done'];
    if (snapshot.mode === 'date' && group.bucket) {
      label = group.bucket.kind === 'month' || group.bucket.kind === 'monthYear'
        ? new Intl.DateTimeFormat(undefined, { month: 'long', ...(group.bucket.kind === 'monthYear' ? { year: 'numeric' } : {}) }).format(group.bucket.at)
        : copy.dateDivider[group.bucket.kind];
    }
    if (snapshot.mode === 'gateway') label = group.children
      ? snapshot.registry?.connections?.find(connection => connection.id === group.connectionId)?.label
        || snapshot.labels?.find(agent => agent.connectionId === group.connectionId)?.gateway || group.connectionId
      : group.profile;
    const unlabelled = snapshot.mode === 'date' && group.unlabelled;
    const showAll = valueOf(`all:${group.id}`, false), limited = snapshot.mode === 'project' && !showAll;
    const visible = limited ? group.entries.slice(0, 3) : group.entries;
    const header = unlabelled ? null : h('button', {
      type: 'button', className: divider ? 'bsp-divider' : 'bsp-group-head', 'aria-expanded': open,
      'data-bsp-toggle': group.id, onClick: () => toggle(openKey, true)
    }, !divider && h(SidebarRowLead, null, group.profile
      ? h('span', null, group.profile.slice(0, 1).toUpperCase())
      : h(Codicon, { name: group.children ? 'remote' : group.icon || (group.isNoProject ? 'home' : 'folder'), size: '0.875rem', style: { color: group.color || undefined } })),
    h('span', { className: 'bsp-label' }, label), divider && h('span', { className: 'bsp-rule', 'aria-hidden': true }),
    !divider && h('span', { className: 'bsp-count' }, group.children ? group.children.reduce((sum, child) => sum + child.entries.length, 0) : group.entries.length), h(DisclosureCaret, { open }));
    return h('div', { key: group.id, 'data-bsp-group': group.id }, header,
      (unlabelled || open) && h('div', { className: group.children ? 'bsp-gateway-nest' : !divider && !nested ? 'bsp-nest' : undefined },
        group.children ? group.children.map(child => groupRenderer(child)) : leaf(visible),
        snapshot.mode === 'project' && group.entries.length > 3 && h(Button, {
          size: 'sm', variant: 'ghost', 'data-bsp-show-all': group.id, 'aria-expanded': showAll, onClick: () => toggle(`all:${group.id}`, false)
        }, showAll ? (t.simplifiedAgents?.showFewerChats ?? 'Show less') : (copy.projects.showAll?.(group.entries.length) ?? `显示全部 ${group.entries.length}`))));
  }
  const groupRenderer = value => group(value, true);
  return h('div', null, snapshot.groups.map(value => group(value)));
}

export function restorePinnedMenuFocus(target, active, expectedSource, currentSource) {
  if (!active || !sameSource(expectedSource, currentSource) || !interactable(target)) return false;
  target.focus({ preventScroll: true });
  return true;
}

function PinnedMenu({ snapshot, control }) {
  const { t } = useI18n(), copy = t.sidebar.filter;
  const [open, setOpen] = useState(false), [sub, setSub] = useState(false);
  const trigger = useRef(null), returnFocus = useRef(false), parent = useRef(null), items = useRef([]);
  const keyboard = useRef(false), owner = useRef(null), live = useRef(false);
  const label = `${snapshot.label ?? t.sidebar.pinned}${copy.filters}`;
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  if (owner.current === null) owner.current = `bsp-menu-${Math.random().toString(36).slice(2)}`;
  const labels = { date: copy.updated, project: copy.project, status: copy.status, profile: t.sidebar.gatewayGroups.grouping };
  const internal = event => { if (event.target?.closest?.(`[data-bsp-menu-owner="${owner.current}"]`)) event.preventDefault(); };
  const focus = button => restorePinnedMenuFocus(button, live.current, snapshot.source, readSource());
  const closeSub = () => { setSub(false); focus(parent.current); };
  const enterSub = fromKeyboard => {
    if (!live.current || !control.valid(snapshot)) return;
    keyboard.current = fromKeyboard; setSub(true);
    if (fromKeyboard) items.current[GROUPING_OPTIONS.findIndex(([id]) => id === snapshot.selection)]?.focus();
  };
  const choose = value => live.current && control.chooseMode(snapshot, value);
  function navigate(event, index) {
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.current.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : items.current.length - 1)) % items.current.length;
      items.current[next]?.focus();
    } else if (event.key === 'ArrowLeft' || event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSub(); }
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); choose(GROUPING_OPTIONS[index][0]); }
  }
  const choices = GROUPING_OPTIONS.map(([value, icon], index) => h('button', {
    key: value, ref: node => { items.current[index] = node; }, type: 'button', role: 'menuitemradio', className: 'bsp-menu-item',
    'data-bsp-mode': value, 'aria-checked': snapshot.selection === value, tabIndex: snapshot.selection === value ? 0 : -1,
    onKeyDown: event => navigate(event, index), onPointerMove: event => { if (event.pointerType !== 'touch') event.currentTarget.focus({ preventScroll: true }); },
    onClick: () => choose(value)
  }, h('span', { className: 'bsp-menu-glyph', 'aria-hidden': true }, h(Codicon, { name: icon, size: '0.8125rem' })), labels[value],
  snapshot.selection === value && h('span', { className: 'bsp-menu-check', 'aria-hidden': true }, h(Codicon, { name: 'check', size: '0.75rem' }))));
  const submenu = h(PopoverContent, {
    variant: 'menu', side: 'right', align: 'start', className: 'min-w-32', role: 'menu', 'aria-label': copy.grouping,
    'data-bsp-menu-owner': owner.current, 'data-bsp-menu': 'grouping', onInteractOutside: internal,
    onOpenAutoFocus: event => { event.preventDefault(); if (keyboard.current) items.current[GROUPING_OPTIONS.findIndex(([id]) => id === snapshot.selection)]?.focus(); },
    onEscapeKeyDown: event => { event.preventDefault(); closeSub(); }, onCloseAutoFocus: event => event.preventDefault(),
    onKeyDown: event => { if (event.key === 'Tab') event.preventDefault(); }
  }, choices);
  const subtrigger = h(PopoverTrigger, { asChild: true }, h('button', {
    ref: parent, type: 'button', role: 'menuitem', className: 'bsp-menu-item', 'data-bsp-subtrigger': true, 'aria-haspopup': 'menu',
    onClick: event => { event.preventDefault(); enterSub(false); }, onPointerMove: event => { if (event.pointerType !== 'touch') enterSub(false); },
    onKeyDown: event => { if (['ArrowRight', 'ArrowDown', 'Enter', ' '].includes(event.key)) { event.preventDefault(); enterSub(true); } }
  }, copy.grouping, h('span', { className: 'bsp-menu-current' }, h('span', { 'data-bsp-current': true }, labels[snapshot.selection]), h(Codicon, { name: 'chevron-right', size: '1rem' }))));
  return h(Popover, { open, onOpenChange: value => {
    if (!value || (live.current && control.valid(snapshot))) {
      setOpen(value);
      if (value) returnFocus.current = false;
      else setSub(false);
    }
  } },
    h(PopoverTrigger, { asChild: true }, h(Button, { ref: trigger, type: 'button', size: 'icon-xs', variant: 'ghost', className: 'bsp-filter', 'data-bsp-filter': true, 'aria-label': label, 'aria-haspopup': 'menu' }, h(Codicon, { name: 'list-filter', size: '0.75rem' }))),
    h(PopoverContent, {
      variant: 'menu', align: 'start', className: 'min-w-52', role: 'menu', 'aria-label': label,
      'data-bsp-menu-owner': owner.current, 'data-bsp-menu': 'root', onInteractOutside: internal,
      onOpenAutoFocus: event => { event.preventDefault(); parent.current?.focus(); },
      onEscapeKeyDown: event => { event.preventDefault(); returnFocus.current = true; setSub(false); setOpen(false); },
      onCloseAutoFocus: event => {
        if (returnFocus.current) {
          // Selection/activity can change while the menu closes. Returning focus needs a
          // live visible trigger, not the older projection required for a row mutation.
          event.preventDefault(); returnFocus.current = false; focus(trigger.current);
        } else if (!live.current || !control.valid(snapshot)) event.preventDefault();
      },
      onKeyDown: event => { if (event.key === 'Tab') event.preventDefault(); }
    }, h(Popover, { open: sub, onOpenChange: value => { if (!value || (live.current && control.valid(snapshot))) setSub(value); } }, subtrigger, submenu)));
}

function snapshotSignature(snapshot) {
  const shape = group => [group.id, group.label, group.icon, group.color, group.bucket, group.entries?.map(entry => entry.key), group.children?.map(shape)];
  return JSON.stringify([snapshot.viewScope, snapshot.selection, snapshot.groups.map(shape),
    snapshot.labels?.map(agent => [agent.connectionId, agent.gateway]), snapshot.registry?.connections?.map(item => [item.id, item.label])]);
}

export function forwardPinnedRowFocus(event, root, section, nativeFocus) {
  const scope = section?.parentElement;
  if (event.defaultPrevented || !root || !section?.contains(root) || !root.contains(event.target)
    || !scope?.matches('.portal-sidebar-sections') || typeof nativeFocus !== 'function') return;
  // The clone is nested in the native scroller. React still dispatches through
  // the contribution, so give the handler its original full-sidebar scan root.
  nativeFocus({ key: event.key, target: event.target, currentTarget: scope, preventDefault: () => event.preventDefault() });
}

function createPortalPinnedView(storage, projectTrees) {
  const preferences = createPinnedPreferences(storage);
  const controls = new Set();
  function View() {
    const [snapshot, setSnapshot] = useState(null);
    const home = useRef(null), filter = useRef(null), groups = useRef(null), controlRef = useRef(null);
    useLayoutEffect(() => {
      let active = true, epoch = 0, frame = null, timer = null, failedSection = null, last = null, mounted = null;
      const unsubscribe = [];
      function restore() {
        const previous = mounted;
        mounted = null;
        if (previous?.list.hasAttribute('data-bsp-native-hidden')) {
          previous.list.hidden = false;
          previous.list.removeAttribute('data-bsp-native-hidden');
        }
        for (const node of [filter.current, groups.current]) {
          if (!node) continue;
          node.hidden = true;
          if (home.current && node.parentNode !== home.current) home.current.append(node);
        }
      }
      function read(container) {
        const raw = readPortalPinnedSnapshot(container, readSource(), undefined, projectTrees.emptyOwners());
        return raw && raw.element !== failedSection ? projectPinnedSnapshot(raw, preferences.readMode(raw)) : null;
      }
      function refresh() {
        if (!active) return;
        const container = only([...document.querySelectorAll(SIDEBAR)].filter(visiblePortal));
        const shouldWatch = container?.querySelector(`${PINS}[data-open="true"]`);
        if (!shouldWatch && timer !== null) { window.clearInterval(timer); timer = null; }
        if (shouldWatch && timer === null) timer = window.setInterval(refresh, 1000);
        const next = container && read(container);
        if (!next || (mounted && (mounted.list !== next.list || mounted.header !== next.header))) restore();
        if (!next) {
          if (last) { last = null; setSnapshot(null); }
          return;
        }
        next.sourceEpoch = epoch;
        next.signature = snapshotSignature(next);
        if (last?.list === next.list && last.props === next.props && last.signature === next.signature) return;
        last = next; setSnapshot(next);
      }
      function schedule() {
        if (!active || frame !== null) return;
        frame = window.requestAnimationFrame(() => { frame = null; refresh(); });
      }
      const control = {
        preferences,
        current(expected) {
          if (!active || expected.sourceEpoch !== epoch || !sameSource(readSource(), expected.source)) return null;
          const current = read(expected.container);
          if (!current || current.list !== expected.list || current.header !== expected.header || current.selection !== expected.selection
            || JSON.stringify(current.viewScope) !== JSON.stringify(expected.viewScope) || current.keys.size !== expected.keys.size) { schedule(); return null; }
          const byKey = new Map(current.entries.map(({ key, row }) => [key, row.id]));
          if (expected.entries.some(({ key, row }) => byKey.get(key) !== row.id
            || expected.props.ambiguousIds.has(row.id) !== current.props.ambiguousIds.has(row.id))) { schedule(); return null; }
          return current;
        },
        valid: expected => Boolean(control.current(expected)),
        chooseMode(expected, value) {
          if (!validGrouping(value) || !control.current(expected)) return false;
          preferences.writeMode(expected, value); refresh(); return true;
        },
        mount(expected) {
          if (!control.current(expected) || !groups.current?.firstElementChild || !filter.current?.firstElementChild) return;
          try {
            expected.header.append(filter.current);
            expected.list.after(groups.current);
            groups.current.hidden = filter.current.hidden = false;
            mounted = expected;
            expected.list.setAttribute('data-bsp-native-hidden', '');
            expected.list.hidden = true;
          } catch { restore(); }
          return restore;
        },
        fail(expected) {
          failedSection = expected.element;
          restore(); last = null; setSnapshot(null);
          warn('分组适配不可用，已恢复原生已置顶列表。');
        },
        stop(reset = false) {
          if (!active) return;
          active = false; controls.delete(control); preferences.invalidate();
          observer.disconnect(); document.removeEventListener('visibilitychange', refresh); window.removeEventListener('resize', schedule);
          if (timer !== null) window.clearInterval(timer);
          if (frame !== null) window.cancelAnimationFrame(frame);
          for (const stop of unsubscribe) { try { stop(); } catch { /* Continue cleanup. */ } }
          restore();
          if (reset) setSnapshot(null);
        }
      };
      const observer = new window.MutationObserver(records => {
        const touchesSidebar = node => node.nodeType === 1 && !node.closest(PLUGIN_DOM)
          && (node.matches(SIDEBAR) || node.querySelector(SIDEBAR));
        if (records.some(({ target, type, addedNodes, removedNodes, attributeName }) => {
          if (target.closest?.(PLUGIN_DOM) || (target.hasAttribute?.('data-bsp-native-hidden') && attributeName === 'hidden')) return false;
          if (type === 'childList' && [...addedNodes, ...removedNodes].every(node => node.nodeType === 1 && node.hasAttribute('data-bsp-root'))) return false;
          return target.closest?.(SIDEBAR) || (type === 'attributes' && touchesSidebar(target))
            || [...addedNodes, ...removedNodes].some(touchesSidebar);
        })) schedule();
      });
      controlRef.current = control; controls.add(control);
      try {
        observer.observe(document.body, { subtree: true, childList: true, attributes: true,
          attributeFilter: ['data-working', 'data-open', 'class', 'style', 'hidden', 'inert', 'aria-hidden', 'data-route-covered'] });
        for (const key of sourceNames) unsubscribe.push(host.state[key].listen(() => {
          epoch += 1; last = null; failedSection = null; preferences.invalidate();
          restore(); setSnapshot(null); schedule();
        }));
        unsubscribe.push(projectTrees.listen(schedule));
        document.addEventListener('visibilitychange', refresh); window.addEventListener('resize', schedule);
        refresh();
      } catch { control.stop(true); }
      return () => control.stop();
    }, []);
    useLayoutEffect(() => snapshot ? controlRef.current?.mount(snapshot) : undefined, [snapshot?.list, snapshot?.header, snapshot?.sourceEpoch]);
    const guard = event => {
      if (snapshot && !controlRef.current?.valid(snapshot)) { event.preventDefault(); event.stopPropagation(); }
    };
    const common = { hidden: !snapshot, onClickCapture: guard, onPointerDownCapture: guard, onContextMenuCapture: guard, onKeyDownCapture: guard };
    const control = controlRef.current;
    const scopeKey = snapshot && JSON.stringify([snapshot.sourceEpoch, snapshot.source.connectionId, snapshot.viewScope]);
    return h('span', { ref: home, style: { display: 'contents' }, 'data-bsp-contribution': true }, h('style', null, PANEL_CSS),
      h('div', { ...common, ref: filter, 'data-bsp-root': 'filter' }, snapshot && h(PinnedBoundary, {
        key: scopeKey, onError: () => control.fail(snapshot)
      }, h(PinnedMenu, { snapshot, control }))),
      h('div', { ...common, ref: groups, 'data-bsp-root': 'groups', 'data-bsp-selection': snapshot?.selection,
        onKeyDown: event => forwardPinnedRowFocus(event, groups.current, snapshot?.element, snapshot?.nativeFocus) },
        snapshot && h(PinnedBoundary, { key: scopeKey, onError: () => control.fail(snapshot) },
          h(PinnedGroups, { key: snapshot.mode, snapshot, control }))));
  }
  return { View, dispose() { for (const control of [...controls]) control.stop(true); } };
}

function warn(message) {
  try {
    host.notify?.({ kind: 'warning', message: `更好的会话面板：${message}` });
  } catch {
    // A plugin notice must never interfere with a native send.
  }
}

const OUTBOX = 'hermes:composer-outbox:v1:';
const DRAFT_RETRY = 'hermes:composer-draft-retry:v1:';
const FRESH_DRAFT = /^__new__(?::[\w-]+)?$/;
const COMPOSER = 'form[data-slot="composer-root"][data-portal-composer]:not([data-popped-out])';
const EDITOR = '[contenteditable="true"]';
const SEND_BUTTON = '.portal-composer-send[type="submit"]';
const COMPOSER_TIMEOUT_MS = 1_800_000;
const SUBMIT_FIELDS = new Set(['session_id', 'text', 'submission_id', 'attachments', 'title_preview', 'profile', 'display_kind']);

function outboxKeys(storage) {
  const result = new Map();
  const length = storage.length;
  if (!Number.isInteger(length) || length > 20000) return null;
  for (let i = 0; i < length; i += 1) {
    const key = storage.key(i);
    if (key?.startsWith(DRAFT_RETRY)) result.set(key, null);
    else if (key?.startsWith(OUTBOX)) {
      const pair = JSON.parse(key.slice(OUTBOX.length));
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(validId)) return null;
      result.set(key, pair);
    }
  }
  return length === storage.length ? result : null;
}

// v1 journals a native gesture synchronously, before invoking the middleware chain. Inspect
// key metadata only; never read journal contents, retain the draft, or use a time window to
// associate an arbitrary gateway request with a send. The captured new ID must match on wire.
export function createComposerOrigin(doc, getFocus, getScope, prepareGesture) {
  let armed = null, timer = null;
  const window = doc.defaultView;
  function clear() { if (timer !== null) window.clearTimeout(timer); timer = null; armed = null; }
  function arm(event) {
    clear();
    try {
      if (!event.isTrusted || event.defaultPrevented || event.isComposing) return;
      const gestureAt = Date.now();
      const keyboard = event.type === 'keydown';
      const composer = event.target?.closest?.(COMPOSER);
      const editor = keyboard ? event.target?.closest?.(EDITOR) : composer?.querySelector(EDITOR);
      if (!interactable(composer) || !editor || !composer.contains(editor)) return;
      const sendButton = !keyboard && event.target?.closest?.(SEND_BUTTON);
      // A script may generate a trusted SubmitEvent via requestSubmit(). Bind to the
      // preceding trusted activation of the real Send button instead.
      if (keyboard ? event.key !== 'Enter' || event.repeat || event.shiftKey || event.altKey
        : !sendButton || sendButton.disabled || !composer.contains(sendButton)) return;
      // Slash actions can arrive at the gateway with ordinary-looking parameters after rewrite.
      if (editor.textContent?.trimStart().startsWith('/')) return;
      const focus = getFocus(), scope = getScope();
      if (!knownSource(scope) || !sameOwner(focus.owner, scope)) return;
      const before = outboxKeys(window.localStorage);
      if (!before || (prepareGesture && !prepareGesture(scope))) return;
      armed = { focus, scope, before, gestureAt };
      timer = window.setTimeout(clear, 0);
    } catch { clear(); }
  }
  doc.addEventListener('keydown', arm, true);
  doc.addEventListener('click', arm, true);
  const scopeFor = submissionId => {
    const keys = outboxKeys(window.localStorage);
    return keys && only([...keys.values()].filter(pair => pair?.[1] === submissionId))?.[0];
  };
  return {
    take() {
      const gesture = armed;
      clear();
      if (!gesture || !sameSource(getScope(), gesture.scope)) return null;
      const after = outboxKeys(window.localStorage);
      if (!after) return null;
      const candidate = only([...after].filter(([key, pair]) => pair && !gesture.before.has(key)));
      if (!candidate) return null;
      const [scope, submissionId] = candidate[1];
      if (gesture.before.has(DRAFT_RETRY + scope) || [...gesture.before.values()].some(pair => pair?.[1] === submissionId)) return null;
      if (!gesture.focus.storedId && !FRESH_DRAFT.test(scope)) return null;
      return { submissionId, draftScope: scope, gestureAt: gesture.gestureAt, startedStoredId: gesture.focus.storedId,
        startedRuntimeId: gesture.focus.runtimeId, source: gesture.scope };
    },
    scopeFor,
    reset: clear,
    present(target) {
      const scope = scopeFor(target.submissionId);
      return validId(scope) && [target.draftScope, target.journalScope, target.storedId].includes(scope);
    },
    dispose() { clear(); doc.removeEventListener('keydown', arm, true); doc.removeEventListener('click', arm, true); }
  };
}

const PIN_UNKNOWN = { kind: 'unknown' }, PIN_INVALID = { kind: 'invalid' }, PIN_ABSENT = { kind: 'verified_absent' };
const listedPinRow = row => Object.hasOwn(row, 'hidden') && row.hidden === 0
  && Object.hasOwn(row, 'pinned') && (typeof row.pinned === 'boolean' || row.pinned === 0 || row.pinned === 1);
function nativePinState(row) {
  if (row.pinned === true || row.pinned === 1) return 'pinned';
  // Profile pages normalize pinned; getSession → upsertResolvedSession
  // preserves SQLite integers. parseStoredRow drops hidden in both cases.
  // Neither the busy flag nor preview (touchSessionActivity) proves a page.
  if (listedPinRow(row) && (row.pinned === false || row.pinned === 0)) return 'unpinned';
  // buildOptimisticSession omits both fields. This shape alone authorizes
  // nothing: also require the exact draft handoff or unlisted-tab transition.
  if (!Object.hasOwn(row, 'pinned') && !Object.hasOwn(row, 'hidden') && row.source === 'tui'
    && row.is_active === true && row.parent_session_id === null && row._lineage_root_id == null
    && row._lineage_ids == null) return 'optimistic';
  return 'unknown';
}
// v1's SDK looks in recents, cron, messaging, then unlisted owner stubs. Stubs
// follow every real row and cannot win when a real match exists. Without a
// listed match we never call the SDK (even if a stub could resolve the ID).
function inspectPinId({ slices, owner, registry, removed }, storedId, source, spend, history) {
  if (!Array.isArray(slices) || slices.length !== 3 || !slices.every(Array.isArray)
    || !knownSource(source) || owner !== source.connectionId || !validId(storedId)) return PIN_UNKNOWN;
  const removedId = id => removed?.has(id) || removed?.has(nativeRowKey({ connection_id: source.connectionId, profile: source.profile, id }))
    || removed?.has(nativeRowKey({ profile: source.profile, id }));
  if (removedId(storedId)) return PIN_INVALID;
  const otherIds = new Set();
  let match;
  for (const rows of slices) {
    for (const row of rows) {
      spend();
      if (!record(row) || !validId(row.id) || !validId(durableId(row)) || (row._lineage_ids != null && !Array.isArray(row._lineage_ids))) return PIN_UNKNOWN;
      for (const alias of row._lineage_ids ?? []) { spend(); if (!validId(alias)) return PIN_UNKNOWN; }
      const aliases = aliasesOf(row);
      if (!aliases.has(storedId)) {
        for (const id of aliases) otherIds.add(id);
        continue;
      }
      const connectionId = row.connection_id ?? registry?.primary;
      if (match || row.hidden || row.archived || row.provisional || row.is_internal_child || row.source === 'subagent'
        || !sameOwner({ connectionId, profile: row.profile }, source)) return PIN_INVALID;
      match = { kind: 'unique_live', id: durableId(row), liveId: row.id, pinAliases: aliases, pinState: nativePinState(row),
        listed: listedPinRow(row), localRecent: rows === slices[0] && row.connection_id === 'local',
        emptyTile: row.message_count === 0 && row.tool_call_count === 0 && row.ended_at === null };
    }
  }
  // Neither SDK lookup nor native rank is owner-qualified. Check *every*
  // alias against other rows, including tips omitted by the latest page.
  for (const aliases of [match?.pinAliases, history]) {
    for (const id of aliases ?? []) {
      spend();
      if (removedId(id) || otherIds.has(id)) return PIN_INVALID;
    }
  }
  return match ?? PIN_ABSENT;
}
export function writablePinId(frame, storedId, source, spend = () => {}) {
  return inspectPinId(frame, storedId, source, spend).id ?? null;
}

function pinBudget() {
  let budget = 40000;
  return () => { if (--budget < 0) throw new Error('Pin scope budget'); };
}
function bindNativePinIndex(source) {
  if (!knownSource(source)) return null;
  const frame = portalFrame(only([...document.querySelectorAll(SIDEBAR)]), pinBudget());
  if (frame?.owner !== source.connectionId) return null;
  const { container, owner, registry } = frame;
  const reads = sidebarStoreReads(frame), stores = livePinStores(frame, reads);
  if (!stores) return null;
  const registryStore = record(registry) && only([...new Set(frame.reads.filter(read => read.value === registry).map(read => read.store))]);
  const removalStore = reads[5].store;
  const shelfReads = portalShelfReads(frame, reads), pins = nativePinnedBase(frame);
  // The SDK inserts into this full (including unloaded pins), connection-scoped
  // order, not into the DOM or the filtered Portal projection. Require the two
  // exact memo inputs to agree with the read sequence in useAgentSidebar.
  const rankStore = pins && shelfReads?.[10]?.value === pins.rank && shelfReads?.[11]?.value === pins.unconfirmed ? shelfReads[10].store : null;
  if (!rankStore) return null;
  // Bind the verified atom identities once, not the rows or a React render's
  // values. A native store notification can update the hook's mutable ref
  // before React commits; re-discovering the index from that tree then loses it
  // at precisely the event that restores the row. Never freeze the registry.
  return {
    lookup(storedId, history) {
      const removed = removalStore.get(), current = registryStore?.get();
      // A bare row belongs to the primary pool, not necessarily the active
      // receiver. Only infer local in an all-local registry with local ambient
      // scope. The observer separately requires a native local launch + owner.
      const machine = Array.isArray(current?.connections) && only(current.connections);
      const localPool = pins.ambient === 'local' && current?.primary === 'local' && machine?.id === 'local' && machine.kind === 'local';
      return container.isConnected && setLike(removed) ? inspectPinId({ owner, registry: localPool ? current : null,
        removed, slices: readPinSlices(stores) }, storedId, source, pinBudget(), history) : PIN_UNKNOWN;
    },
    order() { return rankStore.get(); },
    watch(changed, rankChanged) {
      const stops = [];
      const stop = () => { for (const off of stops.splice(0)) { try { off(); } catch { /* Continue cleanup. */ } } };
      try {
        for (const store of new Set([...stores, removalStore, registryStore].filter(Boolean))) stops.push(store.listen(changed));
        stops.push(rankStore.listen(rankChanged));
      }
      catch (error) { stop(); throw error; }
      return stop;
    }
  };
}

export function acceptedReceipt(target, result) {
  if (!record(result) || result.voice_stopped || result.redirected || result.forwarded || result.cancelled) return false;
  return target.wire === 'canonical' && (result.status === 'started' || result.status === 'queued')
    && validId(target.submissionId) && result.submission_id === target.submissionId && validId(result.admission_id)
    && result.session_id === target.runtimeId && result.ref?.session_id === target.runtimeId;
}
const isBusyRefusal = error => error?.code === 4009 && typeof error.message === 'string' && /\bsession[ _]busy\b/i.test(error.message);
// v1 withSessionBusyRetry's fixed deadline plus its final scheduled sleep.
const BUSY_DEADLINE_MS = 6000, BUSY_RETRY_INTERVAL_MS = 150;
// At most one v1 native session-list request window (api/sessions.ts).
// This is an expiry, not a trigger. Only a native observation can cause a write.
const SESSION_LIST_REQUEST_TIMEOUT_MS = 60_000;
const CREATE_CLAIM_MS = 2_000;
const CREATE_ROW_MS = 15_000;
const nativeShell = () => typeof document !== 'undefined' && document.documentElement.dataset.shell === 'portal';
const nativeDesktop = () => typeof window !== 'undefined' && typeof window.hermesDesktop?.getConnection === 'function';
const routeCovered = () => typeof document !== 'undefined' && document.documentElement?.hasAttribute?.('data-route-covered');
const localSendSource = source => knownSource(source) && source.connectionId === 'local'
  && (host.state.gatewayProfile ? validId(host.state.gatewayProfile.get()) : source.profile === 'default');

export function createProjectTreeEvidence() {
  const reads = new Map(), empty = new Set(), listeners = new Set();
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    begin(source, params) {
      // Exact unfiltered v1 Portal projects.tree forms. The full overview
      // includes every explicit active project, even a project with no rows.
      if (!record(params) || !validId(params.profile) || !(params.preview_limit === 3
        && Object.keys(params).every(key => ['profile', 'preview_limit'].includes(key))
        || params.per_project_limit === 25 && Object.keys(params).every(key => ['profile', 'per_project_limit', 'pinned_ids'].includes(key)))) return null;
      const key = ownerKey(source.connectionId, params.profile), ticket = {};
      if (reads.size >= 128 && !reads.has(key)) {
        const oldest = reads.keys().next().value;
        reads.delete(oldest);
        if (empty.delete(oldest)) notify();
      }
      reads.set(key, ticket);
      return result => {
        if (reads.get(key) !== ticket) return;
        const nodes = result?.projects;
        const wasEmpty = empty.has(key);
        if (Array.isArray(nodes) && nodes.length <= 40000 && nodes.every(node => validId(node?.id)
          && typeof node.isAuto === 'boolean' && typeof node.isNoProject === 'boolean' && (node.isAuto || node.isNoProject))) empty.add(key);
        else empty.delete(key);
        if (empty.has(key) !== wasEmpty) notify();
      };
    },
    reset() {
      reads.clear();
      if (empty.size) { empty.clear(); notify(); }
    },
    emptyOwners: () => empty,
    listen(callback) { listeners.add(callback); return () => listeners.delete(callback); }
  };
}

const cancelKey = ({ connectionId, profile }, runtimeId, admissionId) => JSON.stringify([connectionId, profile, runtimeId, admissionId]);
const pinTargetKey = ({ profile, storedId, runtimeId }) => JSON.stringify([profile, storedId, runtimeId]);
const positiveSafeInteger = n => Number.isSafeInteger(n) && n > 0;

// Read only the already-published v1 launch descriptor. The native dial is
// ticketed to that process; its launch slot cannot hot-swap on an open socket.
// A shared/served secondary has no such guarantee. Do not keep the descriptor,
// invoke Desktop IPC, parse profile IDs as paths, or infer authority from ACKs.
function readLocalLaunchAuthority(gateway, source) {
  const dial = gateway.dialTarget?.(), endpoint = dial?.gatewayEndpoint;
  if (!gateway.isDesktopLocal?.() || dial?.mode !== 'local' || dial.authMode !== 'native' || dial.launcher
    || dial.sharedPrimary || dial.sharedRemote || !validId(dial.profile)
    || (!host.state.gatewayProfile && dial.profile !== source.profile)
    || (dial.connectionId != null && dial.connectionId !== source.connectionId)
    || endpoint?.runtime_protocol !== 1 || endpoint.control_home != null || endpoint.transport != null
    || !validId(endpoint.instance_id) || !validId(endpoint.profile_id) || !positiveSafeInteger(endpoint.authority_epoch)
    || !positiveSafeInteger(gateway.connectionGeneration)) return null;
  return Object.freeze({ profile: dial.profile, instanceId: endpoint.instance_id, authorityProfile: endpoint.profile_id,
    authorityEpoch: endpoint.authority_epoch, dialGeneration: gateway.connectionGeneration });
}
const sameLaunch = (left, right) => Boolean(left && right) && left.profile === right.profile && left.instanceId === right.instanceId
  && left.authorityProfile === right.authorityProfile && left.authorityEpoch === right.authorityEpoch
  && left.dialGeneration === right.dialGeneration;

// AcceptedStamp comes only from the exact original Promise that this capture observed.
function acceptedStamp(target, result) {
  if (!acceptedReceipt(target, result)) return null;
  if (!record(result.ref) || !validId(result.ref.profile_id) || !positiveSafeInteger(result.authority_epoch)
    || !positiveSafeInteger(result.sequence)) return null;
  const authorityProfile = result.ref.profile_id, authorityEpoch = result.authority_epoch;
  const expected = target.snapshot ?? target.launch;
  if (expected && (expected.authorityProfile !== authorityProfile || expected.authorityEpoch !== authorityEpoch)) return null;
  const { connectionId, profile, gatewayRef, socketGeneration } = target;
  const domain = Object.freeze({ connectionId, profile, gatewayRef, socketGeneration, authorityProfile, authorityEpoch });
  return Object.freeze({ domain, admissionId: result.admission_id, sequence: result.sequence,
    generation: result.status === 'started' ? result.execution_generation : null });
}
function sameAuthority(a, b) {
  return Boolean(a && b) && sameOwner(a, b)
    && a.gatewayRef === b.gatewayRef && a.socketGeneration === b.socketGeneration
    && a.authorityProfile === b.authorityProfile && a.authorityEpoch === b.authorityEpoch;
}
function readTargetRow(target, history) {
  const { pinIndex, storedId, journalScope } = target;
  const row = pinIndex.lookup(storedId, history);
  // A refresh gap is not a conflict. Only a proven new snapshot may wait.
  if (target.tileFirst && row.kind === 'unique_live' && (!row.localRecent || row.liveId !== storedId
    || (row.pinState === 'optimistic' && !row.emptyTile))) return PIN_INVALID;
  if (row.kind === 'unique_live' && row.id !== storedId) return PIN_INVALID;
  if (target.snapshot && row.kind === 'unique_live' && !snapshotMatchesRow(target.snapshot, target.focusedId, row)) return PIN_INVALID;
  if (journalScope !== storedId) {
    const alias = pinIndex.lookup(journalScope);
    if (row.kind !== alias.kind || (alias.kind === 'unique_live' && (alias.id !== storedId || alias.liveId !== row.liveId))) return PIN_INVALID;
  }
  return row;
}

// Local resume can be requested by a compressed physical tip. The protocol
// returns the logical root; only this live row can prove the two equivalent.
function snapshotMatchesRow(snapshot, focusedId, row) {
  const belongs = id => id === row.id || row.pinAliases?.has(id);
  return row.id === snapshot.storedId && belongs(snapshot.requested) && belongs(focusedId);
}

function verifiedPinRank(ids) {
  if (!Array.isArray(ids) || ids.length > 40000) return null;
  const distinct = new Set();
  for (const id of ids) {
    if (!validId(id) || distinct.has(id)) return null;
    distinct.add(id);
  }
  return distinct;
}
function rankHasTarget(rank, { storedId, journalScope }, { liveId, pinAliases }) {
  if (rank.has(storedId) || rank.has(journalScope) || rank.has(liveId)) return true;
  for (const id of pinAliases ?? []) if (rank.has(id)) return true;
  return false;
}

function createPinAdmissionLedger(liveTarget, liveCreate, rememberPinned) {
  const watched = new Set(), waiting = new Map();
  // The maps below are for the active socket/served scope. latestAccepted is
  // further bound to its authority ref/epoch: K = that domain + stored/runtime.
  // Disposing a watcher, losing a target fence, or cancelling never lowers K.
  const latestAccepted = new Map(), mappings = new Map(), sequences = new Set();
  // Replay memory lives across socket invalidation but does not compare order
  // across sockets. At capacity stop admitting, rather than evict tombstones.
  const seen = new Set(), authorities = new Map();
  let writing = false;
  function stopClaim(action) {
    const off = action.offClaim;
    action.offClaim = null;
    try { off?.(); } catch { /* The detached callback is inert. */ }
  }
  function retire(action) {
    if (!watched.delete(action)) return;
    stopClaim(action);
    if (waiting.get(action.key) === action) waiting.delete(action.key);
    if (action.timer != null) clearTimeout(action.timer);
    try { action.off?.(); } catch { /* A disposer must not affect native sends or other tickets. */ }
  }
  function fence() {
    for (const action of watched) retire(action);
  }
  function breakMapping(binding) {
    binding.invalid = true;
    for (const action of watched) if (action.binding === binding) retire(action);
  }
  // An older tip can still own the native slot while the row is missing
  // or its latest projection is shorter. Keep aliases only as vetoes.
  function rememberAliases(binding, aliases) {
    for (const id of aliases ?? []) {
      binding.pinAliases.add(id);
      if (binding.pinAliases.size > 40000) { breakMapping(binding); return false; }
    }
    return true;
  }
  const rankOf = target => verifiedPinRank(target.pinIndex.order());
  function current(action) {
    return (action.awaitingCreate ? liveCreate(action.target) : liveTarget(action.target))
      && watched.has(action) && !action.binding.invalid && (action.expires == null || Date.now() < action.expires);
  }
  function currentRow(action) {
    if (!watched.has(action)) return null;
    const { target, binding } = action;
    if (current(action)) {
      const row = readTargetRow(target, binding.pinAliases);
      if (row.kind === 'unique_live' && validId(row.liveId)) {
        if (binding.liveId != null && binding.liveId !== row.liveId) {
          breakMapping(binding);
          return null;
        }
        binding.liveId = row.liveId;
        if (!rememberAliases(binding, row.pinAliases)) return null;
        if (target.newSession && row.pinState === 'pinned') action.sawPin = true;
        if (target.newSession && (row.pinState === 'unknown'
          || (row.pinState === 'optimistic' && (!row.emptyTile || !row.localRecent)))) action.noGrace = true;
      }
      // The initial optimistic row is usable only while uninterrupted. After
      // a gap or a listed projection a new stub can never restore that proof.
      if (target.newSession && (row.kind === 'verified_absent' || row.listed)) action.requireListed = true;
      if (row.kind === 'unique_live' || row.kind === 'verified_absent') return row;
    }
    retire(action);
    return null;
  }
  function checkpoint(action) {
    const row = currentRow(action);
    if (!row) return null;
    const rank = rankOf(action.target);
    if (rank && watched.has(action)) {
      if (action.target.newSession && rankHasTarget(rank, action.target, action.binding)) action.sawPin = true;
      return row;
    }
    retire(action);
    return null;
  }
  function rankChanged(action, next) {
    if (!watched.has(action) || action.consumed) return;
    try {
      // Rank notifications never release a waiting write. Unknown state
      // retires the ticket; a now-pinned accepted waiter has nothing left to do.
      const rank = verifiedPinRank(next);
      if (!rank || !currentRow(action)) return retire(action);
      if (rankHasTarget(rank, action.target, action.binding)) {
        if (action.target.newSession) action.sawPin = true;
        if (action.proof) retire(action);
      }
    } catch { retire(action); }
  }
  function write(action) {
    const { proof, target } = action;
    const sessions = host.sessions, pin = sessions?.pin;
    if (typeof pin !== 'function') return retire(action);
    // Get all live write-side evidence again on the same stack. Cleanup may
    // itself notify stores, so dispose only after the one SDK handoff.
    const row = currentRow(action);
    if (row?.kind !== 'unique_live') {
      if (row?.kind === 'verified_absent') waitForRow(action);
      return;
    }
    if (!current(action)
      || !sameAuthority(authorities.get(target.profile), proof.domain) || latestAccepted.get(action.key) !== proof) return retire(action);
    const id = row.id, rank = rankOf(target);
    // Already pinned is an admitted no-op, not a consumed write. Only a
    // listed, exact durable match can attest the warm attachment here.
    if (target.shared && row.listed && row.liveId === id && rank?.has(id) && watched.has(action)) {
      action.alreadyPinned = true;
      return retire(action);
    }
    // v1 removes an existing ID even when index is omitted. An occupied
    // alias or a live row still reporting pinned also rules out a safe append
    // (the host can display that row before mirroring it into the rank).
    const ownCreate = row.pinState === 'optimistic' && target.journalScope === id && row.liveId === id
      && (target.freshHandoff || (target.tileFirst && !target.snapshot.detailOnly && target.snapshot.unlisted && row.localRecent));
    if (action.sawPin || !rank || (row.pinState !== 'unpinned' && !ownCreate)
      || rankHasTarget(rank, target, action.binding) || !watched.has(action)) return retire(action);
    // The row can return before even a started ACK, bypassing the queued wait.
    if (target.tileFirst && target.captureKind === 'verified_absent' && (!row.listed || !liveCreate(target))) return retire(action);
    if ((action.awaitingCreate || action.queuedCreate) && (action.noGrace || (action.requireListed && !row.listed)
      || row.liveId !== id || !current(action))) return retire(action);
    if (action.queuedCreate && (action.claim?.admission !== proof.admissionId || !liveCreate(target))) return retire(action);
    writing = true;
    action.consumed = true;
    try {
      Reflect.apply(pin, sessions, [id, true]);
      if (action.awaitingCreate) rememberPinned(target);
    } finally {
      retire(action);
      writing = false;
    }
  }
  function checkPending(action) {
    if (!watched.has(action) || action.consumed) return;
    try {
      if (writing) { currentRow(action); return; }
      const row = checkpoint(action);
      if (row?.kind === 'unique_live' && action.proof) {
        // An expired tab's preview can only wait for native detail, even after start.
        if (action.target.tileFirst && action.target.snapshot.detailOnly && row.pinState === 'optimistic') return waitForCreate(action);
        if (action.queuedCreate && !action.claim && !action.sawPin) {
          if (action.requireListed && !row.listed) return retire(action);
          return waitForCreate(action);
        }
        write(action);
      } else if (row?.kind === 'verified_absent' && action.proof) waitForRow(action);
    } catch { retire(action); warn('自动置顶未完成，原生发送结果不受影响。'); }
  }
  // v1.0.3 increments runtime_generation when claiming the queued admission.
  // Observe only this receiver's live stamp, never its payload. Event seq is
  // a stream cursor, unrelated to the receipt's admission sequence.
  function watchClaim(action) {
    const { target } = action, { snapshot, gatewayRef: gateway, runtimeId } = target;
    if (!target.newSession || !liveCreate(target) || typeof gateway.onEvent !== 'function') return;
    const cursor = gateway.getSeqWatermarks()[runtimeId] ?? 0;
    if (![cursor, snapshot.lastSequence, snapshot.generation].every(n => Number.isSafeInteger(n) && n >= 0)) return;
    const floor = Math.max(cursor, snapshot.lastSequence);
    const invalidate = () => {
      stopClaim(action);
      if (action.proof) retire(action);
    };
    const off = gateway.onEvent(event => {
      try {
        if (action.offClaim !== off || !watched.has(action) || action.consumed || event?.type !== 'message.start'
          || event.session_id !== runtimeId || event.profile !== target.profile || event.replayed) return;
        if (!liveCreate(target) || event.replay_epoch !== snapshot.replayEpoch
          || event.authority_epoch !== snapshot.authorityEpoch) return invalidate();
        const { admission_id: admission, execution_generation: generation, seq } = event;
        if (!validId(admission) || !positiveSafeInteger(generation) || generation <= snapshot.generation
          || !positiveSafeInteger(seq) || seq <= floor || seq !== gateway.getSeqWatermarks()[runtimeId]) return;
        // Never replace or refresh a stamp. A second execution invalidates
        // this first send; a duplicate cannot extend either deadline.
        if (action.claim) {
          if (admission !== action.claim.admission || generation !== action.claim.generation) invalidate();
          return;
        }
        action.claim = { admission, generation, at: Date.now() };
        if (!action.proof) return;
        if (action.proof.admissionId !== admission || action.claim.at >= action.acceptedAt + CREATE_CLAIM_MS) return retire(action);
        checkPending(action);
      } catch { invalidate(); }
    });
    if (typeof off === 'function') action.offClaim = off;
  }
  function start(target) {
    const key = pinTargetKey(target);
    if (writing || !rankOf(target) || !liveTarget(target) || watched.size >= 64) return null;
    const mappingKey = JSON.stringify([target.profile, target.storedId]);
    let binding = mappings.get(mappingKey);
    const knownMapping = Boolean(binding);
    // Compression rotates the tip, not the runtime or durable root. Retire
    // the old tickets even if no watcher was active at rotation. Only a new
    // offer with its own live mapping can rebind; never reset the ACK ledger.
    if (binding && binding.liveId != null && target.captureLiveId != null && binding.liveId !== target.captureLiveId) {
      breakMapping(binding);
    }
    if (binding && binding.runtimeId !== target.runtimeId) return null;
    if (binding?.invalid && !validId(target.captureLiveId)) return null;
    if (!binding || binding.invalid) {
      if (!binding && mappings.size >= 4096) return null;
      binding = { runtimeId: target.runtimeId, liveId: target.captureLiveId, pinAliases: new Set(binding?.pinAliases) };
      mappings.set(mappingKey, binding);
    }
    if (!rememberAliases(binding, target.captureAliases)) return null;
    const action = { key, target, binding, knownMapping, requireListed: target.captureKind === 'verified_absent' };
    watched.add(action);
    try {
      const off = target.pinIndex.watch(() => checkPending(action), next => rankChanged(action, next));
      if (typeof off !== 'function') { retire(action); return null; }
      if (!watched.has(action)) { off(); return null; }
      action.off = off;
      try { watchClaim(action); } catch { /* A started receipt needs no event. */ }
      return checkpoint(action) && action;
    } catch (error) { retire(action); throw error; }
  }
  function expiresAt(action, expires) {
    if (action.timer != null) clearTimeout(action.timer);
    action.expires = expires;
    action.timer = expires == null ? null : setTimeout(() => retire(action), Math.max(0, expires - Date.now()));
  }
  function resume(action) {
    if (!checkpoint(action)) return null;
    expiresAt(action, null);
    try { watchClaim(action); } catch { /* No claim evidence on this attempt. */ }
    return action;
  }
  function waitForCreate(action) {
    const { target } = action;
    // Portal may refresh the row well after execution starts. Only a confirmed
    // start permits the longer wait; both deadlines stay anchored to the ACK.
    const waitingForClaim = action.queuedCreate && !action.claim;
    const deadline = action.acceptedAt + (waitingForClaim ? CREATE_CLAIM_MS : CREATE_ROW_MS);
    const rank = rankOf(target);
    if (action.sawPin || action.noGrace || !rank || rankHasTarget(rank, target, action.binding) || !liveCreate(target)
      || !watched.has(action) || Date.now() >= deadline) return retire(action);
    action.awaitingCreate = true;
    if (action.expires !== deadline) expiresAt(action, deadline);
  }
  function waitForRow(action) {
    const { target } = action;
    if (target.newSession) return waitForCreate(action);
    if (target.snapshot) return retire(action); // Existing shared sessions: ACK stack only.
    // Keep the old first-existing-send 1→0 fallback. Gap recovery here covers
    // native creates, a gap proven at offer, or an already observed mapping
    // (an offer-time fact independent of both receipts and their watchers).
    if (target.captureKind === 'unique_live' && !target.freshHandoff && !action.knownMapping) return retire(action);
    const rank = rankOf(target);
    if (!rank || rankHasTarget(rank, target, action.binding) || !watched.has(action)) return retire(action);
    if (action.expires == null) expiresAt(action, Date.now() + SESSION_LIST_REQUEST_TIMEOUT_MS);
  }
  function accept(action, result, wasCancelled) {
    action.acceptedAt = Date.now();
    const { target, key } = action, proof = acceptedStamp(target, result);
    if (!proof) return retire(action);
    const { domain, sequence } = proof;
    const stamp = [target.connectionId, target.profile, domain.authorityProfile, domain.authorityEpoch];
    const keys = [JSON.stringify([...stamp, 'submission', target.submissionId]), JSON.stringify([...stamp, 'admission', proof.admissionId])];
    if (keys.some(id => seen.has(id)) || seen.size + keys.length > 8192) return retire(action);
    if (!checkpoint(action) || wasCancelled(proof)) {
      // A late attested sibling receipt can only veto a future replay. It
      // cannot advance the current socket's watermark or grant a write.
      if (target.snapshot) for (const id of keys) seen.add(id);
      return retire(action);
    }
    const authority = authorities.get(target.profile), sequenceKey = JSON.stringify([target.profile, sequence]);
    if ((authority && !sameAuthority(authority, domain)) || sequences.has(sequenceKey)
      || sequence <= (latestAccepted.get(key)?.sequence ?? 0)) return retire(action);
    for (const id of keys) seen.add(id);
    authorities.set(target.profile, domain); sequences.add(sequenceKey); latestAccepted.set(key, proof);
    const previous = waiting.get(key);
    action.proof = proof;
    waiting.set(key, action); // Replace the permission before disposing the old watcher.
    if (previous) retire(previous);
    action.queuedCreate = target.newSession && result.status === 'queued';
    if (action.queuedCreate) {
      if (!action.offClaim || !liveCreate(target) || (action.claim && (action.claim.admission !== proof.admissionId
        || action.acceptedAt - action.claim.at >= CREATE_CLAIM_MS))) return retire(action);
    } else stopClaim(action);
    try { checkPending(action); }
    finally { if (target.snapshot && !action.awaitingCreate) retire(action); }
  }
  return {
    start, resume, accept, retire,
    tracked: action => watched.has(action),
    park(action, deadline) {
      stopClaim(action); action.claim = null;
      if (watched.has(action)) expiresAt(action, deadline);
    },
    interrupt(source, runtimeId, generation) {
      // Portal Stop supplies a runtime (+ optional hold_queue). The client
      // normally fills execution_generation AFTER this hook, at prepare().
      // Unless a distinct execution is proven, drop all still-unwritten
      // offers for that runtime now, never on the Stop's later settlement.
      for (const action of [...watched]) {
        const { target, proof } = action;
        if (action.consumed || !sameOwner(target, source) || target.runtimeId !== runtimeId) continue;
        if (positiveSafeInteger(generation) && positiveSafeInteger(proof?.generation) && generation !== proof.generation) continue;
        retire(action);
      }
    },
    cancel(source, runtimeId, admissionId) {
      for (const action of waiting.values()) {
        const { target, proof } = action;
        if (proof.admissionId === admissionId && sameOwner(target, source) && target.runtimeId === runtimeId) retire(action);
      }
    },
    fence,
    reset() {
      fence();
      latestAccepted.clear(); mappings.clear(); sequences.clear(); authorities.clear();
    }
  };
}

export function createV1SendObserver({ isPortal = nativeShell, bindPinIndex = bindNativePinIndex, requireLaunch = nativeDesktop() } = {}) {
  let active = false, sourceEpoch = 0, lifecycle = 0, attachment = null, origin = null, routeWatch = null, unsubscribers = [];
  let opening = null, snapshot = null, tile = null;
  const createRequests = new Set(), createdSessions = new Set();
  const served = new Map(), pinnedAttachments = new Map();
  const intents = new Map(), busy = new Map(), cancelled = new Set();
  const remember = (map, key, value, expires = Date.now() + 120000) => {
    if (map.size >= 32) map.delete(map.keys().next().value);
    map.set(key, { ...value, expires });
  };
  const take = (map, key) => {
    const value = map.get(key);
    map.delete(key);
    return value?.expires >= Date.now() ? value : null;
  };
  const liveTarget = target => active && isPortal() && target.sourceEpoch === sourceEpoch && target.gatewayRef === host.getGateway()
    && target.gatewayRef.connectionState === 'open' && target.gatewayRef.sessionWire === target.wire
    && sameSource(target, readSource());
  function currentLaunch(gateway, source) {
    const socket = attachment;
    if (!socket || socket.gateway !== gateway || socket.launchLost) return null;
    let now;
    try { now = readLocalLaunchAuthority(gateway, source); } catch { /* No usable native descriptor. */ }
    if (socket.launch && !sameLaunch(socket.launch, now)) {
      socket.launchLost = true;
      invalidateSends(); // Do not re-grant the old authority if the view later returns.
      return null;
    }
    if (now) socket.launch ??= now;
    return now ?? null;
  }
  const liveSend = target => {
    flushDomFences();
    return target.lifecycle === lifecycle && liveTarget(target) && !routeCovered()
      && attachment?.socketGeneration === target.socketGeneration
      && (!target.tileFirst || target.snapshot.detailOnly || Date.now() < target.snapshot.expires)
      && (!host.state.gatewayProfile || (host.state.gatewayProfile.get() === target.shown && sameOwner(host.state.focusedSessionOwner.get(), target)))
      && (!target.snapshot || (snapshot === target.snapshot && host.state.focusedSessionId.get() === target.runtimeId
        && host.state.focusedStoredSessionId.get() === target.focusedId))
      && (!(target.snapshot?.returned || target.snapshot?.detailOnly) || stillAttached(target.gatewayRef, target.snapshot))
      && (!requireLaunch || sameLaunch(target.launch, currentLaunch(target.gatewayRef, target)));
  };
  const ledger = createPinAdmissionLedger(liveSend, liveCreate, rememberPinned);
  function liveCreate(target) {
    const proof = target.snapshot;
    return proof?.emptyCreate && (target.tileFirst || proof.createdFor === target.submissionId)
      && target.storedId === target.focusedId && target.journalScope === target.storedId
      && target.runtimeId === proof.runtimeId && proof.storedId === target.storedId && proof.profile === target.profile
      && liveSend(target) && stillAttached(target.gatewayRef, proof, target.launch);
  }
  function openIdentity(result, profile, launch) {
    const info = result?.info, runtimeId = result?.session_id, storedId = result?.stored_session_id;
    if (!record(result) || !record(info) || info.profile_name !== profile || !validId(info.profile_id)
      || !positiveSafeInteger(result.authority_epoch) || !validId(runtimeId) || runtimeId !== storedId
      || info.stored_session_id !== storedId) return null;
    const authorityProfile = info.profile_id, authorityEpoch = result.authority_epoch;
    if (profile === launch.profile) {
      if (authorityProfile !== launch.authorityProfile || authorityEpoch !== launch.authorityEpoch) return null;
    } else {
      const known = served.get(profile);
      if (known && (known.authorityProfile !== authorityProfile || known.authorityEpoch !== authorityEpoch)) known.invalid = true;
      if (authorityProfile === launch.authorityProfile || known?.invalid || (!known && served.size >= 128)) return null;
      for (const [name, other] of served) {
        if (name !== profile && other.authorityProfile === authorityProfile) { other.invalid = true; return null; }
      }
      if (!known) served.set(profile, { authorityProfile, authorityEpoch });
    }
    const proof = { profile, runtimeId, storedId, authorityProfile, authorityEpoch, replayEpoch: result.replay_epoch,
      lastSequence: result.last_sequence, generation: result.execution_generation };
    // HermesGateway installs this object before the public Promise settles.
    // A later same-key attachment is a replacement, not fresh evidence.
    if (validId(proof.replayEpoch)) {
      proof.binding = attachment.gateway.replayProfiles?.get(proof.replayEpoch);
      proof.emptyCreate = result.message_count === 0 && result.running === false && Array.isArray(result.pending)
        && result.pending.length === 0 && stillAttached(attachment.gateway, proof, launch);
    }
    return proof;
  }
  // focusOpenSession may simply front an open tab. Only remember an identity
  // after admission with a confirmed pin, requiring the same attachment object,
  // explicit route and opaque alias. This is never a pending action or a
  // substitute for a new gesture, row, journal, request and accepted receipt.
  function stillAttached(gateway, proof, launch) {
    const { runtimeId, profile, authorityProfile, authorityEpoch, replayEpoch, binding } = proof;
    const key = JSON.stringify([profile, runtimeId]);
    const known = launch?.profile === profile ? launch : served.get(profile), routes = gateway.sessionProfiles?.get(runtimeId);
    return binding?.sessionId === runtimeId && binding.profile === profile && gateway.replayProfiles?.get(replayEpoch) === binding
      && !known?.invalid && known?.authorityProfile === authorityProfile && known.authorityEpoch === authorityEpoch
      && routes?.size === 1 && routes.has(profile) && gateway.attached?.has(key)
      && gateway.profileAliases?.get(key) === profile && gateway.profileAliases.get(JSON.stringify([authorityProfile, runtimeId])) === profile;
  }
  function rememberPinned(target) {
    const proof = target.snapshot;
    if (!target.shared || !validId(proof?.replayEpoch) || proof.returned || proof.requested !== proof.storedId
      || !liveSend(target) || !verifiedPinRank(target.pinIndex.order())?.has(proof.storedId) || pinnedAttachments.size >= 256) return;
    const identity = { ...proof, createdFor: null, tile: false, returned: true };
    if (stillAttached(target.gatewayRef, identity)) pinnedAttachments.set(proof.storedId, identity);
  }
  function rejoinPinned(intent, index) {
    const id = intent.startedStoredId, proof = pinnedAttachments.get(id);
    if (!proof || opening || snapshot || intent.startedRuntimeId !== id || intent.draftScope !== id
      || proof.profile !== intent.source.profile || !sameOwner(readFocus().owner, intent.source)) return;
    const row = index?.lookup(id);
    if (!stillAttached(attachment.gateway, proof) || !row?.listed || row.kind !== 'unique_live' || row.liveId !== id || row.id !== id) {
      pinnedAttachments.delete(id);
      return;
    }
    snapshot = { ...proof };
  }
  // The occupied-main '+' opens an unlisted tab *before* Enter. Its explicit
  // route, not the old focused chat, names the owner. A single pending create
  // may cross only the direct focus publication of its own returned pair.
  function sameTileContext(ticket) {
    const source = readSource(), gateway = host.getGateway();
    return ticket === tile && active && isPortal() && !routeCovered()
      && localSendSource(source) && host.state.gatewayProfile.get() === ticket.profile
      && gateway === ticket.gateway && gateway.connectionState === 'open' && gateway.sessionWire === 'canonical'
      && attachment?.socketGeneration === ticket.socket && sameLaunch(ticket.launch, currentLaunch(gateway, source));
  }
  function observeTile(gateway, params, launch, source, focus) {
    const profile = params.profile;
    if (!validId(profile) || profile !== host.state.gatewayProfile.get() || params.source !== 'desktop'
      || params.cols !== 96 || params.hidden != null || params.room_plumbing != null
      || params.submission_id != null || params.session_id != null || Object.hasOwn(params, 'title')
      || !sameOwner(focus.owner, source) || !validId(focus.storedId) || !validId(focus.runtimeId)) return null;
    const ticket = tile = { profile, launch, gateway, socket: attachment.socketGeneration, expires: Date.now() + 120000 };
    const liveTile = () => Date.now() < ticket.expires && sameTileContext(ticket);
    if (!liveTile()) { tile = null; return null; }
    return result => {
      flushDomFences();
      if (!liveTile()) return;
      tile = null;
      const proof = openIdentity(result, profile, launch);
      if (!proof || proof.storedId === focus.storedId || proof.runtimeId === focus.runtimeId
        || result.message_count !== 0 || result.running !== false || !Array.isArray(result.pending) || result.pending.length) return;
      const key = JSON.stringify([profile, proof.storedId]);
      if (createdSessions.has(key) || createdSessions.size >= 4096) return;
      createdSessions.add(key);
      tile = { ...ticket, proof: { ...proof, requested: proof.storedId, tile: true } };
    };
  }
  function takeTile(intent, index) {
    const ticket = tile, proof = ticket?.proof;
    if (!ticket) return null;
    try {
      const focus = readFocus();
      // Choose once at the new gesture. An in-flight offer cannot switch modes
      // when its original creation shortcut expires.
      const detailOnly = intent.gestureAt >= ticket.expires;
      if (!detailOnly && Date.now() >= ticket.expires) return null;
      if (!proof || !sameTileContext(ticket) || intent.source.profile !== proof.profile || !sameOwner(focus.owner, intent.source)
        || focus.storedId !== proof.storedId || focus.runtimeId !== proof.runtimeId || intent.draftScope !== proof.storedId
        || intent.startedStoredId !== proof.storedId || intent.startedRuntimeId !== proof.runtimeId) return null;
      if (detailOnly && (ticket.launch.profile === proof.profile || !proof.emptyCreate
        || !stillAttached(ticket.gateway, proof))) return null;
      const prior = index?.lookup(proof.storedId);
      const unlisted = prior?.kind === 'verified_absent';
      if (!unlisted && !(prior?.kind === 'unique_live' && prior.listed && prior.localRecent
        && prior.liveId === proof.storedId && prior.id === proof.storedId)) return null;
      // listTileSessionRow must still publish a real row between this exact
      // middleware call and prompt.submit to qualify for optimistic evidence.
      snapshot = { ...proof, expires: ticket.expires, unlisted, detailOnly };
      return snapshot;
    } finally { tile = null; }
  }
  // Observe only the native request's final JS result. The server names its
  // owner in info, not in the launch descriptor or the submit receipt. Keep
  // one active foreground snapshot. A focus change always fences old sends.
  function observeOpen(gateway, receiver, [method, params]) {
    const create = method === 'session.create';
    if (!host.state.gatewayProfile || receiver !== gateway || !record(params)
      || (!create && !['session.resume', 'session.activate', 'session.close'].includes(method))) return null;
    const source = readSource();
    if (!localSendSource(source) || gateway !== host.getGateway() || !attachment?.socketGeneration) return null;
    const launch = currentLaunch(gateway, source);
    const requested = params.session_id, focus = readFocus();
    if (!create) pinnedAttachments.delete(requested);
    const superseded = tile && !tile.proof && Date.now() < tile.expires;
    if (create || (requested && requested === tile?.proof?.runtimeId)) tile = null;
    if ((snapshot?.tile || snapshot?.createdFor) && snapshot.runtimeId === requested) invalidateSends();
    if (!launch) return null;
    if (create && validId(params.request_id)) {
      // A request_id may restore an existing session. Never let an observed
      // retry (including a previous draft create) mint an unlisted first send.
      const unused = createRequests.size < 4096 && !createRequests.has(params.request_id);
      if (unused) createRequests.add(params.request_id);
      if (focus.storedId != null && !intents.size && !opening) {
        return unused && !superseded ? observeTile(gateway, params, launch, source, focus) : null;
      }
    }
    if ((!create && launch.profile === source.profile) || (params.profile != null && params.profile !== source.profile)) return null;
    if (!create && requested !== focus.storedId && requested !== focus.runtimeId && requested !== snapshot?.runtimeId) return null;
    opening = snapshot = null;
    if (method === 'session.close' || params.profile !== source.profile || !sameOwner(focus.owner, source)
      || !active || !isPortal() || routeCovered() || gateway.sessionWire !== 'canonical' || gateway.connectionState !== 'open') return null;
    const intent = create && only([...intents.values()].filter(item => FRESH_DRAFT.test(item.draftScope)
      && sameSource(item.source, source) && item.socketGeneration === attachment.socketGeneration && origin?.present(item)));
    if (create ? !intent || focus.storedId != null || params.source !== 'desktop' || !validId(params.request_id)
      : !validId(requested)) return null;
    const ticket = opening = {};
    return result => {
      flushDomFences();
      if (opening !== ticket || !sameSource(source, readSource()) || !sameOwner(readFocus().owner, source)
        || gateway !== host.getGateway() || gateway.connectionState !== 'open' || gateway.sessionWire !== 'canonical'
        || !sameLaunch(launch, currentLaunch(gateway, source)) || !isPortal() || routeCovered()) return;
      opening = null;
      if (create ? intents.get(intent.submissionId) !== intent : method === 'session.activate' && requested !== result?.session_id) return;
      const proof = openIdentity(result, source.profile, launch);
      if (!proof) return;
      snapshot = { ...proof, requested: create ? proof.storedId : requested,
        createdFor: create ? intent.submissionId : null };
    };
  }
  function capture(gateway, receiver, [method, params, timeout, signal]) {
    flushDomFences();
    if (!active || !isPortal() || routeCovered() || !attachment?.socketGeneration || receiver !== gateway
      || method !== 'prompt.submit' || timeout !== COMPOSER_TIMEOUT_MS
      || signal != null || !record(params) || !Object.keys(params).every(key => SUBMIT_FIELDS.has(key))
      || (params.display_kind != null && params.display_kind !== 'user') || !validId(params.session_id)) return null;
    const wire = gateway.sessionWire;
    if (wire !== 'canonical' || !validId(params.submission_id)) return null;
    const retry = take(busy, params.submission_id);
    const source = readSource();
    if (retry) {
      const { target } = retry;
      if (target.runtimeId !== params.session_id || !liveSend(target) || !origin?.present(target)
        || ((target.shared || params.profile != null) && params.profile !== target.profile)) { ledger.retire(retry.action); return null; }
      return ledger.resume(retry.action);
    }
    const intent = take(intents, params.submission_id);
    if (!intent || intent.lifecycle !== lifecycle || intent.sourceEpoch !== sourceEpoch
      || intent.socketGeneration !== attachment?.socketGeneration || intent.gatewayRef !== gateway
      || !localSendSource(source) || !sameSource(intent.source, source) || (params.profile != null && params.profile !== source.profile)) return null;
    const pinIndex = intent.pinIndex ?? bindPinIndex(source);
    if (!pinIndex) return null;
    const focus = readFocus();
    if (!sameOwner(focus.owner, source)) return null;
    const knownFocus = focus.runtimeId === params.session_id && validId(focus.storedId);
    const journalScope = origin?.scopeFor(intent.submissionId);
    const freshHandoff = FRESH_DRAFT.test(intent.draftScope) && validId(journalScope) && !FRESH_DRAFT.test(journalScope);
    let storedId, row;
    if (freshHandoff) {
      if (intent.interruptedRuntimes?.has(params.session_id)) return null;
      // onComposerScopeAssigned moves this exact new journal entry only on native create.
      // It can publish the destination before the focused atoms catch up. Use it directly
      // only where the request ID also proves that destination; otherwise require focus.
      if (journalScope !== params.session_id && (!knownFocus || focus.storedId !== journalScope)) return null;
      row = pinIndex.lookup(journalScope);
      storedId = row.id;
      // v1 publishes the optimistic row before moving this submission's journal.
      // A stale page can erase it before prompt.submit, not just before the ACK.
      // Retain the proven durable id only for verified absence; accept() still
      // requires the exact row and its unique owner to be live before any write.
      if (row.kind === 'verified_absent') storedId = journalScope;
    } else {
      // Existing send: its OWN new outbox key and trusted gesture must bind
      // both halves of the mapping. Never substitute a previous A's target.
      if (!knownFocus || !validId(journalScope) || FRESH_DRAFT.test(journalScope) || FRESH_DRAFT.test(intent.draftScope)
        || journalScope !== intent.draftScope || intent.startedRuntimeId !== params.session_id || intent.startedStoredId !== focus.storedId) return null;
      row = pinIndex.lookup(focus.storedId);
      const journalRow = journalScope === focus.storedId ? row : pinIndex.lookup(journalScope);
      if (row.kind === 'unique_live' && journalRow.kind === 'unique_live' && journalRow.id === row.id && journalRow.liveId === row.liveId) storedId = row.id;
      else if (journalScope === focus.storedId && row.kind === 'verified_absent') storedId = journalScope;
    }
    if (!storedId) return null;
    const launch = requireLaunch ? currentLaunch(gateway, source) : null;
    const shared = launch && launch.profile !== source.profile;
    const tileFirst = Boolean(intent.tile && snapshot === intent.tile);
    if (intent.tile && (!tileFirst || !launch || storedId !== intent.tile.storedId
      || params.session_id !== storedId || journalScope !== storedId)) return null;
    // A refresh can displace listTileSessionRow before a routed submit reaches
    // the socket. Only a verified empty tab may wait; never write from a stub.
    const tileGap = tileFirst && row.kind === 'verified_absent';
    if (tileFirst && !tileGap && (row.kind !== 'unique_live' || !row.localRecent || row.liveId !== storedId)) return null;
    if (shared && (!snapshot || params.profile !== source.profile || snapshot.profile !== source.profile
      || snapshot.runtimeId !== params.session_id || snapshot.storedId !== storedId || !knownFocus
      || (row.kind === 'unique_live' && !snapshotMatchesRow(snapshot, focus.storedId, row))
      || (freshHandoff && snapshot.createdFor !== intent.submissionId))) return null;
    // CaptureProof is one gesture + its own journal key + this native offer.
    // Nothing here depends on another send's ACK, waiter or outbox lifetime.
    const target = Object.freeze({ ...source, sourceEpoch, lifecycle, storedId, runtimeId: params.session_id, submissionId: params.submission_id,
      draftScope: intent.draftScope, journalScope, captureAliases: row.pinAliases,
      freshHandoff, captureKind: row.kind, captureLiveId: row.liveId, gatewayRef: gateway, socketGeneration: intent.socketGeneration,
      wire, launch, pinIndex, shown: host.state.gatewayProfile?.get(), focusedId: focus.storedId,
      shared, tileFirst, newSession: Boolean(host.state.gatewayProfile && (freshHandoff || tileFirst)),
      snapshot: shared || tileFirst || (freshHandoff && snapshot?.createdFor === intent.submissionId) ? snapshot : null,
      busyDeadline: Date.now() + BUSY_DEADLINE_MS });
    if (tileGap && (!snapshot.unlisted || !liveCreate(target))) return null;
    return liveSend(target) && origin?.present(target) ? ledger.start(target) : null;
  }
  function observeCancel(gateway, receiver, [method, params]) {
    if (receiver !== gateway || (method !== 'prompt.cancel' && method !== 'session.interrupt') || !validId(params?.session_id)
      || !active || !isPortal() || routeCovered() || !attachment?.socketGeneration
      || gateway !== host.getGateway() || gateway.sessionWire !== 'canonical' || gateway.connectionState !== 'open') return;
    const source = readSource();
    if (!localSendSource(source) || (params.profile != null && params.profile !== source.profile)) return;
    if (method === 'session.interrupt') {
      for (const [key, intent] of intents) {
        if (intent.socketGeneration !== attachment.socketGeneration || !sameSource(intent.source, source)) continue;
        if (!FRESH_DRAFT.test(intent.draftScope)) {
          if (intent.startedRuntimeId === params.session_id) intents.delete(key);
          continue;
        }
        // Stop can precede submit while attachments upload. Only the later
        // request binds this draft to a runtime, not focus or the moved journal.
        const interrupted = intent.interruptedRuntimes ??= new Set();
        interrupted.add(params.session_id);
        if (interrupted.size > 32) intents.delete(key);
      }
      ledger.interrupt(source, params.session_id, params.execution_generation);
      return;
    }
    if (!validId(params.admission_id)) return;
    // A native cancel names an admission, not just the running chat. Retire
    // at offer time, also fencing an original submit receipt still in flight.
    if (cancelled.size < 4096) cancelled.add(cancelKey(source, params.session_id, params.admission_id));
    ledger.cancel(source, params.session_id, params.admission_id);
  }
  function canNormalizeTip(previous, next) {
    const proof = snapshot;
    if (!proof || proof.requested !== previous || next !== proof.storedId || previous === next) return false;
    try {
      flushDomFences();
      const source = readSource(), focus = readFocus(), gateway = host.getGateway();
      if (!active || !isPortal() || routeCovered() || !localSendSource(source) || source.profile !== proof.profile
        || !sameOwner(focus.owner, source) || focus.runtimeId !== proof.runtimeId || focus.storedId !== next
        || !attachment?.socketGeneration || attachment.gateway !== gateway || gateway.connectionState !== 'open'
        || gateway.sessionWire !== 'canonical' || !currentLaunch(gateway, source)) return false;
      const row = bindPinIndex(source)?.lookup(next);
      return snapshot === proof && row?.kind === 'unique_live' && row.listed && row.liveId === previous && row.id === next;
    } catch { return false; }
  }
  function fenceSends() {
    lifecycle += 1;
    intents.clear(); busy.clear(); origin?.reset?.();
    ledger.fence();
  }
  function invalidateSends() {
    tile = opening = snapshot = null;
    fenceSends();
  }
  function invalidateSource() {
    sourceEpoch += 1;
    served.clear();
    pinnedAttachments.clear();
    invalidateSends();
    ledger.reset();
  }
  function flushDomFences() {
    const records = routeWatch?.takeRecords?.();
    if (records?.length) invalidateSends();
  }
  function reconcile() {
    const prior = attachment;
    attachment = null;
    prior?.detach();
    invalidateSource();
    if (!active || !isPortal()) return;
    try {
      const gateway = host.getGateway();
      if (!gateway || gateway.connectionState !== 'open' || !localSendSource(readSource())) return;
      const descriptor = Object.getOwnPropertyDescriptor(gateway, 'request');
      if (descriptor && !Object.hasOwn(descriptor, 'value')) return;
      const original = gateway.request;
      if (typeof original !== 'function') return;
      function request(...args) {
        let action, opened;
        try {
          if (attachment?.request === request) {
            action = capture(gateway, this, args);
            observeCancel(gateway, this, args);
            opened = observeOpen(gateway, this, args);
          }
        } catch { /* Unrecognized inputs never alter a native request. */ }
        let result;
        try { result = Reflect.apply(original, this, args); }
        catch (error) {
          if (action) ledger.retire(action);
          try { opened?.(null); } catch { /* Preserve the native error. */ }
          throw error;
        }
        if (opened) {
          const settle = value => { try { opened(value); } catch { /* Unknown attachment. */ } };
          try {
            Promise.prototype.then.call(result, settle, () => settle(null));
          } catch { settle(null); }
        }
        if (action) {
          const { target } = action;
          try {
            Promise.prototype.then.call(result, value => {
              try {
                // A contradictory native receipt cannot refresh (or leave
                // usable) the old snapshot. Require a new native attachment.
                if (target.snapshot && snapshot === target.snapshot && acceptedReceipt(target, value)
                  && (value.ref.profile_id !== snapshot.authorityProfile || value.authority_epoch !== snapshot.authorityEpoch)) {
                  pinnedAttachments.delete(target.storedId);
                  snapshot = null;
                }
                ledger.accept(action, value, proof => cancelled.size >= 4096
                  || cancelled.has(cancelKey(target, target.runtimeId, proof.admissionId)));
                if (action.consumed || action.alreadyPinned) rememberPinned(target);
              } catch { ledger.retire(action); warn('自动置顶未完成，原生发送结果不受影响。'); }
            }, error => {
              try {
                if (ledger.tracked(action) && liveSend(target)) {
                  if (isBusyRefusal(error) && Date.now() < target.busyDeadline && origin?.present(target)) {
                    const expires = target.busyDeadline + BUSY_RETRY_INTERVAL_MS;
                    ledger.park(action, expires);
                    remember(busy, target.submissionId, { target, action }, expires);
                    return;
                  }
                }
              } catch { /* A failed send must not cause a native side effect. */ }
              ledger.retire(action);
            });
          } catch { ledger.retire(action); /* Pass through incompatible return values unchanged. */ }
        }
        return result;
      }
      const replacement = descriptor ? { ...descriptor, value: request } : { value: request, configurable: true, writable: true };
      Object.defineProperty(gateway, 'request', replacement);
      let stopGateway;
      const attached = attachment = {
        gateway, request, socketGeneration: null,
        detach() {
          try { stopGateway?.(); } catch { /* Still restore request. */ }
          try {
            if (Object.getOwnPropertyDescriptor(gateway, 'request')?.value !== request) return;
            if (descriptor) Object.defineProperty(gateway, 'request', descriptor);
            else delete gateway.request;
          } catch { warn('适配层无法恢复属性，已停止其置顶副作用。'); }
        }
      };
      // Require the socket's own edges. A same-owner UI activation may change
      // the routing epoch without changing this receiver/dial at all.
      stopGateway = gateway.onState?.(state => {
        if (attachment !== attached) return;
        if (state === 'open' && typeof stopGateway === 'function') attached.socketGeneration ??= {};
        if (state !== 'open') {
          attached.socketGeneration = null; attached.launch = null; attached.launchLost = false;
          invalidateSource();
        }
      });
      if (typeof stopGateway === 'function' && gateway.connectionState === 'open') attached.socketGeneration = {};
    } catch { /* No write is safer than wrapping an unsupported gateway. */ }
  }
  function stop() {
    if (!active) return;
    active = false;
    for (const off of unsubscribers) { try { off(); } catch { /* Continue cleanup. */ } }
    unsubscribers = [];
    reconcile(); origin?.dispose(); origin = null;
  }
  return {
    start(proof) {
      if (active) return undefined;
      active = true; origin = proof;
      try {
        for (const key of ['gateway', 'connectionId']) unsubscribers.push(host.state[key].listen(reconcile));
        function ownerChanged(landing) {
          if (landing) {
            opening = snapshot = null;
            fenceSends();
          } else invalidateSends();
          if (host.getGateway() !== attachment?.gateway) reconcile();
        }
        unsubscribers.push(host.state.profile.listen(profile => ownerChanged(tile?.proof && tile.profile === profile)));
        if (host.state.gatewayProfile) {
          unsubscribers.push(host.state.focusedSessionId.listen(runtime => {
            if (tile && (!tile.proof || tile.proof.runtimeId !== runtime)) tile = null;
            if (tile) { opening = snapshot = null; fenceSends(); }
            // A cold resume first publishes null → root. Once bound, a
            // detour to another runtime must not be hidden by a round trip.
            if (snapshot && (snapshot.tile || snapshot.createdFor || snapshot.returned || snapshot.requested !== snapshot.storedId)
              && runtime !== snapshot.runtimeId) invalidateSends();
          }));
          unsubscribers.push(host.state.focusedStoredSessionId.listen((next, previous) => {
            if (tile && (!tile.proof || tile.proof.storedId !== next)) tile = null;
            // The normal create handoff publishes the selected id after the
            // snapshot. A different selection cannot inherit that attachment.
            if (canNormalizeTip(previous, next)) {
              // session.info can normalize a resumed physical tip to its root
              // without another open. Keep only the identity, never a send.
              fenceSends();
            } else if (opening || (snapshot && !(previous == null && snapshot.createdFor && next === snapshot.storedId))) {
              if (snapshot?.tile || snapshot?.createdFor) fenceSends();
              opening = snapshot = null;
            }
            if (host.getGateway() !== attachment?.gateway) reconcile();
          }));
          unsubscribers.push(host.state.focusedSessionOwner.listen((next, previous) => {
            if (!sameOwner(next, previous)) ownerChanged(tile?.proof && tile.profile === next?.profile && next.connectionId === 'local');
          }));
          unsubscribers.push(host.state.gatewayProfile.listen(shown => {
            // ensureGatewayAgent publishes the draft's shown profile between
            // middleware and create. Only this unsubmitted same-socket draft
            // may land there; never migrate an open, an ACK or a waiter.
            const draft = !opening && only([...intents.values()].filter(item => FRESH_DRAFT.test(item.draftScope)
              && item.source.profile === shown && sameOwner(item.source, readFocus().owner)
              && item.gatewayRef === host.getGateway() && item.socketGeneration === attachment?.socketGeneration));
            ownerChanged();
            if (draft) intents.set(draft.submissionId, { ...draft, lifecycle });
          }));
        }
        // Portal keeps the chat tree mounted underneath covered pages. Drop
        // send tickets on the transition, not just if the ACK happens there.
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
          const dom = routeWatch = new MutationObserver(invalidateSends);
          unsubscribers.push(() => { dom.disconnect(); routeWatch = null; });
          dom.observe(document.documentElement, { attributes: true, attributeFilter: ['data-route-covered', 'data-shell'] });
        }
        if (requireLaunch && typeof routeWatch?.takeRecords !== 'function') throw new Error('Missing native Portal fences');
        reconcile();
      }
      catch { stop(); }
      return stop;
    },
    prepareGesture(scope) {
      if (!active || !isPortal() || routeCovered() || !localSendSource(scope)) return false;
      // The SDK can report open before publishing the receiver. Reconcile
      // before arming: its source reset must discard only older gestures.
      const gateway = host.getGateway();
      if (gateway !== attachment?.gateway) reconcile();
      return attachment?.socketGeneration && attachment.gateway === gateway && gateway.connectionState === 'open'
        && gateway.sessionWire === 'canonical' && (!requireLaunch || currentLaunch(gateway, scope));
    },
    beforeSubmit(draft) {
      try {
        flushDomFences();
        if (active && isPortal() && !routeCovered()) {
          if (host.getGateway() !== attachment?.gateway) reconcile();
          const intent = origin?.take();
          if (attachment?.socketGeneration && intent) {
            let pinIndex;
            try { pinIndex = bindPinIndex(intent.source); } catch { /* Try binding at the native request. */ }
            if (!tile) rejoinPinned(intent, pinIndex);
            remember(intents, intent.submissionId, { ...intent, tile: takeTile(intent, pinIndex), pinIndex, lifecycle, sourceEpoch,
              gatewayRef: attachment.gateway, socketGeneration: attachment.socketGeneration });
          }
        }
      } catch { /* Middleware must always return the original draft. */ }
      return draft;
    },
    stop
  };
}

export default {
  id: 'better-session-panel',
  name: '更好的会话面板',
  description: '普通发送获接纳后，将未置顶会话追加到原生置顶末尾。',
  register(ctx) {
    if (typeof ctx.register !== 'function' || typeof ctx.onDispose !== 'function' || typeof usePortalShell !== 'function') return;
    if (!sourceNames.every(key => typeof host.state?.[key]?.get === 'function' && typeof host.state[key].listen === 'function')) return;
    if (typeof host.getGateway !== 'function' || typeof host.sessions?.pin !== 'function'
      || !['focusedSessionId', 'focusedStoredSessionId', 'focusedSessionOwner'].every(key => typeof host.state[key]?.get === 'function')) return;
    let enabled = true;
    const send = createV1SendObserver({ requireLaunch: true });
    function Contribution() {
      const portal = usePortalShell() && nativeDesktop();
      useLayoutEffect(() => {
        if (!portal || !enabled) return;
        try { return send.start(createComposerOrigin(document, readFocus, readSource, send.prepareGesture)); } catch { return undefined; }
      }, [portal]);
      return null;
    }
    ctx.onDispose(() => { enabled = false; send.stop(); });
    ctx.register({ id: 'send-observer', area: TITLEBAR_AREAS.center, render: Contribution });
    ctx.register({ id: 'send-adapter', area: COMPOSER_AREAS.middleware, data: { handler: send.beforeSubmit } });
  }
};
