import * as assert from 'assert';
import * as vscode from 'vscode';
import { vi } from 'vitest';
import { CellStatusProvider } from '../../component/cellStatusBar';
import { ZeppelinSerializer } from '../../extension/notebookSerializer';
import { RELOAD_GENERATION } from '../../common/notebookReload';
import { ZeppelinKernel } from '../../extension/notebookKernel';
import { createMockCell, createMockKernel, createMockCancellationToken } from './mocks';

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Minimal mock ExtensionContext for constructing a ZeppelinKernel. */
function createMockContext(): any {
    const wsState = new Map<string, any>();
    const globalState = new Map<string, any>();
    const secrets = new Map<string, string>();

    return {
        extension: { packageJSON: { version: '0.0.0-test' } },
        subscriptions: [],
        workspaceState: {
            get: (key: string, defaultValue?: any) => wsState.has(key) ? wsState.get(key) : defaultValue,
            update: (key: string, value: any) => { wsState.set(key, value); return Promise.resolve(); },
        },
        globalState: {
            get: (key: string, defaultValue?: any) => globalState.has(key) ? globalState.get(key) : defaultValue,
            update: (key: string, value: any) => { globalState.set(key, value); return Promise.resolve(); },
            setKeysForSync: () => {},
        },
        secrets: {
            get: async (key: string) => secrets.get(key),
            store: async (key: string, value: string) => { secrets.set(key, value); },
            delete: async (key: string) => { secrets.delete(key); },
        },
    };
}

/** Minimal mock NotebookService that stubs all API calls. */
function createMockService(overrides: Record<string, any> = {}): any {
    return {
        baseURL: 'http://localhost:8080',
        listNotes: async () => ({ data: { body: [] } }),
        getInfo: async (_noteId: string) => ({ data: { body: { paragraphs: [] } } }),
        createNote: async () => ({ data: { body: 'note_new' } }),
        importNote: async () => ({ data: { body: 'note_imported' } }),
        getParagraphInfo: async (_noteId: string, _paraId: string) => ({
            data: { body: { id: 'para_001', status: 'READY', text: '%python\nprint("hello")\n' } },
        }),
        runParagraph: async () => ({ data: { body: { code: 'SUCCESS', msg: [] } } }),
        stopParagraph: async () => ({ status: 200 }),
        createParagraph: async () => ({ data: { body: 'para_new' } }),
        updateParagraphText: async () => ({ data: { body: {} } }),
        updateParagraphConfig: async () => ({ data: { body: {} } }),
        moveParagraphToIndex: async () => ({}),
        deleteParagraph: async () => ({}),
        listInterpreters: async () => ({ data: { body: [] } }),
        getInterpreterSetting: async () => ({ data: { status: 'OK', body: { status: 'READY' } } }),
        restartInterpreter: async () => ({ status: 200 }),
        stopAll: async () => ({ data: {} }),
        setHttpsAgent: () => {},
        cancelConnect: () => {},
        resetCancelToken: () => {},
        onSessionExpired: undefined as (() => void) | undefined,
        ...overrides,
    };
}

// ── Test Suite ───────────────────────────────────────────────────────────────

