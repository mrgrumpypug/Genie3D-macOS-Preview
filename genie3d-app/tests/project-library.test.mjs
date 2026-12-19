import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

function setup(fetch, oldEntries = []) {
  const storage = new Map([['genie3d:project_library_v1', JSON.stringify(oldEntries)]]);
  const localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  const compile = file => ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const library = {};
  vm.runInNewContext(compile('../src/store/useProjectLibraryStore.ts'), { exports: library, localStorage, FormData, fetch,
    require: () => ({ create }) });
  const exports = {};
  vm.runInNewContext(compile('../src/store/useProjectStore.ts'), { exports, Blob, File, URL, FormData, fetch, console,
    setTimeout, clearTimeout, crypto, Date,
    require: name => name === 'zustand' ? { create } : name.includes('useProjectLibraryStore') ? library : { isTauri: () => false },
  });
  return { library: library.useProjectLibraryStore, project: exports.useProjectStore, storage };
}

test('last-opened activity persists through background refresh without changing file timestamps', async () => {
  const entry = { id: 'a', path: 'C:/fixture/a.genie3d', name: 'A', createdAt: 1, modifiedAt: 2 };
  const { library, storage } = setup(async () => ({ ok: true, json: async () => ({ projects: [entry] }) }));
  library.setState({ projects: [entry] }); library.getState().touch(entry.path);
  const opened = library.getState().projects[0].lastOpenedAt;
  assert.ok(opened > 2); await library.getState().refresh();
  assert.equal(library.getState().projects[0].lastOpenedAt, opened);
  assert.equal(library.getState().projects[0].modifiedAt, 2);
  assert.equal(JSON.parse(storage.get('genie3d:project_library_v2'))[0].lastOpenedAt, opened);
});

test('group collections remain one library entry when their editable children are opened', async () => {
  const path = 'C:\\Projects\\Groups\\00000000-0000-0000-0000-000000000001\\group.genie3d-group.json';
  const entry = { id: path.toLowerCase(), path, kind: 'group', groupId: '00000000-0000-0000-0000-000000000001', name: 'Dataset' };
  const { library } = setup(async () => ({ ok: true, json: async () => ({ projects: [entry] }) }));
  await library.getState().refresh();
  library.getState().remember(path.replace('group.genie3d-group.json', 'items\\item\\attempt-0001\\project.genie3d'));
  assert.equal(library.getState().projects.length, 1);
  assert.equal(library.getState().projects[0].kind, 'group');
  library.getState().remember('C:\\Projects\\Independent.genie3d');
  assert.equal(library.getState().projects.length, 2);
});

test('group library entries normalize snake_case metadata and infer groupId from path while remember skips any Groups child', async () => {
  const path = 'C:\\Projects\\Groups\\d72b6d28\\group.genie3d-group.json';
  const entry = {
    id: path.toLowerCase(),
    path,
    kind: 'group',
    name: 'Warhammer soldier',
    item_count: 5,
    thumbnail_url: 'http://127.0.0.1:8765/project/library/thumbnail?path=foo',
  };
  const { library } = setup(async () => ({ ok: true, json: async () => ({ projects: [entry] }) }));
  await library.getState().refresh();
  const [group] = library.getState().projects;
  assert.equal(group.groupId, 'd72b6d28');
  assert.equal(group.group_id, 'd72b6d28');
  assert.equal(group.itemCount, 5);
  assert.equal(group.item_count, 5);
  assert.equal(group.thumbnailUrl, entry.thumbnail_url);
  library.getState().remember('C:\\Projects\\Groups\\d72b6d28\\items\\item-1\\attempt-0001\\project.genie3d');
  assert.equal(library.getState().projects.length, 1);
});

test('legacy placeholder names never become projects; missing files disappear on refresh', async () => {
  const state = setup(async () => ({ ok: true, json: async () => ({ projects: [] }) }), [{ name: 'Vintage Robot', id: 'vintage-robot' }]);
  assert.equal(state.library.getState().projects.length, 0);
  state.library.getState().remember('C:\\Projects\\Missing.genie3d');
  await state.library.getState().refresh('C:\\Projects');
  assert.equal(state.library.getState().projects.length, 0);
  assert.equal(state.storage.has('genie3d:project_library_v1'), false);
});

