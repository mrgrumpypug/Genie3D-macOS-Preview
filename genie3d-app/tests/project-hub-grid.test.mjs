import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const compile = file => ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function nodes(tree) {
  const result = [];
  function visit(node) {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    result.push(node);
    visit(node.props?.children);
  }
  visit(tree);
  return result;
}

function textContent(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (!node || typeof node !== 'object') return '';
  return textContent(node.props?.children);
}

function loadProjectHub({ viewMode = 'grid', projects = [], sessions = [], activeSessionId = '', projectState = {}, fetchImpl } = {}) {
  const defaultProjectState = {
    projectName: 'Untitled project',
    projectFilePath: '',
    projectPath: 'C:\\Projects',
    meshVersionsCount: 0,
    recoveredSession: null,
    activeConceptId: null,
    conceptIterations: [],
    activeMeshId: null,
    meshVersions: [],
    sourceAsset: null,
    multiFiles: null,
    cutterProject: null,
    isSaving: false,
    checkAutosaveRecovery: async () => {},
    restoreAutosavedSession: async () => {},
    discardAutosavedSession: async () => {},
    clearProjectSession: () => {},
    requestAction: async () => true,
    ...projectState,
  };
  let currentViewMode = viewMode;
  const libraryState = {
    projects,
    trashItems: [],
    trashCount: 0,
    get viewMode() { return currentViewMode; },
    sortOption: 'recent',
    searchQuery: '',
    setViewMode: next => { currentViewMode = next; },
    setSortOption: () => {},
    refresh: async () => {},
    renameProject: async () => ({}),
    deleteProject: async () => '',
    restoreTrash: async () => ({}),
    emptyTrash: async () => {},
    error: null,
  };
  const sessionsState = { sessions, activeId: activeSessionId };
  const mediaState = {
    items: [],
    selectedIds: [],
    selectionResetVersion: 0,
    refresh: async () => {},
    setSelection: () => {},
    clearSelection: () => {},
    deleteItem: async () => {},
    loadSelectedIntoOmnibox: async () => 0,
    loadItemIntoOmnibox: async () => {},
    importFiles: async () => {},
  };
  const dispatched = [];
  const fetchCalls = [];
  let lastViewControlsProps = null;
  const jsx = (type, props) => ({ type, props });
  const previewModule = {};
  vm.runInNewContext(compile('../src/components/Shell/projectHubPreview.ts'), { exports: previewModule });
  const exports = {};
  const stateSlots = [];
  let hookCursor = 0;
  const ReactMock = {
    useState: init => {
      const idx = hookCursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init;
      const setState = next => {
        stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next;
      };
      return [stateSlots[idx], setState];
    },
    useRef: init => {
      const idx = hookCursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = { current: init };
      return stateSlots[idx];
    },
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'hub-test',
  };
  const useProjectStore = Object.assign(selector => selector ? selector(defaultProjectState) : defaultProjectState, {
    getState: () => defaultProjectState,
    setState: () => {},
  });
  const useProjectSessions = selector => selector(sessionsState);
  const useProjectLibraryStore = () => libraryState;
  const useMediaLibraryStore = Object.assign(() => mediaState, { getState: () => mediaState });
  const useDevStore = selector => selector({ experimentalDocumentDock: false });

  vm.runInNewContext(compile('../src/components/Shell/ProjectHubContent.tsx'), {
    exports,
    fetch: async (url, init) => {
      fetchCalls.push(url);
      if (fetchImpl) return fetchImpl(url, init);
      return { ok: true, json: async () => ({ id: '', path: '', status: 'COMPLETED', items: [] }) };
    },
    window: { dispatchEvent: event => dispatched.push(event), addEventListener() {}, removeEventListener() {}, setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, innerHeight: 900, innerWidth: 1400 },
    document: { body: {} },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    Event: class Event { constructor(type) { this.type = type; } },
    URL,
    Blob,
    require: name => {
      if (name === 'react') return { default: ReactMock, ...ReactMock };
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' };
      if (name === 'react-dom') return { createPortal: child => child };
      if (name === 'framer-motion') return { motion: { div: 'motion-div' }, useReducedMotion: () => true };
      if (name.includes('useProjectLibraryStore')) return { useProjectLibraryStore };
      if (name.includes('useProjectStore')) return { useProjectStore };
      if (name.includes('projectSessions')) return { useProjectSessions, generationQueue: { cancel: () => {} } };
      if (name.includes('useMediaLibraryStore')) return { useMediaLibraryStore };
      if (name.includes('useDevStore')) return { useDevStore };
      if (name.includes('LibraryBrowserControls')) return {
        LibraryViewControls: props => {
          if (props.label === 'Projects') lastViewControlsProps = props;
          return null;
        },
        ExpandedLibraryDialog: () => null,
      };
      if (name.includes('LibrarySearchHeader')) return { LibrarySearchHeader: () => null };
      if (name.includes('libraryView')) return { sortLibraryItems: items => items, filterLibraryItems: items => items };
      if (name.includes('mediaSelectionGesture')) return { createMediaSelectionGesture: () => ({ start() {}, consumeClick() {}, cancel() {}, dispose() {}, isSelecting: () => false }) };
      if (name.includes('mediaLibraryInteractions')) return { MEDIA_LIBRARY_DRAG_TYPE: 'media', mediaDragIds: () => [], nextMediaSelection: () => ({ selectedIds: [], anchorId: null }) };
      if (name.includes('projectHubPreview')) return previewModule;
      if (name.includes('documents/registry')) return { openDocument: async () => {}, mediaDocument: () => ({}) };
      return {};
    },
  });

  const render = () => {
    hookCursor = 0;
    return exports.ProjectHubContent({});
  };
  const tree = render();
  return {
    exports: { ...exports, ...previewModule },
    tree,
    render,
    dispatched,
    fetchCalls,
    getViewControls: () => lastViewControlsProps,
    getViewMode: () => currentViewMode,
  };
}