describe('ZeppelinKernel Test Suite', () => {

    let context: any;
    let kernel: ZeppelinKernel;

    beforeEach(() => {
        context = createMockContext();
    });

    afterEach(() => {
        try { kernel?.dispose(); } catch { /* ignore */ }
    });

    // ── Constructor & Lifecycle ──────────────────────────────────────────

    describe('constructor & lifecycle', () => {

        it('constructs without service and is inactive', () => {
            kernel = new ZeppelinKernel(context);
            assert.strictEqual(kernel.isActive(), false);
        });

        it('constructs with service having baseURL and activates', () => {
            const service = createMockService();
            kernel = new ZeppelinKernel(context, service);
            assert.strictEqual(kernel.isActive(), true);
        });

        it('has correct readonly properties', () => {
            kernel = new ZeppelinKernel(context);
            assert.strictEqual(kernel.id, 'zeppelin-notebook-kernel');
            assert.strictEqual(kernel.notebookType, 'zeppelin-notebook');
            assert.strictEqual(kernel.label, 'Zeppelin Notebook');
            assert.ok(Array.isArray(kernel.supportedLanguages));
            assert.ok(kernel.supportedLanguages.includes('python'));
        });

        it('getContext returns the extension context', () => {
            kernel = new ZeppelinKernel(context);
            assert.strictEqual(kernel.getContext(), context);
        });

        it('getController returns a controller object', () => {
            kernel = new ZeppelinKernel(context);
            const ctrl = kernel.getController();
            assert.ok(ctrl);
            assert.ok(typeof ctrl.dispose === 'function');
        });

        it('dispose deactivates and disposes controller', () => {
            const service = createMockService();
            kernel = new ZeppelinKernel(context, service);
            assert.strictEqual(kernel.isActive(), true);
            kernel.dispose();
            assert.strictEqual(kernel.isActive(), false);
        });
    });

    // ── activate / deactivate ───────────────────────────────────────────

    describe('activate / deactivate', () => {

        it('activate without service returns false', () => {
            kernel = new ZeppelinKernel(context);
            const result = kernel.activate();
            assert.strictEqual(result, false);
        });

        it('deactivate when already inactive returns false', () => {
            kernel = new ZeppelinKernel(context);
            const result = kernel.deactivate();
            assert.strictEqual(result, false);
        });

        it('deactivate after activation returns false (isActive)', () => {
            const service = createMockService();
            kernel = new ZeppelinKernel(context, service);
            assert.strictEqual(kernel.isActive(), true);
            const result = kernel.deactivate();
            // deactivate returns the isActive value after deactivation
            assert.strictEqual(result, false);
            assert.strictEqual(kernel.isActive(), false);
        });
    });

    // ── setDisplay ──────────────────────────────────────────────────────

    describe('setDisplay', () => {

        it('updates controller label, description, and detail', () => {
            kernel = new ZeppelinKernel(context);
            kernel.setDisplay('My Label', 'My Desc', 'My Detail');
            const ctrl = kernel.getController();
            assert.strictEqual(ctrl.label, 'My Label');
            assert.strictEqual(ctrl.description, 'My Desc');
            assert.strictEqual(ctrl.detail, 'My Detail');
        });

        it('handles undefined optional params', () => {
            kernel = new ZeppelinKernel(context);
            kernel.setDisplay('Label');
            const ctrl = kernel.getController();
            assert.strictEqual(ctrl.label, 'Label');
            assert.strictEqual(ctrl.description, undefined);
            assert.strictEqual(ctrl.detail, undefined);
        });
    });

    // ── getService / setService ─────────────────────────────────────────

    describe('getService / setService', () => {

        it('getService returns undefined when no service is set', () => {
            kernel = new ZeppelinKernel(context);
            // No service provided, but constructor may assign service
            // The kernel was constructed without service
            assert.strictEqual(kernel.getService(), undefined);
        });

        it('getService returns service when provided in constructor', () => {
            const service = createMockService();
            kernel = new ZeppelinKernel(context, service);
            assert.strictEqual(kernel.getService(), service);
        });
    });

    // ── isNoteSyncing ───────────────────────────────────────────────────

    describe('isNoteSyncing', () => {

        it('returns false for undefined notebook', () => {
            kernel = new ZeppelinKernel(context);
            assert.strictEqual(kernel.isNoteSyncing(undefined), false);
        });

        it('returns false for non-syncing notebook', () => {
            kernel = new ZeppelinKernel(context);
            const fakeNote = { uri: vscode.Uri.parse('file:///test.zpln'), metadata: { id: 'n1' } };
            assert.strictEqual(kernel.isNoteSyncing(fakeNote as any), false);
        });
    });

    // ── hasPendingParagraphUpdate ────────────────────────────────────────

    describe('hasPendingParagraphUpdate', () => {

        it('returns false for cell with no pending update', () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({ status: 'READY' });
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cell as any), false);
        });
    });

    // ── updateCellMetadata ──────────────────────────────────────────────

    describe('updateCellMetadata', () => {

        it('calls workspace.applyEdit and returns result', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({ status: 'READY' });
            const result = await kernel.updateCellMetadata(cell as any, { status: 'RUNNING' });
            assert.strictEqual(result, true);
        });
    });

    // ── removeCellMetadata ──────────────────────────────────────────────

    describe('removeCellMetadata', () => {

        it('calls workspace.applyEdit and returns result', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({
                status: 'READY',
                syncConflict: { text: 'remote' },
            });
            const result = await kernel.removeCellMetadata(
                cell as any, ['syncConflict']
            );
            assert.strictEqual(result, true);
        });
    });

    // ── editWithoutParagraphUpdate ──────────────────────────────────────

    describe('editWithoutParagraphUpdate', () => {

        it('executes the callback and returns its result', async () => {
            kernel = new ZeppelinKernel(context);
            let called = false;
            await kernel.editWithoutParagraphUpdate(async () => {
                called = true;
            });
            assert.strictEqual(called, true);
        });

        it('runs callback exclusively via editMutex', async () => {
            kernel = new ZeppelinKernel(context);
            const order: number[] = [];
            const p1 = kernel.editWithoutParagraphUpdate(async () => {
                order.push(1);
            });
            const p2 = kernel.editWithoutParagraphUpdate(async () => {
                order.push(2);
            });
            await Promise.all([p1, p2]);
            assert.deepStrictEqual(order, [1, 2]);
        });
    });

    // ── pollUpdateCellMetadata / applyPolledNotebookEdits ────────────────

    describe('pollUpdateCellMetadata & applyPolledNotebookEdits', () => {

        it('queues and then flushes a metadata edit', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({ status: 'READY' });

            await kernel.pollUpdateCellMetadata(cell as any, { status: 'RUNNING' });
            // The edit is queued but not yet applied
            // applyPolledNotebookEdits should flush it
            await kernel.applyPolledNotebookEdits();
            // No error means success
        });

        it('skips edits for deleted cells (index === -1)', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({ status: 'READY', index: -1 });

            await kernel.pollUpdateCellMetadata(cell as any, { status: 'RUNNING' });
            await kernel.applyPolledNotebookEdits();
            // Should not throw
        });

        it('skips edits for cells with syncConflict', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({
                status: 'READY',
                syncConflict: { text: 'remote text' },
            });

            await kernel.pollUpdateCellMetadata(cell as any, { status: 'RUNNING' });
            await kernel.applyPolledNotebookEdits();
            // Should skip without error
        });
    });

    // ── registerParagraphUpdate / unregisterParagraphUpdate ──────────────

    describe('registerParagraphUpdate / unregisterParagraphUpdate', () => {

        it('registers a cell for paragraph update', async () => {
            const service = createMockService();
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'READY' });

            await kernel.registerParagraphUpdate(cell as any);
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cell as any), true);
        });

        it('does not register if resolvingDiff is set', async () => {
            const service = createMockService();
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'READY' });
            (cell.metadata as any).resolvingDiff = true;

            await kernel.registerParagraphUpdate(cell as any);
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cell as any), false);
        });

        it('unregisters a cell from paragraph update', async () => {
            const service = createMockService();
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'READY' });

            await kernel.registerParagraphUpdate(cell as any);
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cell as any), true);

            await kernel.unregisterParagraphUpdate(cell as any);
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cell as any), false);
        });

        it('does not double-register the same cell', async () => {
            const service = createMockService();
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'READY' });

            await kernel.registerParagraphUpdate(cell as any);
            await kernel.registerParagraphUpdate(cell as any);
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cell as any), true);

            await kernel.unregisterParagraphUpdate(cell as any);
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cell as any), false);
        });
    });

    // ── listNotes / hasNote / doesNotebookExist ─────────────────────────

    describe('listNotes / hasNote / doesNotebookExist', () => {

        it('listNotes returns empty array when no service', async () => {
            kernel = new ZeppelinKernel(context);
            const notes = await kernel.listNotes();
            assert.deepStrictEqual(notes, []);
        });

        it('listNotes returns body from service', async () => {
            const service = createMockService({
                listNotes: async () => ({
                    data: { body: [{ id: 'n1', path: '/test' }] },
                }),
            });
            kernel = new ZeppelinKernel(context, service);
            const notes = await kernel.listNotes();
            assert.strictEqual(notes.length, 1);
            assert.strictEqual(notes[0].id, 'n1');
        });

        it('hasNote returns false for undefined noteId', async () => {
            kernel = new ZeppelinKernel(context);
            assert.strictEqual(await kernel.hasNote(undefined), false);
        });

        it('hasNote returns true when note exists', async () => {
            const service = createMockService({
                listNotes: async () => ({
                    data: { body: [{ id: 'n1', path: '/myNote' }] },
                }),
            });
            kernel = new ZeppelinKernel(context, service);
            assert.strictEqual(await kernel.hasNote('n1'), true);
        });

        it('hasNote returns false when note is in Trash', async () => {
            const service = createMockService({
                listNotes: async () => ({
                    data: { body: [{ id: 'n1', path: '/~Trash/myNote' }] },
                }),
            });
            kernel = new ZeppelinKernel(context, service);
            assert.strictEqual(await kernel.hasNote('n1'), false);
        });

        it('hasNote returns false when note does not exist', async () => {
            const service = createMockService({
                listNotes: async () => ({
                    data: { body: [{ id: 'n1', path: '/myNote' }] },
                }),
            });
            kernel = new ZeppelinKernel(context, service);
            assert.strictEqual(await kernel.hasNote('n2'), false);
        });

        it('doesNotebookExist returns false when inactive', async () => {
            kernel = new ZeppelinKernel(context);
            const note = { metadata: { id: 'n1' } };
            assert.strictEqual(await kernel.doesNotebookExist(note as any), false);
        });

        it('doesNotebookExist returns true when active and note exists', async () => {
            const service = createMockService({
                listNotes: async () => ({
                    data: { body: [{ id: 'n1', path: '/myNote' }] },
                }),
            });
            kernel = new ZeppelinKernel(context, service);
            const note = { metadata: { id: 'n1' } };
            assert.strictEqual(await kernel.doesNotebookExist(note as any), true);
        });
    });

    // ── stopParagraph ───────────────────────────────────────────────────

    describe('stopParagraph', () => {

        it('returns true when service responds with 200', async () => {
            const service = createMockService({
                stopParagraph: async () => ({ status: 200 }),
            });
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'RUNNING' });
            const result = await kernel.stopParagraph(cell as any);
            assert.strictEqual(result, true);
        });

        it('returns false when service responds with non-200', async () => {
            const service = createMockService({
                stopParagraph: async () => ({ status: 500 }),
            });
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'RUNNING' });
            const result = await kernel.stopParagraph(cell as any);
            assert.strictEqual(result, false);
        });
    });

    // ── getExecutionByParagraphId ───────────────────────────────────────

    describe('getExecutionByParagraphId', () => {

        it('returns undefined when no execution is tracked', () => {
            kernel = new ZeppelinKernel(context);
            assert.strictEqual(kernel.getExecutionByParagraphId('para_001'), undefined);
        });
    });

    // ── acceptRemoteCell ────────────────────────────────────────────────

    describe('acceptRemoteCell', () => {

        it('does nothing when cell has no syncConflict', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({ status: 'READY' });
            // Should not throw
            await kernel.acceptRemoteCell(cell as any);
        });

        it('replaces cells when syncConflict is present', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({
                status: 'READY',
                syncConflict: {
                    id: 'para_001',
                    status: 'READY',
                    text: '%python\nremote_code()\n',
                    config: { editorSetting: { language: 'python' } },
                },
            });
            // Should not throw — calls editWithoutParagraphUpdate → replaceNoteCells
            await kernel.acceptRemoteCell(cell as any);
        });
    });

    // ── acceptLocalCell ─────────────────────────────────────────────────

    describe('acceptLocalCell', () => {

        it('does nothing when cell has no syncConflict', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({ status: 'READY' });
            await kernel.acceptLocalCell(cell as any);
        });

        it('clears conflict and pushes text when syncConflict exists', async () => {
            let textPushed = false;
            const service = createMockService({
                getParagraphInfo: async () => ({ data: { body: { text: "remote text" } } }),
                updateParagraphText: async () => {
                    textPushed = true;
                    return { data: { body: {} } };
                },
            });
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({
                status: 'READY',
                syncConflict: { text: 'remote text' },
            });
            await kernel.acceptLocalCell(cell as any);
            assert.strictEqual(textPushed, true);
        });

        it('keeps a conflict when remote advances again while the diff is open', async () => {
            const push = vi.fn();
            kernel = new ZeppelinKernel(context, createMockService({
                getParagraphInfo: async () => ({ data: { body: { id: 'para_001', text: 'new remote' } } }),
                updateParagraphText: push,
            }));
            const cell: any = createMockCell({ syncConflict: { text: 'old remote' } });
            vi.spyOn(kernel, 'updateCellMetadata').mockImplementation(async (c, patch) => {
                Object.assign(c.metadata, patch); return true;
            });
            await kernel.acceptLocalCell(cell);
            assert.strictEqual(push.mock.calls.length, 0);
            assert.strictEqual(cell.metadata.syncConflict.text, 'new remote');
        });

        it('shows error message when pushing text fails', async () => {
            let errorShown = false;
            const origShowError = vscode.window.showErrorMessage;
            (vscode.window as any).showErrorMessage = (..._args: any[]) => {
                errorShown = true;
                return Promise.resolve(undefined);
            };

            const service = createMockService({
                getParagraphInfo: async () => ({ data: { body: { text: "remote text" } } }),
                updateParagraphText: async () => { throw new Error('Network fail'); },
            });
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({
                status: 'READY',
                syncConflict: { text: 'remote text' },
            });
            await kernel.acceptLocalCell(cell as any);
            assert.strictEqual(errorShown, true);

            (vscode.window as any).showErrorMessage = origShowError;
        });

        it('restores the conflict marker after a failed push', async () => {
            const origShowError = vscode.window.showErrorMessage;
            (vscode.window as any).showErrorMessage = () => Promise.resolve(undefined);

            kernel = new ZeppelinKernel(context, createMockService({
                getParagraphInfo: async () => ({ data: { body: { id: 'para_001', text: 'remote text' } } }),
                updateParagraphText: async () => { throw new Error('Network fail'); },
            }));
            const cell: any = createMockCell({ syncConflict: { text: 'remote text' } });
            vi.spyOn(kernel, 'updateCellMetadata').mockImplementation(async (c: any, patch: any) => {
                Object.assign(c.metadata, patch); return true;
            });
            vi.spyOn(kernel, 'removeCellMetadata').mockImplementation(async (c: any, keys: string[]) => {
                for (const k of keys) { delete c.metadata[k]; } return true;
            });
            await kernel.acceptLocalCell(cell);
            assert.notStrictEqual(cell.metadata.syncConflict, undefined);

            (vscode.window as any).showErrorMessage = origShowError;
        });
    });

    // ── updatePollingParagraphsDirect ────────────────────────────────────

    describe('updatePollingParagraphsDirect', () => {

        it('completes without error when no pending updates', async () => {
            kernel = new ZeppelinKernel(context);
            await kernel.updatePollingParagraphsDirect();
        });
    });

    // ── updateNoteMetadata ──────────────────────────────────────────────

    describe('updateNoteMetadata', () => {

        it('applies workspace edit', async () => {
            kernel = new ZeppelinKernel(context);
            const fakeNote = {
                metadata: { id: 'n1', name: 'test' },
                uri: vscode.Uri.parse('file:///tmp/test.zpln'),
            };
            const result = await kernel.updateNoteMetadata(
                fakeNote as any, { name: 'updated' }
            );
            assert.strictEqual(result, true);
        });
    });

    // ── replaceNoteCells / insertNoteCells / deleteNoteCells ─────────────

    describe('notebook cell editing', () => {

        let fakeNote: any;

        beforeEach(() => {
            kernel = new ZeppelinKernel(context);
            fakeNote = {
                metadata: { id: 'n1' },
                uri: vscode.Uri.parse('file:///tmp/test.zpln'),
            };
        });

        it('replaceNoteCells applies edit', async () => {
            const range = new vscode.NotebookRange(0, 1);
            const cellData = new vscode.NotebookCellData(
                vscode.NotebookCellKind.Code, 'code', 'python'
            );
            const result = await kernel.replaceNoteCells(fakeNote, range, [cellData]);
            assert.strictEqual(result, true);
        });

        it('insertNoteCells applies edit', async () => {
            const cellData = new vscode.NotebookCellData(
                vscode.NotebookCellKind.Code, 'code', 'python'
            );
            const result = await kernel.insertNoteCells(fakeNote, 0, [cellData]);
            assert.strictEqual(result, true);
        });

        it('deleteNoteCells applies edit', async () => {
            const range = new vscode.NotebookRange(0, 1);
            const result = await kernel.deleteNoteCells(fakeNote, range);
            assert.strictEqual(result, true);
        });
    });

    // ── editNote ────────────────────────────────────────────────────────

    describe('editNote', () => {

        it('applies multiple edit types at once', async () => {
            kernel = new ZeppelinKernel(context);
            const fakeNote = {
                metadata: { id: 'n1' },
                uri: vscode.Uri.parse('file:///tmp/test.zpln'),
            };
            const range = new vscode.NotebookRange(0, 1);
            const cellData = new vscode.NotebookCellData(
                vscode.NotebookCellKind.Code, 'code', 'python'
            );
            const result = await kernel.editNote(
                fakeNote as any,
                range, [cellData],   // replace
                0, [cellData],       // insert
                range,               // delete
                { name: 'updated' }  // metadata
            );
            assert.strictEqual(result, true);
        });

        it('handles no operations gracefully', async () => {
            kernel = new ZeppelinKernel(context);
            const fakeNote = {
                metadata: { id: 'n1' },
                uri: vscode.Uri.parse('file:///tmp/test.zpln'),
            };
            const result = await kernel.editNote(fakeNote as any);
            assert.strictEqual(result, true);
        });
    });

    // ── runParagraph ────────────────────────────────────────────────────

    describe('runParagraph', () => {

        it('returns cell output for sync execution', async () => {
            const service = createMockService({
                runParagraph: async () => ({
                    data: {
                        body: {
                            code: 'SUCCESS',
                            msg: [{ type: 'TEXT', data: 'hello world' }],
                        },
                    },
                }),
            });
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'READY' });
            const result = await kernel.runParagraph(cell as any, true);
            assert.ok(Array.isArray(result));
            assert.ok(result.length > 0);
        });

        it('returns empty array when sync result has no body', async () => {
            const service = createMockService({
                runParagraph: async () => ({ data: {} }),
            });
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'READY' });
            const result = await kernel.runParagraph(cell as any, true);
            assert.deepStrictEqual(result, []);
        });

        it('returns data for async execution', async () => {
            const service = createMockService({
                runParagraph: async () => ({ data: { status: 'OK' } }),
            });
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'READY' });
            const result = await kernel.runParagraph(cell as any, false);
            assert.deepStrictEqual(result, { status: 'OK' });
        });
    });

    // ── createNote / importNote ─────────────────────────────────────────

    describe('createNote / importNote', () => {

        it('createNote returns note id from service', async () => {
            const service = createMockService({
                createNote: async () => ({ data: { body: 'note_123' } }),
            });
            kernel = new ZeppelinKernel(context, service);
            const result = await kernel.createNote('TestNote');
            assert.strictEqual(result, 'note_123');
        });

        it('importNote returns note id from service', async () => {
            const service = createMockService({
                importNote: async () => ({ data: { body: 'note_456' } }),
            });
            kernel = new ZeppelinKernel(context, service);
            const result = await kernel.importNote({ id: 'n1' });
            assert.strictEqual(result, 'note_456');
        });
    });

    // ── Mutex properties ────────────────────────────────────────────────

    describe('mutex properties', () => {

        it('updateMutex is not locked initially', () => {
            kernel = new ZeppelinKernel(context);
            assert.strictEqual(kernel.isUpdateLocked(), false);
        });

        it('editMutex is not locked initially', () => {
            kernel = new ZeppelinKernel(context);
            assert.strictEqual(kernel.isEditLocked(), false);
        });
    });

    // ── cellStatusBar ───────────────────────────────────────────────────

    describe('cellStatusBar', () => {

        it('cellStatusBar is undefined initially', () => {
            kernel = new ZeppelinKernel(context);
            assert.strictEqual(kernel.cellStatusBar, undefined);
        });

        it('cellStatusBar can be set', () => {
            kernel = new ZeppelinKernel(context);
            const fakeStatusBar = { scheduleTracking: () => {}, dispose: () => {} };
            kernel.cellStatusBar = fakeStatusBar as any;
            assert.strictEqual(kernel.cellStatusBar, fakeStatusBar);
        });
    });

    // ── syncNote ────────────────────────────────────────────────────────

    describe('syncNote', () => {

        it('shows warning when note has no id', async () => {
            let warningShown = false;
            const origShowWarning = vscode.window.showWarningMessage;
            (vscode.window as any).showWarningMessage = (..._args: any[]) => {
                warningShown = true;
                return Promise.resolve(undefined);
            };

            kernel = new ZeppelinKernel(context);
            const fakeNote = {
                metadata: {},
                uri: vscode.Uri.parse('file:///tmp/test.zpln'),
                getCells: () => [],
            };
            await kernel.syncNote(fakeNote as any);
            assert.strictEqual(warningShown, true);

            (vscode.window as any).showWarningMessage = origShowWarning;
        });

        it('marks note as syncing during operation', async () => {
            const service = createMockService({
                getInfo: async () => ({
                    data: { body: { paragraphs: [] } },
                }),
            });
            kernel = new ZeppelinKernel(context, service);
            const fakeNote = {
                metadata: { id: 'n1', name: 'test' },
                uri: vscode.Uri.parse('file:///tmp/test.zpln'),
                getCells: () => [],
            };

            // During syncNote the note should be registered as syncing
            // After completion it should be unregistered
            await kernel.syncNote(fakeNote as any);
            assert.strictEqual(kernel.isNoteSyncing(fakeNote as any), false);
        });

        it('handles undefined serverNote gracefully', async () => {
            const service = createMockService({
                getInfo: async () => ({ status: 404 }),
            });
            kernel = new ZeppelinKernel(context, service);

            // Suppress error message
            const origShowError = vscode.window.showErrorMessage;
            (vscode.window as any).showErrorMessage = () => Promise.resolve(undefined);

            const fakeNote = {
                metadata: { id: 'n1', name: 'test' },
                uri: vscode.Uri.parse('file:///tmp/test.zpln'),
                getCells: () => [],
            };

            await kernel.syncNote(fakeNote as any);
            assert.strictEqual(kernel.isNoteSyncing(fakeNote as any), false);

            (vscode.window as any).showErrorMessage = origShowError;
        });
    });

    describe('updateParagraph structure detection (poll path)', () => {
        const LOCAL_TEXT = '%python\nprint("hello")\n';

        function setupPoll(serverParagraphs: any[], baseIds: string[], extraCellIds: string[] = []) {
            const getInfo = vi.fn(async () => ({ data: { body: { paragraphs: serverParagraphs } } }));
            kernel = new ZeppelinKernel(context, createMockService({
                getInfo,
                getParagraphInfo: async (_n: string, id: string) =>
                    ({ data: { body: { id, text: LOCAL_TEXT, status: 'READY' } } }),
            }));
            const note: any = {
                metadata: { id: 'n1', paragraphs: serverParagraphs.map(p => ({ id: p.id })) },
                isClosed: false,
            };
            const makeCell = (id: string, index: number) => {
                const c: any = createMockCell({ id, index, text: LOCAL_TEXT });
                c.notebook = note;
                return c;
            };
            const cellA = makeCell('A', 0);
            const cells = [cellA, ...extraCellIds.map((id, i) => makeCell(id, i + 1))];
            note.getCells = () => cells;
            (kernel as any)._structureBases.set(note, baseIds);
            vi.spyOn(kernel, 'updateNoteMetadata').mockImplementation(async (_n: any, patch: any) => {
                Object.assign(note.metadata, patch); return true;
            });
            vi.spyOn(kernel, 'updateCellMetadata').mockImplementation(async (c: any, patch: any) => {
                Object.assign(c.metadata, patch); return true;
            });
            return { note, cells, cellA, getInfo };
        }

        it('does not flag a conflict for remote-only additions', async () => {
            const { note, cellA } = setupPoll(
                [{ id: 'A', text: LOCAL_TEXT }, { id: 'B', text: 'added remotely' }], ['A']);
            await kernel.updateParagraph(cellA);
            assert.notStrictEqual(note.metadata.structureConflict, true);
            assert.strictEqual(cellA.metadata.syncConflict, undefined);
        });

        it('flags every matched cell on a genuine structural conflict (reorder)', async () => {
            const { note, cells, cellA } = setupPoll(
                [{ id: 'B', text: LOCAL_TEXT }, { id: 'A', text: LOCAL_TEXT }], ['A', 'B'], ['B']);
            await kernel.updateParagraph(cellA);
            assert.strictEqual(note.metadata.structureConflict, true);
            assert.notStrictEqual(cells[0].metadata.syncConflict, undefined);
            assert.notStrictEqual(cells[1].metadata.syncConflict, undefined);
        });

        it('skips the structure check while a deletion is in flight', async () => {
            // Server (getInfo) would reorder to a conflict, but a registered
            // deletion must pause the check entirely — getInfo is never fetched.
            const { note, cellA, getInfo } = setupPoll(
                [{ id: 'B', text: LOCAL_TEXT }, { id: 'A', text: LOCAL_TEXT }], ['A', 'B'], ['B']);
            note.metadata.paragraphs = [{ id: 'A' }, { id: 'B' }]; // keep local index aligned
            (kernel as any)._pendingDeletions.set(note, new Set(['X']));
            await kernel.updateParagraph(cellA);
            assert.strictEqual(getInfo.mock.calls.length, 0);
            assert.notStrictEqual(note.metadata.structureConflict, true);
            assert.strictEqual(cellA.metadata.syncConflict, undefined);
        });

        it('defers an id-less cell for retry if a deletion registers during the note fetch', async () => {
            const { note, cellA } = setupPoll(
                [{ id: 'A', text: LOCAL_TEXT }], ['A']);
            const create = vi.spyOn(kernel, 'createParagraph').mockResolvedValue({} as any);
            delete cellA.metadata.id; // brand-new local cell, not yet on the server
            // A deletion of another cell registers while the structure fetch is in flight.
            (kernel.getService() as any).getInfo = async () => {
                (kernel as any)._pendingDeletions.set(note, new Set(['other']));
                return { data: { body: { paragraphs: [{ id: 'A', text: LOCAL_TEXT }] } } };
            };
            await kernel.updateParagraph(cellA);
            assert.strictEqual(create.mock.calls.length, 0);          // deferred, not created now
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cellA), true); // kept for retry
        });

        it('defers (and keeps for retry) an existing cell while a deletion is in flight', async () => {
            const { note, cellA } = setupPoll(
                [{ id: 'A', text: LOCAL_TEXT }], ['A']);
            note.metadata.paragraphs = [{ id: 'z' }, { id: 'A' }]; // cellA.index 0 ≠ server index 1
            const move = vi.fn(async () => ({}));
            (kernel.getService() as any).moveParagraphToIndex = move;
            (kernel as any)._pendingDeletions.set(note, new Set(['z']));
            await kernel.updateParagraph(cellA); // reached directly, not via the poll map
            assert.strictEqual(move.mock.calls.length, 0);
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cellA), true);
        });

        it('flags a pre-existing remote reorder before creating an id-less cell', async () => {
            const { note, cells } = setupPoll(
                [{ id: 'B', text: LOCAL_TEXT }, { id: 'A', text: LOCAL_TEXT }], ['A', 'B'], ['B']);
            const newCell: any = createMockCell({ index: 1, text: 'brand new' });
            delete newCell.metadata.id;
            newCell.notebook = note;
            note.getCells = () => [cells[0], newCell, cells[1]]; // local A, new, B
            const create = vi.spyOn(kernel, 'createParagraph').mockResolvedValue({} as any);
            await kernel.updateParagraph(newCell);
            assert.strictEqual(create.mock.calls.length, 0);     // creation paused on conflict
            assert.strictEqual(note.metadata.structureConflict, true);
        });

        it('defers an id-less create behind an already-pending deletion (no silent base adoption)', async () => {
            const { note, cells } = setupPoll(
                [{ id: 'B', text: LOCAL_TEXT }, { id: 'A', text: LOCAL_TEXT }], ['A', 'B'], ['B']);
            const newCell: any = createMockCell({ index: 2, text: 'brand new' });
            delete newCell.metadata.id;
            newCell.notebook = note;
            note.getCells = () => [cells[0], cells[1], newCell];
            const create = vi.spyOn(kernel, 'createParagraph').mockResolvedValue({} as any);
            (kernel as any)._pendingDeletions.set(note, new Set(['D'])); // deletion already queued
            await kernel.updateParagraph(newCell);
            assert.strictEqual(create.mock.calls.length, 0);               // not created now
            assert.strictEqual(kernel.hasPendingParagraphUpdate(newCell), true); // queued for retry
        });

        it('keeps a direct id-less cell for retry when it bails on a mid-wait deletion', async () => {
            const { note, cells } = setupPoll(
                [{ id: 'B', text: LOCAL_TEXT }, { id: 'A', text: LOCAL_TEXT }], ['A', 'B'], ['B']);
            const newCell: any = createMockCell({ index: 1, text: 'brand new' });
            delete newCell.metadata.id;
            newCell.notebook = note;
            note.getCells = () => [cells[0], newCell, cells[1]]; // conflict (reorder) classification
            // A deletion registers while the conflict writer waits for the edit lock,
            // so the write is skipped — the cell must still be queued for retry.
            (kernel as any).editWithoutParagraphUpdate = async (fn: any) => {
                (kernel as any)._pendingDeletions.set(note, new Set(['z']));
                return fn();
            };
            await kernel.updateParagraph(newCell);
            assert.strictEqual(note.metadata.structureConflict, undefined); // write skipped
            assert.strictEqual(kernel.hasPendingParagraphUpdate(newCell), true); // replayed, not dropped
        });

        it('flags a conflict instead of overwriting a server clear when no base is known', async () => {
            const { note, cellA } = setupPoll([{ id: 'A', text: LOCAL_TEXT }], ['A']);
            note.metadata.paragraphs = [{ id: 'A' }]; // index aligned → no move branch
            // Server independently cleared the paragraph; cellA has no tracked base.
            (kernel.getService() as any).getParagraphInfo = async () => ({ data: { body: { id: 'A', text: '' } } });
            const push = vi.fn(async () => ({ data: { body: {} } }));
            (kernel.getService() as any).updateParagraphText = push;
            await kernel.updateParagraph(cellA);
            assert.notStrictEqual(cellA.metadata.syncConflict, undefined); // conflict, not silent push
            assert.strictEqual(push.mock.calls.length, 0);
        });

        it('retry-registration keeps an unknown base unknown (not coerced to empty)', async () => {
            const { note, cellA } = setupPoll([{ id: 'A', text: LOCAL_TEXT }], ['A']);
            (kernel as any)._pendingDeletions.set(note, new Set(['X'])); // force the deferral path
            await kernel.updateParagraph(cellA); // defers + registers for retry
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cellA), true);
            assert.strictEqual((kernel as any)._mapUpdateParagraph.get(cellA).baseText, undefined);
        });

        it('pushes a local-only edit when a recorded empty base still matches the server', async () => {
            const { note, cellA } = setupPoll([{ id: 'A', text: '' }], ['A']);
            note.metadata.paragraphs = [{ id: 'A' }];
            cellA.metadata.config = { lineNumbers: false }; // updateParagraphConfig reads config
            (kernel as any)._setBase(cellA, ''); // synced empty cell: base is a defined ''
            (kernel.getService() as any).getParagraphInfo = async () => ({ data: { body: { id: 'A', text: '' } } });
            const push = vi.fn(async () => ({ data: { body: {} } }));
            (kernel.getService() as any).updateParagraphText = push;
            await kernel.updateParagraph(cellA); // local text differs from empty server, base='' matches server
            assert.strictEqual(cellA.metadata.syncConflict, undefined); // not a conflict
            assert.strictEqual(push.mock.calls.length, 1);              // local edit pushed
        });
    });

    describe('structural conflict resolution', () => {
        function setupStructure(serverParagraphs: any[]) {
            const deleteParagraph = vi.fn(async () => ({ status: 200 }));
            const moveParagraphToIndex = vi.fn(async () => ({}));
            const updateParagraphText = vi.fn(async () => ({ data: { body: {} } }));
            kernel = new ZeppelinKernel(context, createMockService({
                getInfo: async () => ({ data: { body: { paragraphs: serverParagraphs } } }),
                deleteParagraph, moveParagraphToIndex, updateParagraphText,
            }));
            const note: any = { metadata: { id: 'n1', structureConflict: true }, isClosed: false };
            const makeCell = (id: string, i: number) => {
                const c: any = createMockCell({ id, index: i, text: `t-${id}` });
                c.notebook = note; return c;
            };
            vi.spyOn(kernel, 'updateNoteMetadata').mockImplementation(async (_n: any, patch: any) => {
                Object.assign(note.metadata, patch); return true;
            });
            vi.spyOn(kernel, 'updateCellMetadata').mockImplementation(async (c: any, patch: any) => {
                Object.assign(c.metadata, patch); return true;
            });
            vi.spyOn(kernel, 'removeCellMetadata').mockImplementation(async (c: any, keys: string[]) => {
                for (const k of keys) { delete c.metadata[k]; } return true;
            });
            vi.spyOn(kernel, 'replaceNoteCells').mockResolvedValue(true);
            return { note, makeCell, deleteParagraph, moveParagraphToIndex };
        }

        it('keepLocal deletes server-only paragraphs, reorders, and clears the conflict', async () => {
            const { note, makeCell, deleteParagraph, moveParagraphToIndex } = setupStructure(
                [{ id: 'A', text: 't-A' }, { id: 'B', text: 't-B' }, { id: 'orphan', text: 'x' }]);
            const cells = [makeCell('A', 0), makeCell('B', 1)];
            note.getCells = () => cells;
            await kernel.resolveStructureKeepLocal(note);
            assert.deepStrictEqual(deleteParagraph.mock.calls.map((c: any[]) => c[1]), ['orphan']);
            assert.strictEqual(moveParagraphToIndex.mock.calls.length, 2);
            assert.strictEqual(note.metadata.structureConflict, false);
        });

        it('acceptRemote rebuilds local from the server and clears the conflict', async () => {
            const { note } = setupStructure([{ id: 'B', text: 't-B' }, { id: 'A', text: 't-A' }]);
            note.getCells = () => [];
            await kernel.resolveStructureAcceptRemote(note);
            assert.strictEqual(vi.mocked(kernel.replaceNoteCells).mock.calls.length, 1);
            assert.strictEqual(note.metadata.structureConflict, false);
        });

        it('keepLocal recreates a cell the server deleted (id absent remotely)', async () => {
            const { note, makeCell } = setupStructure([{ id: 'A', text: 't-A' }]); // server lost B
            const cells = [makeCell('A', 0), makeCell('B', 1)];
            note.getCells = () => cells;
            const create = vi.spyOn(kernel, 'createParagraph').mockResolvedValue({} as any);
            await kernel.resolveStructureKeepLocal(note);
            assert.strictEqual(create.mock.calls.length, 1); // B recreated on the server
            assert.strictEqual(note.metadata.structureConflict, false);
        });

        it('keepLocal leaves the conflict set when a text push fails', async () => {
            const { note, makeCell } = setupStructure([{ id: 'A', text: 't-A' }]);
            const cells = [makeCell('A', 0)];
            note.getCells = () => cells;
            (kernel.getService() as any).updateParagraphText = async () => { throw new Error('net'); };
            const origWarn = vscode.window.showWarningMessage;
            (vscode.window as any).showWarningMessage = () => Promise.resolve(undefined);
            await kernel.resolveStructureKeepLocal(note);
            (vscode.window as any).showWarningMessage = origWarn;
            assert.strictEqual(note.metadata.structureConflict, true); // not silently reconciled
        });

        it('does nothing when the note is no longer in structural conflict', async () => {
            const { note, makeCell, deleteParagraph } = setupStructure([{ id: 'A', text: 't-A' }, { id: 'orphan', text: 'x' }]);
            note.metadata.structureConflict = false; // already resolved elsewhere
            const cells = [makeCell('A', 0)];
            note.getCells = () => cells;
            await kernel.resolveStructureKeepLocal(note);
            assert.strictEqual(deleteParagraph.mock.calls.length, 0); // no server mutation
        });

        it('acceptRemote aborts (no erase) when the server omits the paragraph list', async () => {
            const { note } = setupStructure([]);
            (kernel.getService() as any).getInfo = async () => ({ data: { body: { id: 'n1' } } }); // no paragraphs
            note.getCells = () => [];
            const origWarn = vscode.window.showWarningMessage;
            (vscode.window as any).showWarningMessage = () => Promise.resolve(undefined);
            await kernel.resolveStructureAcceptRemote(note);
            (vscode.window as any).showWarningMessage = origWarn;
            assert.strictEqual(vi.mocked(kernel.replaceNoteCells).mock.calls.length, 0); // not erased
            assert.strictEqual(note.metadata.structureConflict, true); // not cleared
        });
    });

    describe('_reconcileCell conflict preservation', () => {
        it('does not overwrite local text while an unresolved syncConflict remains', async () => {
            kernel = new ZeppelinKernel(context, createMockService());
            const cell: any = createMockCell({ id: 'A', text: 'local', syncConflict: { text: 'server' } });
            cell.notebook.getCells = () => [cell];
            (kernel as any)._setBase(cell, 'local'); // local === base
            vi.spyOn(kernel, 'removeCellMetadata').mockResolvedValue(true);
            vi.spyOn(kernel, 'updateCellMetadata').mockResolvedValue(true);
            const applySpy = vi.spyOn(vscode.workspace, 'applyEdit').mockResolvedValue(true);
            await (kernel as any)._reconcileCell(cell, { id: 'A', text: 'server' });
            assert.strictEqual(applySpy.mock.calls.length, 0); // local preserved, no overwrite
            applySpy.mockRestore();
        });

        it('fast-forwards a clean (unconflicted) cell to the server version', async () => {
            kernel = new ZeppelinKernel(context, createMockService());
            const cell: any = createMockCell({ id: 'A', text: 'local' }); // no syncConflict
            cell.notebook.getCells = () => [cell];
            (kernel as any)._setBase(cell, 'local'); // local === base, remote differs
            vi.spyOn(kernel, 'removeCellMetadata').mockResolvedValue(true);
            vi.spyOn(kernel, 'updateCellMetadata').mockResolvedValue(true);
            const applySpy = vi.spyOn(vscode.workspace, 'applyEdit').mockResolvedValue(true);
            await (kernel as any)._reconcileCell(cell, { id: 'A', text: 'server' });
            assert.strictEqual(applySpy.mock.calls.length, 1); // overwrote with server
            applySpy.mockRestore();
        });
    });

    describe('explicit paragraph deletion', () => {
        function setupDeletion() {
            let paragraphs = [{ id: 'deleted', text: 'base', status: 'READY' }];
            const remove = vi.fn(async (_noteId: string, id: string) => {
                paragraphs = paragraphs.filter(p => p.id !== id);
                return { status: 200 };
            });
            kernel = new ZeppelinKernel(context, createMockService({
                deleteParagraph: remove,
                getInfo: async () => ({ data: { body: { paragraphs } } }),
            }));
            const note: any = {
                metadata: { id: 'n1', paragraphs: [...paragraphs] },
                isClosed: false,
                getCells: () => [],
            };
            const cell: any = createMockCell({ id: 'deleted', index: -1 });
            cell.notebook = note;
            const event: any = {
                notebook: note, metadata: undefined, cellChanges: [],
                contentChanges: [{ removedCells: [cell], addedCells: [] }],
            };
            vi.spyOn(kernel, 'updateNoteMetadata').mockImplementation(async (_note, patch) => {
                Object.assign(note.metadata, patch); return true;
            });
            vi.spyOn(kernel, 'insertNoteCells').mockResolvedValue(true);
            return { note, cell, event, remove };
        }

        it('deletes by captured id once and advances the structural base before sync', async () => {
            const { note, event, remove } = setupDeletion();
            (kernel as any)._structureBases.set(note, ['deleted']);
            await kernel.handleNotebookRemovals(event);
            assert.deepStrictEqual(remove.mock.calls, [['n1', 'deleted']]);
            assert.deepStrictEqual((kernel as any)._structureBases.get(note), []);
            await kernel.syncNote(note);
            assert.strictEqual(note.metadata.structureConflict, false);
            assert.strictEqual(vi.mocked(kernel.insertNoteCells).mock.calls.length, 0);
        });

        it('correlates a serializer reload with its batch, then allows the next user deletion', async () => {
            const { note, event, remove } = setupDeletion();
            const serializer = new ZeppelinSerializer(kernel);
            const data = await serializer.deserializeNotebook(
                new TextEncoder().encode(JSON.stringify({ id: 'n1', paragraphs: [] })), createMockCancellationToken());
            const reload = { ...event, metadata: data.metadata };
            await kernel.handleNotebookRemovals(reload);
            assert.strictEqual(remove.mock.calls.length, 0);
            assert.strictEqual((await kernel.getNoteInfo(note))!.paragraphs!.length, 1);
            await kernel.handleNotebookRemovals(event);
            assert.strictEqual(remove.mock.calls.length, 1);
            const saved = JSON.parse(new TextDecoder().decode(await serializer.serializeNotebook(data, {} as any)));
            assert.strictEqual(saved[RELOAD_GENERATION], undefined);
        });

        it('settles an initial open without removals and does not suppress a later user delete', async () => {
            const { event, remove } = setupDeletion();
            const data = await new ZeppelinSerializer(kernel).deserializeNotebook(
                new TextEncoder().encode('{"id":"n1","paragraphs":[]}'), createMockCancellationToken());
            // The extension's onDidOpenNotebookDocument handler does exactly this.
            kernel.settleNotebookReload(data.metadata?.[RELOAD_GENERATION]);
            assert.strictEqual(remove.mock.calls.length, 0);
            await kernel.handleNotebookRemovals(event);
            assert.strictEqual(remove.mock.calls.length, 1);
        });

        it('does not leave a reload signal after deserialization fails', async () => {
            const { event, remove } = setupDeletion();
            await assert.rejects(new ZeppelinSerializer(kernel).deserializeNotebook(
                new TextEncoder().encode('{broken json'), createMockCancellationToken()));
            await kernel.handleNotebookRemovals(event);
            assert.strictEqual(remove.mock.calls.length, 1);
        });

        it('settles cancelled loads but still suppresses a late metadata-bearing reload batch', async () => {
            const { event, remove } = setupDeletion();
            const cancellation = new vscode.EventEmitter<void>();
            const generation = kernel.markNotebookReload({
                isCancellationRequested: false, onCancellationRequested: cancellation.event
            });
            cancellation.fire();
            await kernel.handleNotebookRemovals({ ...event, metadata: { [RELOAD_GENERATION]: generation } });
            assert.strictEqual(remove.mock.calls.length, 0);
            await kernel.handleNotebookRemovals(event);
            assert.strictEqual(remove.mock.calls.length, 1);
            cancellation.dispose();
        });

        it('strips the reload correlation token when importing a note', async () => {
            setupDeletion();
            const importer = vi.spyOn(kernel.getService()!, 'importNote');
            await kernel.importNote({ id: 'n1', paragraphs: [], [RELOAD_GENERATION]: 42 });
            assert.deepStrictEqual(importer.mock.calls[0][0], { id: 'n1', paragraphs: [] });
        });

        it('settles a metadata-only reload so the next deletion is not suppressed', async () => {
            const { event, remove } = setupDeletion();
            const generation = kernel.markNotebookReload();
            await kernel.handleNotebookRemovals({
                ...event, contentChanges: [], metadata: { [RELOAD_GENERATION]: generation }
            });
            await kernel.handleNotebookRemovals(event);
            assert.strictEqual(remove.mock.calls.length, 1);
        });

        it('does not let unrelated or out-of-order batches consume another reload', async () => {
            const { event, remove } = setupDeletion();
            const first = kernel.markNotebookReload();
            const second = kernel.markNotebookReload();
            await kernel.handleNotebookRemovals(event); // unrelated removal: ambiguous
            await kernel.handleNotebookRemovals({ ...event, metadata: { [RELOAD_GENERATION]: second } });
            await kernel.handleNotebookRemovals(event); // first still pending
            assert.strictEqual(remove.mock.calls.length, 0);
            await kernel.handleNotebookRemovals({ ...event, metadata: { [RELOAD_GENERATION]: first } });
            await kernel.handleNotebookRemovals(event);
            assert.strictEqual(remove.mock.calls.length, 1);
        });

        for (const reason of ['missing paragraph id', 'missing note id', 'structure conflict',
            'closed notebook', 'replacement', 'undo restored id', 'metadata batch']) {
            it(`preserves the server paragraph for ${reason}`, async () => {
                const { note, cell, event, remove } = setupDeletion();
                if (reason === 'missing paragraph id') { delete cell.metadata.id; }
                if (reason === 'missing note id') { delete note.metadata.id; }
                if (reason === 'structure conflict') { note.metadata.structureConflict = true; }
                if (reason === 'closed notebook') { note.isClosed = true; }
                if (reason === 'replacement') { event.contentChanges[0].addedCells = [cell]; }
                if (reason === 'undo restored id') { note.getCells = () => [cell]; }
                if (reason === 'metadata batch') { event.metadata = {}; }
                await kernel.handleNotebookRemovals(event);
                assert.strictEqual(remove.mock.calls.length, 0);
            });
        }

        it('deletes a user removal that coincides with a concurrent edit guard', async () => {
            const { event, remove } = setupDeletion();
            // A background editWithoutParagraphUpdate (e.g. a metadata write) is in
            // flight when the user's deletion event arrives. Removal-only events are
            // always genuine user deletions, so the deletion must still reach the
            // server rather than being silently dropped.
            (kernel as any)._editWithoutParagraphUpdateDepth++;
            try {
                await kernel.handleNotebookRemovals(event);
            } finally {
                (kernel as any)._editWithoutParagraphUpdateDepth--;
            }
            assert.strictEqual(remove.mock.calls.length, 1);
        });

        it('captures IDs synchronously and deduplicates queued deletion intent', async () => {
            const { event, cell, remove } = setupDeletion();
            const release = await (kernel as any)._updateMutex.acquire();
            const first = kernel.handleNotebookRemovals(event);
            const duplicate = kernel.handleNotebookRemovals(event);
            cell.metadata.id = 'changed-after-event';
            release();
            await Promise.all([first, duplicate]);
            assert.deepStrictEqual(remove.mock.calls, [['n1', 'deleted']]);
        });

        it('invalidates queued deletion if a reload occurs while waiting for the lock', async () => {
            const { event, remove } = setupDeletion();
            const release = await (kernel as any)._updateMutex.acquire();
            const deleting = kernel.handleNotebookRemovals(event);
            const generation = kernel.markNotebookReload();
            kernel.settleNotebookReload(generation); // even a fully settled reload invalidates intent
            release();
            await deleting;
            assert.strictEqual(remove.mock.calls.length, 0);
        });

        it('does not delete if the connection becomes inactive while waiting for the lock', async () => {
            const { event, remove } = setupDeletion();
            const release = await (kernel as any)._updateMutex.acquire();
            const deleting = kernel.handleNotebookRemovals(event);
            kernel.deactivate();
            release();
            await deleting;
            assert.strictEqual(remove.mock.calls.length, 0);
        });

        it('rechecks structural conflict after acquiring the update lock', async () => {
            const { note, event, remove } = setupDeletion();
            const release = await (kernel as any)._updateMutex.acquire();
            const deleting = kernel.handleNotebookRemovals(event);
            note.metadata.structureConflict = true;
            release();
            await deleting;
            assert.strictEqual(remove.mock.calls.length, 0);
        });

        it('abandons an in-flight sync snapshot when a user deletion is queued', async () => {
            const { note, event, remove } = setupDeletion();
            let fetched!: () => void;
            let resume!: () => void;
            const entered = new Promise<void>(resolve => { fetched = resolve; });
            const paused = new Promise<void>(resolve => { resume = resolve; });
            const fetch = vi.spyOn(kernel, 'getNoteInfo').mockImplementationOnce(async () => {
                fetched(); await paused;
                return { paragraphs: [{ id: 'deleted', text: 'base', status: 'READY' }] };
            });
            const syncing = kernel.syncNote(note);
            await entered;
            const deleting = kernel.handleNotebookRemovals(event);
            resume();
            await Promise.all([syncing, deleting]);
            assert.strictEqual(remove.mock.calls.length, 1);
            assert.strictEqual(vi.mocked(kernel.insertNoteCells).mock.calls.length, 0);
            assert.strictEqual(note.metadata.structureConflict, undefined);
            fetch.mockRestore();
            await kernel.syncNote(note);
            assert.strictEqual(note.metadata.structureConflict, false);
            assert.strictEqual(vi.mocked(kernel.insertNoteCells).mock.calls.length, 0);
        });

        it('does not advance the structural base when deletion fails', async () => {
            const { note, event, remove } = setupDeletion();
            (kernel as any)._structureBases.set(note, ['deleted']);
            remove.mockResolvedValueOnce({ status: 500 });
            await kernel.handleNotebookRemovals(event);
            assert.deepStrictEqual((kernel as any)._structureBases.get(note), ['deleted']);
            assert.strictEqual(note.metadata.paragraphs.length, 1);
        });

        it('suppresses removal-only changes while a reload is pending', async () => {
            const { event, remove } = setupDeletion();
            kernel.markNotebookReload();
            await kernel.handleNotebookRemovals(event);
            assert.strictEqual(remove.mock.calls.length, 0);
        });
    });

    describe('revision reconciliation', () => {
        function setup(local: string, remote: string, id: string | undefined = 'p1') {
            const paragraph = { id: 'p1', text: remote, status: 'READY' };
            kernel = new ZeppelinKernel(context, createMockService({
                getInfo: async () => ({ data: { body: { paragraphs: [paragraph] } } })
            }));
            const cell: any = createMockCell({ text: local });
            cell.metadata = { id, text: 'base' };
            const note: any = { metadata: { id: 'n1' }, getCells: () => [cell] };
            cell.notebook = note;
            vi.spyOn(kernel, 'updateCellMetadata').mockImplementation(async (c, patch) => {
                Object.assign(c.metadata, patch); return true;
            });
            vi.spyOn(kernel, 'updateNoteMetadata').mockResolvedValue(true);
            vi.spyOn(kernel, 'insertNoteCells').mockResolvedValue(true);
            return { cell, note, paragraph };
        }

        it('does not insert a duplicate during the new-cell id write-back gap', async () => {
            const { note } = setup('new', 'new');
            note.getCells()[0].metadata.id = undefined;
            await kernel.syncNote(note);
            assert.strictEqual(vi.mocked(kernel.insertNoteCells).mock.calls.length, 0);
        });

        it('surfaces divergent edits without overwriting local text', async () => {
            const { cell, note, paragraph } = setup('local', 'remote');
            await kernel.syncNote(note);
            assert.deepStrictEqual(cell.metadata.syncConflict, paragraph);
            assert.strictEqual(cell.document.getText(), 'local');
        });

        it('fast-forwards untouched local text using a text edit', async () => {
            const { cell, note, paragraph } = setup('base', 'base');
            await kernel.syncNote(note);
            paragraph.text = 'remote';
            const apply = vi.spyOn(vscode.workspace, 'applyEdit');
            await kernel.syncNote(note);
            assert.strictEqual(cell.metadata.syncConflict, undefined);
            const edits = apply.mock.calls.flatMap(([edit]) => edit.get(cell.document.uri));
            assert.ok(edits.some((edit: any) => edit.newText === 'remote'));
            assert.strictEqual(cell.metadata.text, 'remote');
            apply.mockRestore();
        });

        it('does not assume an on-disk snapshot is a trusted server base on first sync', async () => {
            const { cell, note, paragraph } = setup('base', 'remote');
            await kernel.syncNote(note);
            assert.deepStrictEqual(cell.metadata.syncConflict, paragraph);
            assert.strictEqual(cell.document.getText(), 'base');
        });

        it('keeps a safe local edit queued when the server still equals the base', async () => {
            const { cell, note } = setup('local', 'base');
            await kernel.registerParagraphUpdate(cell);
            await kernel.syncNote(note);
            assert.strictEqual(cell.metadata.syncConflict, undefined);
            assert.strictEqual(kernel.hasPendingParagraphUpdate(cell), true);
        });

        it('preserves the base across replacement of cell objects by reload', async () => {
            const { cell, note, paragraph } = setup('base', 'base');
            await kernel.syncNote(note);
            const replacement: any = createMockCell({ id: 'p1', text: 'git edit' });
            replacement.metadata.text = 'git edit';
            replacement.notebook = note;
            note.getCells = () => [replacement];
            cell.index = -1;
            paragraph.text = 'remote edit';
            await kernel.syncNote(note);
            assert.deepStrictEqual(replacement.metadata.syncConflict, paragraph);
        });

        it('fetches a note once per poll tick across multiple visible cells', async () => {
            const { cell, note, paragraph } = setup('local', 'remote');
            const cells = [cell, ...[1, 2].map(index => {
                const c: any = createMockCell({ id: `p${index + 1}`, index, text: 'local' });
                c.notebook = note;
                return c;
            })];
            note.getCells = () => cells;
            note.cellAt = (index: number) => cells[index];
            note.cellCount = cells.length;
            vi.spyOn(kernel, 'doesNotebookExist').mockResolvedValue(true);
            vi.spyOn(kernel, 'getParagraphInfo').mockResolvedValue(paragraph);
            const fetch = vi.spyOn(kernel, 'getNoteInfo').mockResolvedValue({
                paragraphs: cells.map(c => ({ id: c.metadata.id, text: 'remote', status: 'READY' }))
            });
            const provider = new CellStatusProvider(kernel);
            const previous = vscode.window.activeNotebookEditor;
            (vscode.window as any).activeNotebookEditor = {
                notebook: note,
                // Overlap also must not cause another full fetch.
                visibleRanges: [{ start: 0, end: 2 }, { start: 1, end: 2 }]
            };
            try {
                await provider.doUpdateVisibleCells();
                assert.strictEqual(fetch.mock.calls.length, 1);
                // Reconciliation includes the non-visible cell too.
                assert.strictEqual(cells[2].metadata.syncConflict.text, 'remote');
                await provider.doUpdateVisibleCells();
                assert.strictEqual(fetch.mock.calls.length, 2);
            } finally {
                (vscode.window as any).activeNotebookEditor = previous;
                provider.dispose();
            }
        });

        it('polling fast-forwards through the same note reconciliation', async () => {
            const { cell, note, paragraph } = setup('base', 'base');
            await kernel.syncNote(note);
            paragraph.text = 'remote';
            await kernel.reconcilePolledCell(cell);
            assert.strictEqual(cell.metadata.text, 'remote');
            assert.strictEqual(cell.metadata.syncConflict, undefined);
        });

        it('preserves cells and flags server paragraph removal', async () => {
            const { cell, note } = setup('base', 'base');
            note.metadata.paragraphs = [{ id: 'p1' }, { id: 'removed' }];
            const removed: any = createMockCell({ id: 'removed', index: 1 });
            removed.notebook = note;
            note.getCells = () => [cell, removed];
            vi.mocked(kernel.updateNoteMetadata).mockImplementation(async (_note, patch) => {
                Object.assign(note.metadata, patch); return true;
            });
            await kernel.syncNote(note);
            assert.strictEqual(note.metadata.structureConflict, true);
            assert.ok(cell.metadata.syncConflict);
            assert.strictEqual(vi.mocked(kernel.insertNoteCells).mock.calls.length, 0);
        });

        it('does not duplicate while createParagraph is awaiting id write-back', async () => {
            const { cell, note, paragraph } = setup('new', 'new');
            paragraph.id = 'para_new';
            cell.metadata.id = undefined;
            let release!: () => void;
            let arrived!: () => void;
            const paused = new Promise<void>(resolve => { release = resolve; });
            const entered = new Promise<void>(resolve => { arrived = resolve; });
            vi.mocked(kernel.updateCellMetadata).mockImplementation(async (c, patch) => {
                if (patch.id === 'para_new') { arrived(); await paused; }
                Object.assign(c.metadata, patch); return true;
            });
            const creating = kernel.createParagraph(cell);
            await entered;
            const syncing = kernel.syncNote(note);
            // sync waits for the edit lock, then must rebuild its id-less match safely.
            release();
            await Promise.all([creating, syncing]);
            assert.strictEqual(cell.metadata.id, 'para_new');
            assert.strictEqual(vi.mocked(kernel.insertNoteCells).mock.calls.length, 0);
        });

        it('drops a cell replaced while the push preflight request is in flight', async () => {
            const cell: any = createMockCell();
            cell.metadata.text = 'base';
            cell.notebook.metadata.paragraphs = [{ id: cell.metadata.id }];
            const push = vi.fn();
            const service = createMockService({
                getInfo: async () => {
                    cell.index = -1;
                    return { data: { body: { paragraphs: [{ id: cell.metadata.id }] } } };
                },
                updateParagraphText: push,
                updateParagraphConfig: push,
                deleteParagraph: push,
            });
            kernel = new ZeppelinKernel(context, service);
            await kernel.updateParagraph(cell);
            assert.strictEqual(push.mock.calls.length, 0);
        });

        it('drops an orphaned push without deleting the server paragraph', async () => {
            const service = createMockService({ deleteParagraph: vi.fn() });
            kernel = new ZeppelinKernel(context, service);
            const cell: any = createMockCell({ index: -1 });
            await kernel.updateParagraph(cell);
            assert.strictEqual(service.deleteParagraph.mock.calls.length, 0);
        });
    });

    // ── autoDetectCellLanguage ──────────────────────────────────────────

    describe('autoDetectCellLanguage', () => {

        it('does nothing when cell has no interpreter magic', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({
                status: 'READY',
                text: 'no magic here\n',
            });
            // Should not throw
            await kernel.autoDetectCellLanguage(cell as any);
        });

        it('does nothing when interpreter cache is not available', async () => {
            kernel = new ZeppelinKernel(context);
            const cell = createMockCell({
                status: 'READY',
                text: '%python\nprint("hello")\n',
            });
            // Cache is undefined (no service, not activated)
            await kernel.autoDetectCellLanguage(cell as any);
        });
    });

    // ── createParagraph ─────────────────────────────────────────────────

    describe('createParagraph', () => {

        it('calls service.createParagraph and updates cell metadata', async () => {
            let createCalled = false;
            const service = createMockService({
                createParagraph: async () => {
                    createCalled = true;
                    return { data: { body: 'para_new_id' } };
                },
            });
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'READY' });

            const result = await kernel.createParagraph(cell as any);
            assert.strictEqual(createCalled, true);
            assert.ok(result);
        });
    });

    // ── updateParagraphText ─────────────────────────────────────────────

    describe('updateParagraphText', () => {

        it('calls service and polls cell metadata update', async () => {
            let updateTextCalled = false;
            const service = createMockService({
                updateParagraphText: async () => {
                    updateTextCalled = true;
                    return { data: { body: { status: 'READY' } } };
                },
            });
            kernel = new ZeppelinKernel(context, service);
            const cell = createMockCell({ status: 'READY' });

            await kernel.updateParagraphText(cell as any);
            assert.strictEqual(updateTextCalled, true);
        });
    });

    // ── getNoteInfo ─────────────────────────────────────────────────────

    describe('getNoteInfo', () => {

        it('returns server note data on success', async () => {
            const serverNote = { id: 'n1', paragraphs: [] };
            const service = createMockService({
                getInfo: async () => ({ data: { body: serverNote } }),
            });
            kernel = new ZeppelinKernel(context, service);
            const fakeNote = { metadata: { id: 'n1' } };

            const result = await kernel.getNoteInfo(fakeNote as any);
            assert.deepStrictEqual(result, serverNote);
        });
    });

    describe('autoDetectCellLanguage (grouped interpreters)', () => {

        function withInterpreterCache(k: ZeppelinKernel) {
            (k as any)._mapInterpreterCache = new Map<string, string>([
                ['spark', 'scala'],
                ['spark.pyspark', 'python'],
                ['spark.sql', 'sql'],
                ['spark.r', 'r'],
            ]);
        }

        it('resolves a grouped sub-interpreter by its full id, not the group root', async () => {
            kernel = new ZeppelinKernel(context);
            withInterpreterCache(kernel);
            const spy = vi.spyOn(vscode.languages, 'setTextDocumentLanguage');

            const pyCell = createMockCell({ text: '%spark.pyspark\nprint(1)\n', languageId: 'scala' });
            await kernel.autoDetectCellLanguage(pyCell as any);
            assert.ok(
                spy.mock.calls.some(c => c[1] === 'python'),
                'expected %spark.pyspark to resolve to python'
            );

            spy.mockClear();
            const sqlCell = createMockCell({ text: '%spark.sql\nselect 1\n', languageId: 'scala' });
            await kernel.autoDetectCellLanguage(sqlCell as any);
            assert.ok(
                spy.mock.calls.some(c => c[1] === 'sql'),
                'expected %spark.sql to resolve to sql'
            );

            spy.mockRestore();
        });

        it('falls back to the root group when the full id is unknown', async () => {
            kernel = new ZeppelinKernel(context);
            withInterpreterCache(kernel);
            const spy = vi.spyOn(vscode.languages, 'setTextDocumentLanguage');

            // %spark alone (no sub-interpreter) must still resolve to the group language
            const scalaCell = createMockCell({ text: '%spark\nval x = 1\n', languageId: 'python' });
            await kernel.autoDetectCellLanguage(scalaCell as any);
            assert.ok(
                spy.mock.calls.some(c => c[1] === 'scala'),
                'expected %spark to resolve to scala via root fallback'
            );

            spy.mockRestore();
        });
    });
});