test('same names in separate directories stay distinct and rename/delete target paths', async () => {
  const calls = [];
  const { library } = setup(async (url, options) => {
    calls.push([url, options.body.get('path')]);
    return { ok: true, json: async () => url.endsWith('/rename')
      ? { id: 'c:\\one\\renamed.genie3d', path: 'C:\\one\\Renamed.genie3d', name: 'Renamed' }
      : { trash_path: 'C:\\two\\.trash\\Chair.genie3d' } };
  });
  library.getState().remember('C:\\one\\Chair.genie3d');
  library.getState().remember('C:\\two\\Chair.genie3d');
  assert.equal(library.getState().projects.length, 2);
  const first = library.getState().projects.find(p => p.path.includes('one'));
  await library.getState().renameProject(first, 'Renamed');
  assert.equal(calls[0][1], first.path);
  await library.getState().deleteProject(library.getState().projects.find(p => p.path.includes('two')));
  assert.equal(library.getState().projects.length, 1);
  assert.equal(library.getState().projects[0].name, 'Renamed');
});

test('new project clears old document identity and export while preserving the chosen folder', () => {
  const { project } = setup(async () => { throw new Error('unexpected'); });
  project.setState({ projectName: 'Old project', projectFilePath: 'C:\\Projects\\Old.genie3d', projectPath: 'C:\\Projects',
    conceptIterations: [{ id: 'old' }], meshVersions: [{ id: 'old' }], isDirty: true, activeMeshBlobSupplier: () => new Blob(['old']), exportResult: { path: 'old.stl' } });
  project.getState().clearProjectSession();
  assert.equal(project.getState().projectName, 'Untitled project');
  assert.equal(project.getState().projectFilePath, '');
  assert.equal(project.getState().projectPath, 'C:\\Projects');
  assert.equal(project.getState().conceptIterations.length, 0);
  assert.equal(project.getState().meshVersions.length, 0);
  assert.equal(project.getState().activeMeshBlobSupplier, null);
  assert.equal(project.getState().exportResult, null);
  assert.equal(project.getState().isDirty, false);
});

test('successful save records its real path and saving again does not create another name', async () => {
  const paths = [];
  const { project, library } = setup(async (url, options) => {
    if (url.endsWith('/format')) return { ok: true, json: async () => ({ format_version: 2 }) };
    if (url.includes('/autosave/discard')) return { ok: true, json: async () => ({ status: 'ok' }) };
    assert.ok(url.endsWith('/save'));
    paths.push(options.body.get('destination_path'));
    return { ok: true, json: async () => ({ status: 'ok', path: paths.at(-1), manifest: { format_version: 2 } }) };
  });
  project.setState({ projectName: 'Sculpture', projectPath: 'C:\\Projects', isDirty: true });
  assert.equal(await project.getState().saveProject(), true);
  await project.getState().checkCollision();
  assert.equal(project.getState().collisionWarning, null);
  assert.equal(await project.getState().saveProject(), true);
  assert.equal(paths[0], paths[1]);
  assert.equal(library.getState().projects.length, 1);
  assert.equal(project.getState().projectFilePath, paths[0]);
});

test('restoring photos and inspecting existing versions leaves a saved project clean', () => {
  const { project } = setup(async () => { throw new Error('unexpected'); });
  project.setState({ projectName: 'Saved', conceptIterations: [{ id: 'one' }, { id: 'two' }],
    meshVersions: [{ id: 'mesh-one' }, { id: 'mesh-two' }], activeConceptId: 'one', activeMeshId: 'mesh-one',
    isDirty: false, currentRevision: 10, savedRevision: 10 });
  const files = [new File(['one'], 'one.jpg'), new File(['two'], 'two.jpg')];
  project.getState().setMultiFiles(files, { restored: true });
  project.getState().setActiveConceptId('one');
  project.getState().setActiveConceptId('two');
  project.getState().setActiveMeshId('mesh-two');
  project.getState().setProjectName('Saved.genie3d');
  project.getState().updateMeshCamera('mesh-two', { position: [0, 1, 2], target: [0, 0, 0], zoom: 1 });
  assert.equal(project.getState().isDirty, false);
  assert.equal(project.getState().currentRevision, 10);
  assert.equal(project.getState().activeMeshId, 'mesh-two');
  project.getState().setMultiFiles([...files]);
  assert.equal(project.getState().isDirty, false);
  project.getState().setMultiFiles([...files, new File(['new'], 'new.jpg')]);
  assert.equal(project.getState().isDirty, false, 'unchanged imported photos are retained separately without a save warning');
  project.getState().markClean();
  project.getState().setProjectName('Renamed');
  assert.equal(project.getState().isDirty, true, 'a real rename must still require saving');
  project.getState().markClean();
  project.getState().recordSculptEdit(10, 'stroke');
  assert.equal(project.getState().isDirty, true, 'geometry edits must still require saving');
});