function makeSession(id, docOverrides = {}, workspace = {}, status = 'idle') {
  const doc = {
    projectName: 'Panda with a hat, miniature',
    projectFilePath: '',
    activeConceptId: null,
    conceptIterations: [],
    activeMeshId: null,
    meshVersions: [],
    sourceAsset: { url: 'blob:panda-source', byteSize: 100 },
    multiFiles: null,
    meshVersionsCount: 0,
    cutterProject: null,
    ...docOverrides,
  };
  return {
    id,
    status,
    queueOrder: 0,
    progress: 0,
    reason: '',
    workspace,
    project: { getState: () => doc },
  };
}

test('grid mode renders active unsaved project as a folder tile inside project-grid-container with no list row', () => {
  const session = makeSession('sess-1', { projectName: 'Panda with a hat, miniature' }, { cutoutUrl: 'blob:panda-cutout' });
  const saved = [{ id: 'p1', path: 'C:\\Projects\\Van.genie3d', name: 'IMG 0654', modifiedAt: 100 }];
  const { tree, dispatched } = loadProjectHub({ viewMode: 'grid', projects: saved, sessions: [session], activeSessionId: 'sess-1' });
  const all = nodes(tree);

  const listRows = all.filter(n => typeof n.props?.className === 'string' && n.props.className.includes('project-session-row'));
  assert.equal(listRows.length, 0, 'grid mode must not render live session as a list-view row');

  const grid = all.find(n => n.props?.className === 'project-grid-container');
  assert.ok(grid, 'grid container must be rendered');

  const gridNodes = nodes(grid);
  const sessionTile = gridNodes.find(n => typeof n.props?.className === 'string' && n.props.className.includes('project-session-tile'));
  assert.ok(sessionTile, 'unsaved session must render as a grid tile inside project-grid-container');
  assert.match(sessionTile.props.className, /\bproject-grid-tile\b/);
  assert.match(sessionTile.props.className, /\bis-active\b/);
  assert.match(sessionTile.props.className, /\bis-unsaved\b/);

  const tileNodes = nodes(sessionTile);
  assert.ok(tileNodes.some(n => n.props?.className === 'futuristic-folder-container'));
  assert.ok(tileNodes.some(n => n.props?.className === 'folder-tab'));
  assert.ok(tileNodes.some(n => n.props?.className === 'folder-body'));
  const badge = tileNodes.find(n => typeof n.props?.className === 'string' && n.props.className.includes('folder-status-badge'));
  assert.ok(badge);
  assert.equal(textContent(badge), 'Unsaved');
  const title = tileNodes.find(n => n.props?.className === 'project-grid-title');
  assert.equal(textContent(title), 'Panda with a hat, miniature');
  const subject = tileNodes.find(n => typeof n.type === 'function' && n.type.name === 'LiveFolderSubject');
  assert.ok(subject);
  assert.equal(subject.props.url, 'blob:panda-cutout');

  sessionTile.props.onClick();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].detail, 'sess-1');
});

test('grid mode still renders unsaved project card when there are zero saved projects', () => {
  const session = makeSession('sess-only', { projectName: 'Brand new draft' }, { composerPrompt: 'a dragon' });
  const { tree } = loadProjectHub({ viewMode: 'grid', projects: [], sessions: [session], activeSessionId: 'sess-only' });
  const all = nodes(tree);
  const projectEmptyStates = all.filter(n => n.props?.className === 'drawer-empty-search' && /No (saved )?projects/.test(textContent(n)));
  assert.equal(projectEmptyStates.length, 0);
  const grid = all.find(n => n.props?.className === 'project-grid-container');
  assert.ok(grid);
  assert.ok(nodes(grid).some(n => typeof n.props?.className === 'string' && n.props.className.includes('project-session-tile')));
});

test('list mode keeps rendering active unsaved project as a list row inside project-list-container', () => {
  const session = makeSession('sess-list', { projectName: 'Panda with a hat, miniature' });
  const saved = [{ id: 'p1', path: 'C:\\Projects\\Van.genie3d', name: 'IMG 0654', modifiedAt: 100 }];
  const { tree } = loadProjectHub({ viewMode: 'list', projects: saved, sessions: [session], activeSessionId: 'sess-list' });
  const all = nodes(tree);

  const list = all.find(n => n.props?.className === 'project-list-container');
  assert.ok(list, 'list container must be rendered in list mode');
  const sessionRow = nodes(list).find(n => typeof n.props?.className === 'string' && n.props.className.includes('project-session-row'));
  assert.ok(sessionRow, 'live session must render inside project-list-container');
  assert.match(sessionRow.props.className, /\bis-active\b/);
  assert.ok(nodes(sessionRow).some(n => n.props?.className === 'project-session-unsaved' && textContent(n) === 'Unsaved'));
  assert.equal(all.filter(n => n.props?.className === 'project-grid-container').length, 0);
});

test('grid mode renders running spinner and queued status badges cleanly inside folder-body', () => {
  const running = makeSession('sess-run', { projectName: 'Generating' }, {}, 'running');
  const queued = makeSession('sess-queue', { projectName: 'Queued' }, {}, 'queued');
  const { tree } = loadProjectHub({ viewMode: 'grid', projects: [], sessions: [running, queued], activeSessionId: 'sess-run' });
  const tiles = nodes(tree).filter(n => typeof n.props?.className === 'string' && n.props.className.includes('project-session-tile'));
  assert.equal(tiles.length, 2);
  assert.ok(nodes(tiles[0]).some(n => n.props?.className === 'project-generation-spinner'));
  const queuedBadge = nodes(tiles[1]).find(n => typeof n.props?.className === 'string' && n.props.className.includes('is-queued'));
  assert.equal(textContent(queuedBadge), 'On hold');
});

test('standalone in-memory unsaved fallback renders as a folder tile in grid mode', () => {
  const { tree } = loadProjectHub({
    viewMode: 'grid',
    projects: [],
    sessions: [],
    projectState: { projectName: 'Sculpt Draft', meshVersionsCount: 1 },
  });
  const grid = nodes(tree).find(n => n.props?.className === 'project-grid-container');
  assert.ok(grid);
  const tile = nodes(grid).find(n => typeof n.props?.className === 'string' && n.props.className.includes('project-session-tile'));
  assert.ok(tile);
  assert.equal(textContent(nodes(tile).find(n => n.props?.className === 'project-grid-title')), 'Sculpt Draft');
});

test('resolveLiveProjectPreview selects highest-fidelity subject preview with safe fallbacks', () => {
  const { exports: { resolveLiveProjectPreview } } = loadProjectHub();
  const base = {
    activeConceptId: null,
    conceptIterations: [],
    activeMeshId: null,
    meshVersions: [],
    sourceAsset: null,
    multiFiles: null,
    cutterProject: null,
  };
  const drawingBlob = new Blob(['drawing']);
  assert.equal(resolveLiveProjectPreview({ ...base, cutterProject: { images: { drawing: { blob: drawingBlob } } } }).blob, drawingBlob);
  assert.equal(resolveLiveProjectPreview(base, { cutoutUrl: 'blob:cutout', imageUrl: 'blob:img' }).url, 'blob:cutout');
  assert.equal(resolveLiveProjectPreview({
    ...base,
    activeConceptId: 'c1',
    conceptIterations: [{ id: 'c1', url: 'blob:c1' }, { id: 'c2', url: 'blob:c2' }],
  }).url, 'blob:c1');
  assert.equal(resolveLiveProjectPreview({
    ...base,
    activeMeshId: 'm2',
    meshVersions: [{ id: 'm1', previewUrl: 'blob:m1' }, { id: 'm2' }],
  }).url, 'blob:m1');
  assert.equal(resolveLiveProjectPreview({ ...base, sourceAsset: { url: 'blob:src', byteSize: 10 } }).url, 'blob:src');
  const photo = new Blob(['photo']);
  assert.equal(resolveLiveProjectPreview({ ...base, multiFiles: [photo] }).blob, photo);
  const empty = resolveLiveProjectPreview(base);
  assert.equal(empty.url, undefined);
  assert.equal(empty.blob, undefined);
});

const sampleGroupResponse = {
  id: 'grp-warhammer',
  name: 'Warhammer soldier',
  path: 'C:\\Projects\\Groups\\grp-warhammer\\group.genie3d-group.json',
  directory: 'C:\\Projects\\Groups\\grp-warhammer',
  status: 'COMPLETED',
  total: 2,
  items: [
    {
      id: 'item-1',
      name: 'Warhammer soldier — cracked black helmet',
      kind: 'prompt',
      status: 'SUCCEEDED',
      phase: 'mesh',
      progress: 1,
      stage: 'Saved',
      attempt: 1,
      result: { project: 'items/item-1/attempt-0001/project.genie3d', preview: 'items/item-1/attempt-0001/preview.png' },
    },
    {
      id: 'item-2',
      name: 'Warhammer soldier — bronze visor',
      kind: 'prompt',
      status: 'CONCEPT_READY',
      phase: 'concepts',
      progress: 1,
      stage: 'Concept image ready',
      attempt: 1,
      result: { phase: 'concepts', preview: 'items/item-2/attempt-0001/preview.png' },
    },
  ],
};

const sampleGroupProject = {
  id: 'c:\\projects\\groups\\grp-warhammer\\group.genie3d-group.json',
  path: 'C:\\Projects\\Groups\\grp-warhammer\\group.genie3d-group.json',
  name: 'Warhammer soldier',
  kind: 'group',
  groupId: 'grp-warhammer',
  itemCount: 2,
  modifiedAt: 200,
};

test('list mode renders group projects as expandable folders without GROUP badge and dispatches genie:open-group-item on child click', async () => {
  const hub = loadProjectHub({
    viewMode: 'list',
    projects: [sampleGroupProject],
    fetchImpl: async () => ({ ok: true, json: async () => sampleGroupResponse }),
  });

  const initialNodes = nodes(hub.tree);
  assert.equal(
    initialNodes.filter(n => typeof n.props?.className === 'string' && n.props.className.includes('batch-group-badge')).length,
    0,
    'noisy GROUP text badge must be removed',
  );
  const folderRow = initialNodes.find(n => typeof n.props?.className === 'string' && n.props.className.includes('project-folder-row'));
  assert.ok(folderRow, 'group project must render as an expandable folder row in list mode');
  assert.equal(folderRow.props['aria-expanded'], false);
  assert.equal(
    nodes(folderRow).filter(n => typeof n.props?.className === 'string' && n.props.className.includes('project-folder-chevron')).length,
    0,
    'redundant chevron arrow next to folder must not be rendered',
  );
  const closedGlyph = nodes(folderRow).find(n => typeof n.type === 'function' && n.type.name === 'GroupFolderGlyph');
  assert.ok(closedGlyph);
  assert.equal(Boolean(closedGlyph.props.open), false, 'closed folder row must render closed folder icon');
  assert.ok(nodes(folderRow).some(n => n.props?.className === 'sidebar-section-count' && textContent(n) === '2'));

  // Clicking folder row expands inline and fetches /batches/{groupId}, NEVER dispatching genie:open-batch.
  folderRow.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hub.dispatched.length, 0, 'clicking group folder in list mode must not dispatch genie:open-batch');
  assert.equal(hub.fetchCalls.length, 1);
  assert.match(hub.fetchCalls[0], /\/batches\/grp-warhammer\?offset=0&limit=200$/);

  const expandedNodes = nodes(hub.render());
  const expandedRow = expandedNodes.find(n => typeof n.props?.className === 'string' && n.props.className.includes('project-folder-row'));
  const openGlyph = nodes(expandedRow).find(n => typeof n.type === 'function' && n.type.name === 'GroupFolderGlyph');
  assert.ok(openGlyph);
  assert.equal(openGlyph.props.open, true, 'expanded folder row must render open folder icon');
  const childRows = expandedNodes.filter(n => typeof n.props?.className === 'string' && n.props.className.includes('project-group-child-row'));
  assert.equal(childRows.length, 2);

  // Click SUCCEEDED child -> dispatches genie:open-group-item with projectPath.
  childRows[0].props.onClick();
  assert.equal(hub.dispatched.length, 1);
  assert.equal(hub.dispatched[0].type, 'genie:open-group-item');
  assert.deepEqual({ ...hub.dispatched[0].detail }, {
    groupId: 'grp-warhammer',
    itemId: 'item-1',
    projectPath: 'C:\\Projects\\Groups\\grp-warhammer/items/item-1/attempt-0001/project.genie3d',
    status: 'SUCCEEDED',
    phase: 'mesh',
  });

  // Click CONCEPT_READY child -> dispatches genie:open-group-item without projectPath.
  childRows[1].props.onClick();
  assert.equal(hub.dispatched.length, 2);
  assert.deepEqual({ ...hub.dispatched[1].detail }, {
    groupId: 'grp-warhammer',
    itemId: 'item-2',
    projectPath: undefined,
    status: 'CONCEPT_READY',
    phase: 'concepts',
  });
});

test('grid mode drills into group folder first (A2), renders back header + child cards, opens item on click, and expands on switch to list mode', async () => {
  const hub = loadProjectHub({
    viewMode: 'grid',
    projects: [sampleGroupProject],
    fetchImpl: async () => ({ ok: true, json: async () => sampleGroupResponse }),
  });

  const rootNodes = nodes(hub.tree);
  const groupTile = rootNodes.find(n => typeof n.props?.className === 'string' && n.props.className.includes('project-group-tile'));
  assert.ok(groupTile, 'root grid must render group folder tile');
  assert.ok(nodes(groupTile).some(n => typeof n.props?.className === 'string' && n.props.className.includes('is-count') && textContent(n) === '2'));

  // Clicking group folder tile drills INTO the folder in the sidebar first without dispatching open events.
  groupTile.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hub.dispatched.length, 0, 'grid folder click must drill in first rather than opening modal or workspace');
  assert.equal(hub.fetchCalls.length, 1);

  const drilledTree = hub.render();
  const drilledNodes = nodes(drilledTree);
  const backBtn = drilledNodes.find(n => n.props?.className === 'project-folder-back-btn');
  assert.ok(backBtn, 'drilled-in grid must show <- Projects back button');
  assert.match(textContent(backBtn), /Projects/);
  const drillTitle = drilledNodes.find(n => n.props?.className === 'project-folder-drill-name');
  assert.equal(textContent(drillTitle), 'Warhammer soldier');

  const childTiles = drilledNodes.filter(n => typeof n.props?.className === 'string' && n.props.className.includes('project-group-child-tile'));
  assert.equal(childTiles.length, 2);
  assert.ok(nodes(childTiles[0]).some(n => n.props?.className === 'folder-index-badge' && textContent(n) === '1'));
  assert.ok(nodes(childTiles[1]).some(n => typeof n.props?.className === 'string' && n.props.className.includes('is-ready') && textContent(n) === '2D'));

  // Clicking a child card dispatches genie:open-group-item.
  childTiles[0].props.onClick();
  assert.equal(hub.dispatched.length, 1);
  assert.equal(hub.dispatched[0].type, 'genie:open-group-item');
  assert.equal(hub.dispatched[0].detail.itemId, 'item-1');

  // Switching from grid to list view while drilled in returns to root list with that folder expanded.
  const controlsNode = drilledNodes.find(n => typeof n.type === 'function' && n.type.name === 'LibraryViewControls' && n.props?.label === 'Projects');
  assert.ok(controlsNode);
  controlsNode.props.onView('list');
  assert.equal(hub.getViewMode(), 'list');
  const switchedNodes = nodes(hub.render());
  const expandedFolder = switchedNodes.find(n => typeof n.props?.className === 'string' && n.props.className.includes('project-folder-row'));
  assert.ok(expandedFolder);
  assert.equal(expandedFolder.props['aria-expanded'], true);

  // Switch back to grid, drill in again, and verify <- Projects returns to root grid.
  const listControls = switchedNodes.find(n => typeof n.type === 'function' && n.type.name === 'LibraryViewControls' && n.props?.label === 'Projects');
  listControls.props.onView('grid');
  const gridAgain = nodes(hub.render());
  const tileAgain = gridAgain.find(n => typeof n.props?.className === 'string' && n.props.className.includes('project-group-tile'));
  tileAgain.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  const drilledAgain = nodes(hub.render());
  drilledAgain.find(n => n.props?.className === 'project-folder-back-btn').props.onClick();
  const backAtRoot = nodes(hub.render());
  assert.ok(backAtRoot.some(n => typeof n.props?.className === 'string' && n.props.className.includes('project-group-tile')));
  assert.equal(backAtRoot.filter(n => n.props?.className === 'project-folder-back-btn').length, 0);
});
