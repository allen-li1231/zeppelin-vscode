// import { DEBUG_MODE, NAME, MIME_TYPE } from '../common/common';
import * as vscode from 'vscode';
import { AxiosError } from 'axios';
import { NotebookService } from '../common/api';
import { EXTENSION_NAME,
    SUPPORTED_LANGUAGE,
    mapLanguage,
    mapLanguageKind,
    mapZeppelinLanguage,
    mapVSCodeLanguage,
    getProxy,
    getVersion } from '../common/common';
import { RELOAD_GENERATION } from '../common/notebookReload';
import { classifyStructuralChange, StructuralChange } from '../common/reconciliation';
import { logger } from '../common/logger';
import { CellStatusProvider } from '../component/cellStatusBar';
import { NoteData,
    ParagraphData, ParagraphResult } from '../common/types';
import { showQuickPickURL,
    doLogin,
    promptCreateParagraph } from '../common/interaction';
import { parseCellInterpreter,
    parseParagraphToCellData,
    parseParagraphResultToCellOutput } from '../common/parser';
import { Mutex } from '../component/mutex';
import { ExecutionManager } from '../component/execution';
// import ForProgress from '../component/ForProgress/ForProgress';
const _ = require('lodash');


export class ZeppelinKernel
{
    readonly id: string = 'zeppelin-notebook-kernel';
    readonly notebookType: string = 'zeppelin-notebook';
    readonly label: string = 'Zeppelin Notebook';
    readonly supportedLanguages = SUPPORTED_LANGUAGE;

    private _context: vscode.ExtensionContext;
    private _service?: NotebookService;
    private readonly _controller: vscode.NotebookController;
    private _isActive = false;
    private _updateMutex = new Mutex("updateMutex");
    private _editMutex = new Mutex("editMutex");

    /** Whether the edit mutex is currently held. */
    public isEditLocked(): boolean { return this._editMutex.isLocked(); }
    /** Whether the update mutex is currently held. */
    public isUpdateLocked(): boolean { return this._updateMutex.isLocked(); }

    // private _timerSyncNote?: ReturnType<typeof setInterval>;
    private _timerUpdateCell?: ReturnType<typeof setTimeout>;
    private _executionManager?: ExecutionManager;
    private _mapSyncNote = new Map<
        vscode.NotebookDocument, number
    >();
    private _mapNotebookMetadataPatch = new Map<vscode.NotebookCell, { [key: string]: any }>();
    // baseText is undefined when no trustworthy content base is known yet, which
    // the push path treats conservatively (a text divergence becomes a conflict
    // rather than a silent overwrite). A genuinely empty base is the string "".
    private _mapUpdateParagraph = new Map<vscode.NotebookCell, { requestTime: number, baseText: string | undefined }>();
    // Session bases are independent of pending pushes and survive cell replacement.
    private _revisionBases = new WeakMap<vscode.NotebookDocument, Map<string, string>>();
    private _structureBases = new WeakMap<vscode.NotebookDocument, string[]>();

    private _reloadGeneration = 0;
    private _pendingReloads = new Map<number, vscode.Disposable | undefined>();
    private _pendingDeletions = new WeakMap<vscode.NotebookDocument, Set<string>>();
    private _deletionEpoch = new WeakMap<vscode.NotebookDocument, number>();

    public markNotebookReload(token?: vscode.CancellationToken): number {
        const generation = ++this._reloadGeneration;
        this._pendingReloads.set(generation, undefined);
        const subscription = token?.onCancellationRequested(() => this.settleNotebookReload(generation));
        if (this._pendingReloads.has(generation)) {
            this._pendingReloads.set(generation, subscription);
        } else { subscription?.dispose(); }
        if (token?.isCancellationRequested) { this.settleNotebookReload(generation); }
        return generation;
    }

    public settleNotebookReload(generation: unknown): void {
        if (typeof generation !== 'number') { return; }
        this._pendingReloads.get(generation)?.dispose();
        this._pendingReloads.delete(generation);
    }

    /** Called synchronously by the change listener, before any queued work. */
    public handleNotebookRemovals(event: vscode.NotebookDocumentChangeEvent, allowDelete = true): Promise<void> {
        const note = event.notebook;
        const noteId = note.metadata.id;
        const removedIds = new Set(event.contentChanges.flatMap(change =>
            change.removedCells.map(cell => cell.metadata.id)));
        // Metadata-bearing batches include resets. Pending signals are global:
        // another document's edit cannot consume them or authorize a deletion.
        const ambiguous = this._pendingReloads.size > 0 || event.metadata !== undefined
            || event.contentChanges.some(change => change.addedCells.length > 0);
        this.settleNotebookReload(event.metadata?.[RELOAD_GENERATION]);
        if (!allowDelete || ambiguous || note.isClosed || note.metadata.structureConflict) {
            return Promise.resolve();
        }
        const deletions = [...removedIds].map(id => this.deleteParagraphById(note, noteId, id));
        return Promise.all(deletions).then(() => undefined);
    }

    /** Only explicit removal intent calls this method; orphaned pushes never do. */
    public async deleteParagraphById(note: vscode.NotebookDocument, noteId: string, paragraphId: string): Promise<void> {
        const generation = this._reloadGeneration;
        const service = this._service;
        const safe = () => typeof noteId === 'string' && noteId.length > 0
            && typeof paragraphId === 'string' && paragraphId.length > 0
            && !note.isClosed && note.metadata.id === noteId && !note.metadata.structureConflict
            && this._pendingReloads.size === 0 && this._reloadGeneration === generation
            && this.isActive() && service !== undefined && service === this._service
            && !note.getCells().some(cell => cell.metadata.id === paragraphId);
        if (!safe()) { return; }
        let pending = this._pendingDeletions.get(note);
        if (!pending) { pending = new Set(); this._pendingDeletions.set(note, pending); }
        if (pending.has(paragraphId)) { return; }
        // Register before awaiting the lock so an already-in-flight sync cannot
        // insert from an older server snapshot or flag a false structural conflict.
        pending.add(paragraphId);
        this._deletionEpoch.set(note, (this._deletionEpoch.get(note) ?? 0) + 1);
        try {
            await this._updateMutex.runExclusive(async () => {
                if (!safe()) { return; }
                const response = await service!.deleteParagraph(noteId, paragraphId);
                if (!response || response instanceof AxiosError || typeof response.status !== 'number'
                    || response.status < 200 || response.status >= 300) {
                    throw new Error('Zeppelin did not confirm paragraph deletion');
                }
                await this.editWithoutParagraphUpdate(async () => {
                    // Reload/undo may have happened during the HTTP request.
                    if (!safe()) { return; }
                    const base = this._structureBases.get(note)
                        ?? note.metadata.paragraphs?.map((p: ParagraphData) => p.id);
                    if (base) { this._structureBases.set(note, base.filter((id: string) => id !== paragraphId)); }
                    this._revisionBases.get(note)?.delete(paragraphId);
                    await this.updateNoteMetadata(note, {
                        paragraphs: (note.metadata.paragraphs ?? []).filter((p: ParagraphData) => p.id !== paragraphId)
                    });
                });
            });
        } catch (err) {
            logger.warn('deleteParagraphById failed', err);
            vscode.window.showWarningMessage(`Could not delete paragraph ${paragraphId} on the server. Sync to reconcile.`);
        } finally {
            pending.delete(paragraphId);
        }
    }

    private _isLiveCell(cell: vscode.NotebookCell): boolean {
        return cell.index >= 0 && !cell.notebook.isClosed && !cell.document.isClosed
            && (!cell.notebook.getCells || cell.notebook.getCells().includes(cell));
    }

    private _baseText(cell: vscode.NotebookCell): string | undefined {
        let bases = this._revisionBases.get(cell.notebook);
        if (!bases) {
            bases = new Map();
            this._revisionBases.set(cell.notebook, bases);
        }
        return bases.get(cell.metadata.id);
    }

    private _setBase(cell: vscode.NotebookCell, text: string) {
        this._baseText(cell);
        this._revisionBases.get(cell.notebook)!.set(cell.metadata.id, text);
    }

    // Caller holds updateMutex and editMutex. Never replace a live cell object.
    private async _reconcileCell(cell: vscode.NotebookCell, paragraph: ParagraphData) {
        if (!this._isLiveCell(cell) || cell.metadata.resolvingDiff) { return; }
        const base = this._baseText(cell);
        const local = cell.document.getText();
        const remote = paragraph.text ?? '';
        if (local !== remote && remote === base) {
            if (!cell.metadata.syncConflict && !this._mapUpdateParagraph.has(cell)) {
                this._mapUpdateParagraph.set(cell, { requestTime: Date.now(), baseText: base });
            }
            return;
        }
        if (local !== remote && (base === undefined || local !== base)) {
            await this.updateCellMetadata(cell, { syncConflict: paragraph });
            this._unregisterParagraphUpdateDirect(cell);
            return;
        }
        // Never overwrite local text that still carries an unresolved conflict
        // (e.g. a cell left flagged by a failed Keep Local push). Preserving it
        // and clearing the marker lets the next sync re-push the local version.
        if (local !== remote && cell.metadata.syncConflict === undefined) {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(cell.document.uri,
                new vscode.Range(0, 0, Number.MAX_SAFE_INTEGER, 0), remote);
            if (!await vscode.workspace.applyEdit(edit) || !this._isLiveCell(cell)) { return; }
        }
        if (cell.metadata.syncConflict !== undefined) {
            await this.removeCellMetadata(cell, ['syncConflict']);
        }
        this._mapNotebookMetadataPatch.delete(cell);
        await this.updateCellMetadata(cell, paragraph);
        this._setBase(cell, remote);
        this._unregisterParagraphUpdateDirect(cell);
    }

    /**
     * Single source of truth for structural classification. Computes the note's
     * base/local/server paragraph ids the same way for every caller and defers
     * to classifyStructuralChange. Memoizes the structural base when absent.
     * Caller must hold _updateMutex.
     */
    private _classifyNoteStructure(
        note: vscode.NotebookDocument,
        serverParagraphs: readonly ParagraphData[]
    ): StructuralChange {
        const baseIds = this._structureBases.get(note)
            ?? note.metadata.paragraphs?.map((p: ParagraphData) => p.id);
        if (baseIds && !this._structureBases.has(note)) { this._structureBases.set(note, [...baseIds]); }
        const serverIds = serverParagraphs.map(p => p.id);
        // Recognize the creation ID write-back window before classifying structure.
        const localIds = note.getCells().map((c, index) => c.metadata.id
            ?? (c.document.getText() === serverParagraphs[index]?.text
                ? serverParagraphs[index]?.id : undefined));
        return classifyStructuralChange(baseIds, localIds, serverIds);
    }

    /**
     * Sole writer of note.structureConflict and the structural per-cell
     * syncConflict. Always writes the current classification so a stale conflict
     * self-heals once divergence resolves. Caller must hold _updateMutex and be
     * inside an editWithoutParagraphUpdate.
     */
    private async _writeStructureConflict(
        note: vscode.NotebookDocument,
        serverMap: Map<string, ParagraphData>,
        conflict: boolean
    ): Promise<void> {
        const wasConflict = note.metadata.structureConflict;
        await this.updateNoteMetadata(note, { structureConflict: conflict });
        if (!conflict) { return; }
        if (!wasConflict) {
            // Fire-and-forget: never await a dialog while holding _updateMutex /
            // _editMutex. The chosen resolution command acquires the update mutex
            // after this writer releases it, so there is no deadlock.
            void vscode.window.showWarningMessage(
                'Notebook structure differs from the server. Automatic pushes are paused. Choose how to resolve:',
                'Keep Local', 'Accept Remote'
            ).then(choice => {
                if (choice === 'Keep Local') {
                    void vscode.commands.executeCommand('zeppelin-vscode.keepLocalStructure', note);
                } else if (choice === 'Accept Remote') {
                    void vscode.commands.executeCommand('zeppelin-vscode.acceptRemoteStructure', note);
                }
            });
        }
        for (const cell of note.getCells()) {
            const serverParagraph = serverMap.get(cell.metadata.id);
            if (serverParagraph !== undefined && !cell.metadata.resolvingDiff) {
                await this.updateCellMetadata(cell, { syncConflict: serverParagraph });
            }
        }
    }

    public async reconcilePolledCell(cell: vscode.NotebookCell) {
        if (!this._isLiveCell(cell) || cell.metadata.resolvingDiff) { return; }
        // A note fetch also detects removals/reorders that a paragraph poll cannot.
        // syncNote re-fetches and re-checks state under updateMutex.
        await this.syncNote(cell.notebook);
    }

    private _editWithoutParagraphUpdateDepth = 0;
    private _mapInterpreterCache: Map<string, string> | undefined;
    private _sessionExpiredPromptActive = false;
    private _activationPromise?: Promise<void>;

    public cellStatusBar: CellStatusProvider | undefined = undefined;

	constructor(context: vscode.ExtensionContext, service?: NotebookService)
    {
        // if (isInteractive) {
        //     this.id = 'zeppelin-notebook-interactive-kernel';
        //     this.notebookType = 'interactive';
        // }
        this._context = context;
        this._service = service;
        this._controller = vscode.notebooks.createNotebookController(
            this.id, this.notebookType, this.label
        );
		this._controller.supportedLanguages = this.supportedLanguages;
		this._controller.supportsExecutionOrder = false;
		this._controller.description = 'Zeppelin notebook kernel';
        this._executionManager = new ExecutionManager(this);

        this.activate();
	}

	dispose(): void
    {
        for (const generation of this._pendingReloads.keys()) { this.settleNotebookReload(generation); }
        this.deactivate();
		this._controller.dispose();
	}

    activate()
    {
        this._isActive = !!this._service && !!this._service.baseURL;

        if (this._isActive)
        {
            let label = this._context.workspaceState.get('currentZeppelinServerName', this.label);
            let desc = this._context.workspaceState.get('currentZeppelinServerURL', undefined);
            this.setDisplay(label, EXTENSION_NAME, desc);

            let config = vscode.workspace.getConfiguration('zeppelin');
            if (this._timerUpdateCell === undefined)
            {
                let poolingInterval = config.get('autosave.poolingInterval', 5);
                this._scheduleUpdateCell(poolingInterval * 1000);
            }

            // if (this._timerSyncNote === undefined) {
            //     let note = vscode.window.activeNotebookEditor?.notebook;

            //     if (note !== undefined && config.get('autosave.toggleSync', true)) {
            //         let syncInterval = config.get('autosave.syncInterval', 5);
            //         this._timerSyncNote = setInterval(
            //             () => this.syncNote.bind(this)(note), syncInterval * 1000
            //         );
            //     }
            // }

            this._executionManager?.attachHandlers();
            this._executionManager?.scheduleTracking();
            this.cellStatusBar?.scheduleTracking();

            // Populate interpreter cache on activation, tracking the promise
            // so dispose() can guard against late writes.
            this._activationPromise = this.listInterpreters().then(map =>
            {
                if (this._isActive)
                {
                    this._mapInterpreterCache = map;
                    logger.info("interpreter cache populated", map);
                }
            }).catch(err =>
            {
                logger.warn("failed to populate interpreter cache", err);
            }).finally(() =>
            {
                this._activationPromise = undefined;
            });
        }
        logger.info("activate", this.isActive());
        return this.isActive();
    }

    deactivate()
    {
        if (!this.isActive())
        {
            return false;
        }

        this.setDisplay(this.label, EXTENSION_NAME);

        if (this._timerUpdateCell !== undefined)
        {
            // run registered update paragraph task immediately
            // and unregister it after completed
            clearTimeout(this._timerUpdateCell);
            this.updatePollingParagraphsDirect();
            this._timerUpdateCell = undefined;
        }

        // if (this._timerSyncNote !== undefined) {
        //     clearInterval(this._timerSyncNote);
        //     this._timerSyncNote = undefined;
        // }

        this._executionManager?.dispose();
        this.cellStatusBar?.dispose();

        this._mapInterpreterCache = undefined;
        this._activationPromise = undefined;

        this._isActive = false;
        logger.info("activate", this.isActive());
        return this.isActive();
    }

    isActive()
    {
        return this._isActive;
    }

    setDisplay(label: string, description?: string, detail?: string)
    {
        this._controller.label = label;
        this._controller.description = description;
        this._controller.detail = detail;
    }

    getContext()
    {
        return this._context;
    }

    getController()
    {
        return this._controller;
    }

    setService(baseURL: string)
    {
        logger.info(`setService: connecting to ${baseURL}`);
        let userAgent = `${EXTENSION_NAME}/${getVersion(this._context)} vscode-extension/${vscode.version}`;

        let config = vscode.workspace.getConfiguration('zeppelin');
        let timeout: number = config.get('https.timeout', 10);
        let caPath: string | undefined = config.get('https.CA-Certification');
        let keyPath: string | undefined = config.get('https.KeyPath');
        let passphase: string | undefined = config.get('https.passphase');
        let rejectUnauthorized = config.get('https.rejectUnauthorized', false);

        let service = new NotebookService(baseURL, userAgent, getProxy(), timeout);
        service.setHttpsAgent(caPath, keyPath, passphase, rejectUnauthorized);

        service.onSessionExpired = this._onSessionExpired.bind(this);
        this._service = service;
        return service;
    }

    private async _onSessionExpired()
    {
        // debounce: only show one prompt at a time
        if (this._sessionExpiredPromptActive)
        {
            return;
        }
        logger.warn("session expired — prompting user to re-authenticate");
        this._sessionExpiredPromptActive = true;

        // cancel all running executions
        this._executionManager?.cancelAllExecutions();
        this.deactivate();

        const selection = await vscode.window.showWarningMessage(
            'Your Zeppelin session has expired. Please log in again.',
            'Login', 'Change Server'
        );

        this._sessionExpiredPromptActive = false;

        if (selection === 'Login')
        {
            this.checkInService(this._service?.baseURL);
        }
        else if (selection === 'Change Server')
        {
            this.checkInService(undefined);
        }
    }

    getService()
    {
        return this._service;
    }

    private async _activateService(baseURL: string | undefined)
    {
        logger.info(`_activateService: baseURL=${baseURL ?? '(none)'}`);
        if (!baseURL)
        {
            return this.deactivate();
        }

        let service = this.setService(baseURL);
        let isSuccess = await doLogin(this._context, service);
        if (isSuccess)
        {
            return this.activate();
        }
        else
        {
            return this.deactivate();
        }
    }

    public async checkInService(
        baseURL?: string,
        onDidServiceActivate?: Function
    ) {
        if (baseURL === this._service?.baseURL && this.isActive())
        {
            if (onDidServiceActivate !== undefined)
            {
                onDidServiceActivate();
            }
            return;
        }

        if (!baseURL) {
            showQuickPickURL(this._context, (async () =>
            {
                // baseURL is supposed not to be null or undefined by now
                baseURL = this._context.workspaceState.get('currentZeppelinServerURL');

                let isActive = await this._activateService(baseURL);
                if (isActive && onDidServiceActivate !== undefined)
                {
                    onDidServiceActivate();
                }

            }).bind(this));
        }
        else {
            let isActive = await this._activateService(baseURL);
            if (isActive && onDidServiceActivate !== undefined)
            {
                onDidServiceActivate();
            }
        }
    }

    public async listNotes()
    {
        let res = await this._service?.listNotes();
        return res?.data ? res?.data.body : [];
    }

    public async hasNote(noteId: string | undefined)
    {
        if (noteId === undefined)
        {
            return false;
        }

        for (let note of await this.listNotes())
        {
            // before Zeppelin 10.0, path of note
            // is stored in 'name' key instead of 'path'
            let path = note.path ?? note.name;
            if (!path.startsWith('/~Trash') && note.id === noteId)
            {
                return true;
            }
        }
        return false;
    }

    public async createNote(name: string, paragraphs?: ParagraphData[])
    {
        let res = await this._service?.createNote(name, paragraphs);

        if (res instanceof AxiosError)
        {
            logger.error("error in createNote", res);
            if (res.response?.status === 500)
            {
                vscode.window.showErrorMessage(
                    `Cannot create note. Please check if note name
                     is duplicated on the server.`);
            }
            else
            {
                vscode.window.showErrorMessage(`${res.code}: ${res.message}`);
            }
        }

        return res?.data.body;
    }

    public async importNote(note: any) {
        const { [RELOAD_GENERATION]: _reloadGeneration, ...serverNote } = note;
        let res = await this._service?.importNote(serverNote);

        logger.debug("importNote response", res);
        if (res instanceof AxiosError)
        {
            return undefined;
        }

        return res?.data.body;
    }

    public async doesNotebookExist(
        note: vscode.NotebookData | vscode.NotebookDocument
    ) {
        return this.isActive() && await this.hasNote(note?.metadata?.id);
    }

    public async getNoteInfo(
        note: vscode.NotebookDocument
    ) {
        let noteId = note.metadata.id;
        let res = await this.getService()?.getInfo(noteId);
    
        if (res instanceof AxiosError)
        {
            vscode.window.showWarningMessage(
                `Unable to get info for note ${noteId}, `
                + (res.response ? res.response?.data : `${res.code}: ${res.message}`)
            );
            return;
        }
        else if (res?.status === 500 || res?.status === 404)
        {
            logger.error("error in getNoteInfo", res);
            vscode.window.showErrorMessage(
                `Unable to get note info: '${noteId}' doesn't exist on the server`);
            return;
        }

        let serverNote: NoteData = res?.data.body;
        return serverNote;
    }

    public async listInterpreters()
    {
		let res = await this.getService()?.listInterpreters();
        if (res instanceof AxiosError)
        {
            vscode.window.showWarningMessage(
                `Unable to fetch interpreter information, `
                + `please manually select a language model.`);
            return;
        }

        const interpreters = res?.data?.body as any[];

        const mapInterpreter = new Map<string, string>([]);
        for (let [_, interpreter] of Object.entries(interpreters))
        {
            if (mapVSCodeLanguage.has(interpreter.id))
            {
                mapInterpreter.set(
                    interpreter.id,
                    mapVSCodeLanguage.get(interpreter.id) ?? ''
                );
            }

            for (let subname of interpreter.interpreterGroup)
            {
                let lang = subname.editor?.language ?? subname.name;
                lang = mapVSCodeLanguage.get(lang);
                if (lang === undefined)
                {
                    continue;
                }

                if (subname.defaultInterpreter)
                {
                    mapInterpreter.set(interpreter.id, lang);
                }
                mapInterpreter.set(
                    `${interpreter.id}.${subname.name}`, lang
                );
            }
        }

        return mapInterpreter;
    }

    public async getParagraphInfo(
        cell: vscode.NotebookCell
    ) {
        let res = await this.getService()?.getParagraphInfo(
            cell.notebook.metadata.id, cell.metadata.id);
        let paragraph: ParagraphData;

        if (res instanceof AxiosError)
        {
            if (res.response?.status === 404)
            {
                const paragraph = await promptCreateParagraph(this, cell);

                if (paragraph !== undefined)
                {
                    return paragraph;
                }

                await this.editWithoutParagraphUpdate(async () => {
                    await this.updateCellMetadata(
                        cell, {"status": res.response?.status}
                    );
                });
                throw res;
            }
            else
            {
                logger.debug(
                    `Unable to get paragraph info ${cell.metadata.id} 
                    in note '${cell.notebook.metadata.name}'`, res
                );
                throw res;
            }
        }
        else
        {
            paragraph = res?.data.body ?? res?.data;
        }

        logger.debug(`getParagraphInfo: got paragraph ${cell.metadata.id}, status=${paragraph.status}`);
        await this.pollUpdateCellMetadata(cell, paragraph);
        return paragraph;
    }

    private _scheduleUpdateCell(intervalMs: number)
    {
        this._timerUpdateCell = setTimeout(async () =>
        {
            await this._doUpdatePollingParagraphs();
            await this.cellStatusBar?.doUpdateVisibleCells();
            // Flush deferred metadata updates (e.g. status from
            // getParagraphInfo) so cell status bar picks them up.
            await this.applyPolledNotebookEdits();
            // Only reschedule if not cancelled
            if (this._timerUpdateCell !== undefined)
            {
                this._scheduleUpdateCell(intervalMs);
            }
        }, intervalMs);
    }

    /**
     * Run a paragraph on the Zeppelin server.
     *
     * @param sync  When `true`, waits for completion and returns parsed
     *              `NotebookCellOutputItem[]`.  When `false`, fires and
     *              returns the raw response data (caller should poll for
     *              results via execution tracking).
     */
    public async runParagraph(cell: vscode.NotebookCell, sync: boolean)
    {
        let res = await this.getService()?.runParagraph(
            cell.notebook.metadata.id, cell.metadata.id, sync
        );
        if (!sync)
        {
            return res?.data ?? [];
        }

        if (!res?.data.body)
        {
            return [];
        }

        let paragraphResult = <ParagraphResult> res?.data.body;

        let cellOutput = parseParagraphResultToCellOutput(paragraphResult, undefined, cell.metadata.id ?? '');
        await this.pollUpdateCellMetadata(
            cell, {results: paragraphResult}
        );

        return cellOutput;
    }

    public async stopParagraph(cell: vscode.NotebookCell)
    {
        let res = await this.getService()?.stopParagraph(
            cell.notebook.metadata.id, cell.metadata.id
        );
        return res?.status === 200;
    }

    public getExecutionByParagraphId(paragraphId: string)
    {
        return this._executionManager?.getExecutionByParagraphId(paragraphId);
    }

    public async registerParagraphUpdate(cell: vscode.NotebookCell)
    {
        if (this._editWithoutParagraphUpdateDepth > 0)
        {
            logger.debug("registerParagraphUpdate: cell not to be updated", cell);
            return;
        }

        if (cell.metadata.resolvingDiff)
        {
            logger.warn("registerParagraphUpdate: cell is resolving diff, skipped", cell);
            return;
        }

        logger.debug("registerParagraphUpdate", cell);

        return this._updateMutex.runExclusive(async () =>
        {
            if (!this._isLiveCell(cell) || cell.metadata.resolvingDiff
                || cell.metadata.syncConflict || cell.notebook.metadata.structureConflict) { return; }
            if (this._baseText(cell) === undefined && typeof cell.metadata.text === 'string'
                && cell.document.getText() !== cell.metadata.text) {
                this._setBase(cell, cell.metadata.text);
            }
            // Flush any deferred metadata updates inside the mutex so
            // cell.metadata.text is current and the snapshot is atomic
            // with respect to other _updateMutex holders.
            await this.applyPolledNotebookEdits();

            if (!this._mapUpdateParagraph.has(cell))
            {
                // Snapshot the server text at registration time so we can
                // detect independent server-side changes before pushing. Keep an
                // unknown base as undefined so the push path stays conservative.
                this._mapUpdateParagraph.set(cell, {
                    requestTime: Date.now(),
                    baseText: this._baseText(cell)
                });
            }
        });
    }

    /**
     * Check whether a cell has a pending (unsynced) paragraph update.
     * Used by CellStatusProvider to avoid false sync-conflict detection
     * when a local edit has not yet been pushed to the server.
     */
    public hasPendingParagraphUpdate(cell: vscode.NotebookCell): boolean
    {
        return this._mapUpdateParagraph.has(cell);
    }

    /**
     * Unregister a cell from paragraph update polling.
     * Acquires _updateMutex — do NOT call from within _updateMutex.runExclusive.
     * For internal use (already holding the mutex), call _unregisterParagraphUpdateDirect.
     */
    public async unregisterParagraphUpdate(cell: vscode.NotebookCell)
    {
        logger.debug("unregisterParagraphUpdate", cell);
        return this._updateMutex.runExclusive(async () =>
        {
            return this._mapUpdateParagraph.delete(cell);
        });
    }

    /**
     * Internal version: removes cell from update map without acquiring _updateMutex.
     * Caller MUST already hold _updateMutex.
     */
    private _unregisterParagraphUpdateDirect(cell: vscode.NotebookCell)
    {
        logger.debug("_unregisterParagraphUpdateDirect", cell);
        return this._mapUpdateParagraph.delete(cell);
    }

    /**
     * Keep a cell queued for a later poll retry without acquiring _updateMutex
     * (caller MUST already hold it). Used when a push is deferred mid-operation
     * so a directly-invoked (unregistered) update is replayed rather than lost.
     */
    private _ensureRetryRegistered(cell: vscode.NotebookCell)
    {
        if (!this._isLiveCell(cell) || this._mapUpdateParagraph.has(cell)) { return; }
        // Seed the content base the same way registerParagraphUpdate does, so a
        // deferred direct push does not later treat an unknown base as empty and
        // overwrite an independent server change.
        if (this._baseText(cell) === undefined && typeof cell.metadata.text === 'string'
            && cell.document.getText() !== cell.metadata.text) {
            this._setBase(cell, cell.metadata.text);
        }
        this._mapUpdateParagraph.set(cell, {
            requestTime: Date.now(),
            baseText: this._baseText(cell)
        });
    }

    public async updatePollingParagraphsDirect() {
        logger.debug("updatePollingParagraphsDirect", this._mapUpdateParagraph);
        // let notebookCells = Array.from(this._mapUpdateParagraph.keys());
        return this._updateMutex.runExclusive(async () => {
            // Promise.all(notebookCells.map(this.updateParagraph.bind(this)))
            for (let cell of this._mapUpdateParagraph.keys())
            {
                await this._updateParagraph(cell);
            }
            logger.debug("updatePollingParagraphsDirect ends");
        });
    }

    public async editWithoutParagraphUpdate(func: () => Promise<void>)
    {
        return this._editMutex.runExclusive(async () =>
        {
            this._editWithoutParagraphUpdateDepth++;
            try
            {
                return await func();
            }
            finally
            {
                this._editWithoutParagraphUpdateDepth--;
            }
        });
    }

    private async _doUpdatePollingParagraphs()
    {
        let config = vscode.workspace.getConfiguration('zeppelin');
        let throttleTime: number = config.get('autosave.throttleTime', 3);

        logger.debug("_doUpdatePollingParagraphs", this._mapUpdateParagraph);
        for (let [cell, entry] of this._mapUpdateParagraph)
        {
            if (cell.metadata.resolvingDiff || cell.metadata.syncConflict !== undefined)
            {
                logger.warn("_doUpdatePollingParagraphs: cell has conflict or resolving diff, skipped", cell);
                continue;
            }
            let requestTime = entry.requestTime;
            if (!this.isNoteSyncing(cell.notebook)   // disregard syncing cells
                && throttleTime * 1000 < Date.now() - requestTime) {
                if (!this._isLiveCell(cell))
                {
                    logger.debug("_doUpdatePollingParagraphs: deleted cell", cell);
                }
                await this.updateParagraph(cell);
            }
        }
    }

    public async replaceNoteCells(
        note: vscode.NotebookDocument,
        range: vscode.NotebookRange,
        cells: vscode.NotebookCellData[]
    ) {
        const editor = new vscode.WorkspaceEdit();
        let edit = vscode.NotebookEdit.replaceCells(
            // update based on new metadata provided
            range, cells
        );
        editor.set(note.uri, [edit]);
        
        return vscode.workspace.applyEdit(editor);
    }

    public async insertNoteCells(
        note: vscode.NotebookDocument,
        index: number,
        cells: vscode.NotebookCellData[]
    ) {
        const editor = new vscode.WorkspaceEdit();
        let edit = vscode.NotebookEdit.insertCells(
            index, cells
        );
        editor.set(note.uri, [edit]);

        return vscode.workspace.applyEdit(editor);
    }

    public async deleteNoteCells(
        note: vscode.NotebookDocument,
        range: vscode.NotebookRange
    ) {
        const editor = new vscode.WorkspaceEdit();
        let edit = vscode.NotebookEdit.deleteCells(range);
        editor.set(note.uri, [edit]);

        return vscode.workspace.applyEdit(editor);
    }

    public async updateNoteMetadata(
        note: vscode.NotebookDocument,
        metadata: { [key: string]: any }
    ) {
        const editor = new vscode.WorkspaceEdit();
        let edit = vscode.NotebookEdit.updateNotebookMetadata(
            // update based on new metadata provided
            Object.assign({}, note.metadata, metadata)
        );
        editor.set(note.uri, [edit]);
        
        return vscode.workspace.applyEdit(editor);
    }

    public async updateCellMetadata(
        cell: vscode.NotebookCell,
        metadata: { [key: string]: any }
    ) {
        const editor = new vscode.WorkspaceEdit();
        let edit = vscode.NotebookEdit.updateCellMetadata(
            cell.index,
            // update based on new metadata provided
            Object.assign({}, cell.metadata, metadata)
        );
        editor.set(cell.document.uri, [edit]);

        return vscode.workspace.applyEdit(editor);
    }

    public async removeCellMetadata(
        cell: vscode.NotebookCell,
        keys: string[]
    ) {
        const editor = new vscode.WorkspaceEdit();
        let meta = {...cell.metadata};
        for (let k of keys)
        {
            delete meta[k]; 
        }
        let edit = vscode.NotebookEdit.updateCellMetadata(
            cell.index,
            // update based on revised metadata
            meta
        );
        editor.set(cell.document.uri, [edit]);

        return vscode.workspace.applyEdit(editor);
    }

    public pollUpdateCellMetadata(
        cell: vscode.NotebookCell,
        metadata: { [key: string]: any }
    ) {
        this._baseText(cell);
        return this.editWithoutParagraphUpdate(async () => {
            if (!this._isLiveCell(cell))
            {
                this._mapNotebookMetadataPatch.delete(cell);
                return;
            }

            // Accumulate partial patches so that successive calls
            // (e.g. {status} then {results}) merge into one patch
            // instead of each snapshot overwriting the other's fields.
            let existing = this._mapNotebookMetadataPatch.get(cell);
            if (existing !== undefined)
            {
                Object.assign(existing, metadata);
            }
            else
            {
                this._mapNotebookMetadataPatch.set(cell, { ...metadata });
            }
        })
    }

    public async editNote(
        note: vscode.NotebookDocument,
        replaceRange?: vscode.NotebookRange,
        replaceCells?: vscode.NotebookCellData[],
        insertIndex?: number,
        insertCells?: vscode.NotebookCellData[],
        deleteRange?: vscode.NotebookRange,
        metadata?: { [key: string]: any }
    ) {
        let aryEdits = [];
        const editor = new vscode.WorkspaceEdit();

        if (replaceRange !== undefined && replaceCells !== undefined)
        {
            aryEdits.push(vscode.NotebookEdit.replaceCells(replaceRange, replaceCells));
        }
        if (insertIndex !== undefined && insertCells !== undefined)
        {
            aryEdits.push(vscode.NotebookEdit.insertCells(insertIndex, insertCells));
        }
        if (deleteRange !== undefined)
        {
            aryEdits.push(vscode.NotebookEdit.deleteCells(deleteRange));
        }
        if (metadata !== undefined)
        {
            aryEdits.push(vscode.NotebookEdit.updateNotebookMetadata(metadata));
        }

        editor.set(note.uri, aryEdits);
        return vscode.workspace.applyEdit(editor);
    }

    private _registerSyncNote(note: vscode.NotebookDocument) {
        this._mapSyncNote.set(note, Date.now());
    }

    private _unregisterSyncNote(note: vscode.NotebookDocument) {
        if (this._mapSyncNote.has(note))
        {
            this._mapSyncNote.delete(note);
        }
    }

    public isNoteSyncing(note: vscode.NotebookDocument | undefined) {
        if (note === undefined)
        {
            return false;
        }
        return this._mapSyncNote.has(note);
    }

    /**
     * Convert a live NotebookCell to NotebookCellData so it can survive
     * a full-cell replace operation. Preserves kind, text, language,
     * metadata and outputs.
     */
    private _cellToCellData(cell: vscode.NotebookCell): vscode.NotebookCellData
    {
        let cellData = new vscode.NotebookCellData(
            cell.kind,
            cell.document.getText(),
            cell.document.languageId
        );
        cellData.metadata = { ...cell.metadata };
        cellData.outputs = cell.outputs.map(output =>
            new vscode.NotebookCellOutput(
                output.items.map(item =>
                    new vscode.NotebookCellOutputItem(item.data, item.mime)
                ),
                output.metadata
            )
        );
        return cellData;
    }

    /**
     * Reconcile by stable paragraph id without replacing live cells. Content
     * bases are text snapshots; ordered paragraph ids are the structural token.
     * Safe local edits stay queued, clean remote edits fast-forward, and divergent
     * edits use the existing diff UI. Ambiguous structure is preserved and blocked.
     */
    public async syncNote(note: vscode.NotebookDocument) {
        if (!!!note.metadata || !!!note.metadata.id)
        {
            vscode.window.showWarningMessage("Unable to sync note as note id is not found");
            return;
        }

        // Polling lock order: _cellStatusUpdateMutex -> _updateMutex -> _editMutex.
        // While holding this lock, never await the status mutex (including status-provider calls).
        return await this._updateMutex.runExclusive(async () => {

        const deletionEpoch = this._deletionEpoch.get(note) ?? 0;
        const deletionChanged = () => (this._deletionEpoch.get(note) ?? 0) !== deletionEpoch
            || (this._pendingDeletions.get(note)?.size ?? 0) > 0;
        if (note.isClosed || deletionChanged()) { return; }
        this._registerSyncNote(note);
        try {
        logger.info("syncNote start");

        let serverNote = await this.getNoteInfo(note);
        if (serverNote === undefined)
        {
            logger.warn("syncNote failed");
            this._unregisterSyncNote(note);
            return;
        }

        if (note.isClosed || deletionChanged()) { return; }
        let serverParagraphs = serverNote.paragraphs ?? [];
        const serverIds = serverParagraphs.map(p => p.id);


        // Build lookup: server paragraph id → ParagraphData
        let serverParagraphMap = new Map<string, ParagraphData>();
        for (let p of serverParagraphs)
        {
            serverParagraphMap.set(p.id, p);
        }

        await this.editWithoutParagraphUpdate(async () =>
        {
            if (note.isClosed || deletionChanged()) { return; }
            const structuralConflict = this._classifyNoteStructure(note, serverParagraphs) === 'conflict';

            // Build lookup: local cell id → NotebookCell
            let localCellMap = new Map<string, vscode.NotebookCell>();
            for (let cell of note.getCells())
            {
                if (cell.metadata.id !== undefined)
                {
                    localCellMap.set(cell.metadata.id, cell);
                }
            }

            await this._writeStructureConflict(note, serverParagraphMap, structuralConflict);
            // --- Phase 1: In-place updates for matched cells ---
            // Structural-conflict flagging is handled by _writeStructureConflict.
            let resumePromises: Promise<void>[] = [];
            for (let cell of note.getCells())
            {
                let serverParagraph = serverParagraphMap.get(cell.metadata.id);
                if (serverParagraph === undefined) { continue; }

                let serverCellData = parseParagraphToCellData(serverParagraph);

                if (!structuralConflict) {
                    await this._reconcileCell(cell, serverParagraph);
                }

                // Resume execution status for this cell
                if (this._executionManager)
                {
                    resumePromises.push(
                        this._executionManager.resumeExecutionStatus(cell, serverCellData)
                    );
                }
            }

            // --- Phase 2: Insert server-only paragraphs ---
            // Walk server paragraphs in order, tracking the last matched
            // local cell index so we know where to insert server-only ones.
            let pendingInsertions: {
                index: number,
                cellData: vscode.NotebookCellData
            }[] = [];
            let lastMatchedLocalIndex = -1;

            const claimed = new Set<vscode.NotebookCell>();
            for (let serverParagraph of structuralConflict ? [] : serverParagraphs)
            {
                let localCell = localCellMap.get(serverParagraph.id);
                if (localCell !== undefined)
                {
                    lastMatchedLocalIndex = localCell.index;
                }
                else
                {
                    const candidate = note.getCells()[serverParagraphs.indexOf(serverParagraph)];
                    if (candidate && candidate.metadata.id === undefined && !claimed.has(candidate)
                        && candidate.document.getText() === (serverParagraph.text ?? '')) {
                        claimed.add(candidate);
                        lastMatchedLocalIndex = candidate.index;
                        continue;
                    }
                    // Server-only paragraph — schedule insertion after
                    // the last matched local cell.
                    let serverCellData = parseParagraphToCellData(serverParagraph);
                    pendingInsertions.push({
                        index: lastMatchedLocalIndex + 1,
                        cellData: serverCellData
                    });
                }
            }

            // Insert from bottom to top so earlier insertions don't
            // shift the indices of later ones.
            for (let i = pendingInsertions.length - 1; i >= 0; i--)
            {
                if (deletionChanged()) { return; }
                let { index, cellData } = pendingInsertions[i];
                await this.insertNoteCells(note, index, [cellData]);
            }

            // Resume execution status for newly inserted cells
            for (let ins of pendingInsertions)
            {
                // After all insertions, cell indices may have shifted.
                // Re-locate by paragraph id.
                let paragraphId = ins.cellData.metadata?.id;
                if (paragraphId === undefined) { continue; }
                for (let cell of note.getCells())
                {
                    if (cell.metadata.id === paragraphId)
                    {
                        // Seed the content base so an edit made before the next
                        // poll does not flag a conflict against the inserted text.
                        this._setBase(cell, serverParagraphMap.get(paragraphId)?.text ?? '');
                        if (this._executionManager)
                        {
                            resumePromises.push(
                                this._executionManager.resumeExecutionStatus(
                                    cell, ins.cellData
                                )
                            );
                        }
                        break;
                    }
                }
            }

            // Wait for all resumeExecutionStatus calls to complete
            // before releasing the sync lock.
            await Promise.all(resumePromises);

            // Update note-level metadata with server info
            await this.updateNoteMetadata(note, serverNote);
            if (!structuralConflict) { this._structureBases.set(note, serverIds); }
        });
        } finally {
        this._unregisterSyncNote(note);
        }

        logger.info("syncNote end");
    });
    }

    // public async syncNote(note: vscode.NotebookDocument | undefined) {
    //     return this._updateMutex.runExclusive(async () => this._syncNote(note));
    // }

    /**
     * Accept the remote (server) version of a cell, replacing local content
     * and clearing the syncConflict and resolvingDiff markers.
     */
    public async acceptRemoteCell(cell: vscode.NotebookCell)
    {
        return this._updateMutex.runExclusive(async () => {
        if (!this._isLiveCell(cell)) { return; }
        let conflict: ParagraphData | undefined = cell.metadata.syncConflict;
        if (conflict === undefined)
        {
            return;
        }
        logger.info(`remote cell revision accepted`, cell);

        let serverCellData = parseParagraphToCellData(conflict);
        // Clear the conflict and resolving markers on the replacement cell
        let meta = { ...serverCellData.metadata };
        delete meta.syncConflict;
        delete meta.resolvingDiff;
        serverCellData.metadata = meta;

        await this.editWithoutParagraphUpdate(async () =>
        {
            if (!this._isLiveCell(cell)) { return; }
            // Compute the range from the live cell here: a removal while we
            // waited for the edit lock could have shifted its index.
            const replaceRange = new vscode.NotebookRange(cell.index, cell.index + 1);
            if (await this.replaceNoteCells(cell.notebook, replaceRange, [serverCellData])) {
                this._setBase(cell, conflict.text ?? "");
            }
        });
        });
    }

    /**
     * Accept the local version of a cell, pushing local text to the server
     * and clearing the syncConflict and resolvingDiff markers.
     */
    public async acceptLocalCell(cell: vscode.NotebookCell)
    {
        return this._updateMutex.runExclusive(async () => {
        if (!this._isLiveCell(cell) || cell.notebook.metadata.structureConflict) { return; }
        if (cell.metadata.syncConflict === undefined)
        {
            return;
        }
        const fresh = await this.getService()?.getParagraphInfo(cell.notebook.metadata.id, cell.metadata.id);
        if (!this._isLiveCell(cell) || !fresh || fresh instanceof AxiosError) { return; }
        const remote: ParagraphData = fresh.data.body ?? fresh.data;
        if (remote.text !== cell.metadata.syncConflict.text) {
            await this.editWithoutParagraphUpdate(async () => {
                if (this._isLiveCell(cell)) { await this.updateCellMetadata(cell, { syncConflict: remote }); }
            });
            return;
        }
        logger.info(`local cell revision accepted`, cell);

        // Clear conflict markers
        await this.editWithoutParagraphUpdate(async () =>
        {
            // let meta = {...cell.metadata}
            // delete meta.syncConflict;
            // delete meta.resolvingDiff;
            await this.removeCellMetadata(cell, ["syncConflict", "resolvingDiff"]);
        });

        // Push local text to server
        try
        {
            await this.updateParagraphText(cell);
        }
        catch (err)
        {
            logger.error("acceptLocalCell: error pushing local text to server", err);
            // Restore the conflict marker so the user keeps the Keep Local /
            // Accept Remote recovery controls after a failed push.
            await this.editWithoutParagraphUpdate(async () => {
                if (this._isLiveCell(cell) && cell.metadata.syncConflict === undefined) {
                    await this.updateCellMetadata(cell, { syncConflict: remote });
                }
            });
            vscode.window.showErrorMessage(
                `Failed to push local changes to server: ${err instanceof Error ? err.message : err}`
            );
        }
        });
    }

    /**
     * Resolve a note-level structural conflict by ADOPTING the server structure:
     * rebuild the local notebook to exactly match the server's paragraph set,
     * order, and text, then clear the conflict. Discards local structural edits.
     */
    public async resolveStructureAcceptRemote(note: vscode.NotebookDocument) {
        return this._updateMutex.runExclusive(async () => {
            // Re-check under the lock: a stale warning button or palette command
            // must not rebuild a note whose conflict has already been resolved.
            if (note.isClosed || typeof note.metadata?.id !== 'string'
                || !note.metadata.structureConflict) { return; }
            const serverNote = await this.getNoteInfo(note);
            if (!serverNote || note.isClosed) { return; }
            // A missing paragraph list is not evidence of an empty notebook —
            // only an explicit array is. Abort rather than erase the local cells.
            if (!Array.isArray(serverNote.paragraphs)) {
                logger.warn('resolveStructureAcceptRemote: server returned no paragraph list; aborting');
                vscode.window.showWarningMessage(
                    'Could not read the server notebook structure. Resolution aborted to avoid data loss.');
                return;
            }
            const serverParagraphs = serverNote.paragraphs;
            const serverCells = serverParagraphs.map(parseParagraphToCellData);
            let replaced = false;
            await this.editWithoutParagraphUpdate(async () => {
                if (note.isClosed) { return; }
                const fullRange = new vscode.NotebookRange(0, note.getCells().length);
                if (!await this.replaceNoteCells(note, fullRange, serverCells)) { return; }
                replaced = true;
                this._revisionBases.set(note,
                    new Map(serverParagraphs.map(p => [p.id, p.text ?? ''])));
                this._structureBases.set(note, serverParagraphs.map(p => p.id));
                await this.updateNoteMetadata(note, { ...serverNote, structureConflict: false });
            });
            if (replaced) { logger.info('resolveStructureAcceptRemote: adopted server structure'); }
            else { logger.warn('resolveStructureAcceptRemote: replace failed; conflict left set'); }
        });
    }

    /**
     * Resolve a note-level structural conflict by KEEPING the local structure:
     * delete server paragraphs absent locally, create local-only cells, reorder
     * the server to the local order, push local text, then clear the conflict.
     */
    public async resolveStructureKeepLocal(note: vscode.NotebookDocument) {
        return this._updateMutex.runExclusive(async () => {
            const noteId = note.metadata?.id;
            const service = this._service;
            // Re-check under the lock: a stale warning button or palette command
            // must not mutate the server for a note that is no longer conflicted.
            if (note.isClosed || typeof noteId !== 'string' || !service
                || !note.metadata.structureConflict) { return; }
            const ok = (res: any) => res !== undefined && !(res instanceof AxiosError)
                && (typeof res.status !== 'number' || (res.status >= 200 && res.status < 300));
            const serverNote = await this.getNoteInfo(note);
            if (!serverNote || note.isClosed) { return; }
            const serverIds = new Set((serverNote.paragraphs ?? []).map(p => p.id));
            const localIds = new Set(note.getCells()
                .map(c => c.metadata.id).filter((id): id is string => typeof id === 'string'));
            let allOk = true;

            // 1. Delete server paragraphs that no longer exist locally.
            for (const id of serverIds) {
                if (!localIds.has(id)) { allOk = ok(await service.deleteParagraph(noteId, id)) && allOk; }
            }
            // 2. (Re)create local cells with no matching server paragraph — both
            //    brand-new cells (id === undefined) and cells the server deleted
            //    (id absent from the server). createParagraph assigns a fresh id.
            for (const cell of note.getCells()) {
                const id = cell.metadata.id;
                if (id === undefined || !serverIds.has(id)) {
                    try { await this.createParagraph(cell); }
                    catch (err) { allOk = false; logger.warn('resolveStructureKeepLocal: create failed', err); }
                }
            }
            // 3. Reorder the server to match the local order (ids now current).
            const orderedCells = note.getCells();
            for (let i = 0; i < orderedCells.length; i++) {
                const id = orderedCells[i].metadata.id;
                if (typeof id === 'string') { allOk = ok(await service.moveParagraphToIndex(noteId, id, i)) && allOk; }
            }
            // 4. Push local text so the server content matches local. On success
            //    updateParagraphText records the confirmed base; a failed push
            //    leaves that cell unresolved rather than faking a clean base.
            const pushed = new Set<string>();
            for (const cell of orderedCells) {
                const id = cell.metadata.id;
                if (typeof id === 'string') {
                    try { await this.updateParagraphText(cell); pushed.add(id); }
                    catch (err) { allOk = false; logger.warn('resolveStructureKeepLocal: text push failed', err); }
                }
            }
            // 5. Clear markers only for cells whose push was confirmed, and clear
            //    the note-level flag only when every mutation succeeded, so an
            //    unresolved cell is never silently treated as reconciled.
            await this.editWithoutParagraphUpdate(async () => {
                if (note.isClosed) { return; }
                for (const cell of note.getCells()) {
                    const id = cell.metadata.id;
                    if (typeof id === 'string' && pushed.has(id)
                        && (cell.metadata.syncConflict !== undefined
                            || cell.metadata.resolvingDiff !== undefined)) {
                        await this.removeCellMetadata(cell, ['syncConflict', 'resolvingDiff']);
                    }
                }
                if (allOk) {
                    this._structureBases.set(note, note.getCells()
                        .map(c => c.metadata.id).filter((id): id is string => typeof id === 'string'));
                    await this.updateNoteMetadata(note, { structureConflict: false });
                }
            });
            if (allOk) { logger.info('resolveStructureKeepLocal: pushed local structure'); }
            else {
                logger.warn('resolveStructureKeepLocal: some operations failed; conflict left set');
                vscode.window.showWarningMessage(
                    'Some paragraphs could not be pushed to the server. Try resolving again or check the connection.');
            }
        });
    }

    public async applyPolledNotebookEdits() {
        return this.editWithoutParagraphUpdate(async () => {
            for (let [cell, patch] of this._mapNotebookMetadataPatch)
            {
                // Cell was replaced or deleted (e.g. acceptRemoteCell) —
                // the old object is orphaned with index === -1.  Drop the
                // stale patch instead of creating an invalid edit.
                if (!this._isLiveCell(cell))
                {
                    this._mapNotebookMetadataPatch.delete(cell);
                    continue;
                }

                if (cell.metadata.resolvingDiff
                    || cell.metadata.syncConflict !== undefined)
                {
                    continue;
                }

                // Build the edit from the CURRENT cell.metadata merged
                // with the accumulated patch, so we never overwrite
                // live fields with a stale snapshot.
                let edit = vscode.NotebookEdit.updateCellMetadata(
                    cell.index,
                    Object.assign({}, cell.metadata, patch)
                );
                let editor = new vscode.WorkspaceEdit();
                editor.set(cell.document.uri, [edit]);
                await vscode.workspace.applyEdit(editor);

                // Delete only entries that were successfully applied
                this._mapNotebookMetadataPatch.delete(cell);
            }
        })
    }

    public async createParagraph(cell: vscode.NotebookCell) {
        if (!this._isLiveCell(cell)) { return; }
        let text = cell.document.getText();
        let lineNumbers = vscode.workspace.getConfiguration("editor")
            .get("lineNumbers", vscode.TextEditorLineNumbersStyle.Off);

		let lang = mapZeppelinLanguage.get(cell.document.languageId) ?? "plain_text";
        let config = {
            "lineNumbers": lineNumbers !== vscode.TextEditorLineNumbersStyle.Off,
            "editorMode": `ace/mode/${lang}`,
            "editorSetting": {
                "language": lang,
                "editOnDblClick": false,
                "completionKey": "TAB",
                "completionSupport": cell.kind !== vscode.NotebookCellKind.Markup
            }
        };

        let res = await this._service?.createParagraph(
            cell.notebook.metadata.id, text, cell.index, '', config);
        if (res instanceof AxiosError)
        {
            vscode.window.showWarningMessage(`Create paragraph failed with message: ${res.message}`);
            throw res;
        }

        await this.editWithoutParagraphUpdate(async () => {
            if (!this._isLiveCell(cell)) { return; }
            await this.updateCellMetadata(
                cell,
                {
                    id: res?.data.body,
                    config, text
                }
            );
        });
        if (this._isLiveCell(cell)) { this._setBase(cell, text); }
        return <ParagraphData>{...cell.metadata};
    }

    public async updateParagraphText(cell: vscode.NotebookCell) {
        if (!this._isLiveCell(cell)) { return; }
        let text = cell.document.getText();
        let res = await this._service?.updateParagraphText(
            cell.notebook.metadata.id, cell.metadata.id, text
        );
        if (res instanceof AxiosError)
        {
            logger.error("error in updateParagraphText", res);
            await this.editWithoutParagraphUpdate(async () => {
                await this.updateCellMetadata(cell, {"status": res.response?.status});
            })
            throw res;
        }

        if (res !== undefined && this._isLiveCell(cell)) { this._setBase(cell, text); }
        await this.pollUpdateCellMetadata(cell, { ...res?.data.body, text });
    }

    public async updateParagraphConfig(cell: vscode.NotebookCell) {
        var lineNumbers = vscode.workspace.getConfiguration("editor")
            .get("lineNumbers", vscode.TextEditorLineNumbersStyle.Off)
            !== vscode.TextEditorLineNumbersStyle.Off;

        let lang = mapZeppelinLanguage.get(cell.document.languageId) ?? "plain_text";
        let config = {
            "lineNumbers": cell.metadata?.config.lineNumbers ?? lineNumbers,
            "editorMode": `ace/mode/${lang}`,
            "editorSetting": {
                "language": lang,
                "editOnDblClick": false,
                "completionKey": "TAB",
                "completionSupport": cell.kind !== vscode.NotebookCellKind.Markup
            } };
    
        let res = await this._service?.updateParagraphConfig(
            cell.notebook.metadata.id, cell.metadata.id, config
        );
        if (res instanceof AxiosError)
        {
            logger.error("error in updateParagraphConfig", res);
            await this.editWithoutParagraphUpdate(async () => {
                await this.updateCellMetadata(cell, {"status": res.response?.status});
            });
            throw res;
        }

        logger.debug(`UpdateParagraphConfig: pollUpdateCellMetadata`);
        await this.pollUpdateCellMetadata(cell, res?.data.body);
    }

    private async _updateParagraph(cell: vscode.NotebookCell) {
        try {
            if (!this._isLiveCell(cell)) {
                this._mapUpdateParagraph.delete(cell);
                this._mapNotebookMetadataPatch.delete(cell);
                return;
            }
            // Skip cells with an unresolved sync conflict — don't push
            // local changes until the user resolves the conflict.
            if (cell.metadata.syncConflict !== undefined)
            {
                logger.warn("updateParagraph: cell has sync conflict, skipped", cell);
                this._unregisterParagraphUpdateDirect(cell);
                return;
            }

            if (!this._isLiveCell(cell) || cell.metadata.resolvingDiff
                || cell.notebook.metadata.structureConflict) {
                this._mapUpdateParagraph.delete(cell);
                this._mapNotebookMetadataPatch.delete(cell);
                return;
            }

            const note = cell.notebook;
            const hasBase = this._structureBases.has(note) || note.metadata.paragraphs !== undefined;
            // Mirror syncNote via the shared classifier: only a genuine conflict
            // pauses pushes. Remote-only additions and in-flight local deletions
            // are not conflicts, so skip while a deletion is registered. Id-less
            // cells also classify here so a reorder already visible on the server
            // is caught before the create adopts it as the new base.
            if (hasBase && (this._pendingDeletions.get(note)?.size ?? 0) === 0) {
                const freshNote = await this.getNoteInfo(note);
                if (!freshNote || !this._isLiveCell(cell)) { this._ensureRetryRegistered(cell); return; }
                if ((this._pendingDeletions.get(note)?.size ?? 0) > 0) { this._ensureRetryRegistered(cell); return; }
                const serverParagraphs = freshNote.paragraphs ?? [];
                if (this._classifyNoteStructure(note, serverParagraphs) === 'conflict') {
                    const serverMap = new Map(serverParagraphs.map(p => [p.id, p]));
                    let wrote = false;
                    await this.editWithoutParagraphUpdate(async () => {
                        // Re-check under the edit lock: a deletion registered while
                        // we waited must not be latched behind a stale conflict.
                        if (!this._isLiveCell(cell)
                            || (this._pendingDeletions.get(note)?.size ?? 0) > 0) { return; }
                        await this._writeStructureConflict(note, serverMap, true);
                        wrote = true;
                    });
                    // Bailed on a deletion registered while waiting — replay rather
                    // than drop a directly-invoked (unregistered) cell.
                    if (!wrote) { this._ensureRetryRegistered(cell); }
                    return;
                }
            }

            // A deletion in flight shifts local indices and the structure. Defer
            // every push — including id-less creation, so a reorder already on the
            // server is classified on retry instead of silently adopted as the new
            // base — until it settles. Register for retry first: a directly-invoked
            // (cellReplaced/cellAdded) cell is not yet in the poll map, so a bare
            // return would drop it.
            if ((this._pendingDeletions.get(note)?.size ?? 0) > 0) {
                this._ensureRetryRegistered(cell);
                return;
            }

            // create corresponding paragraph when a cell is newly created
            if (cell.metadata.id === undefined)
            {
                logger.debug(`updateParagraph: cell to be created`, cell);
                await this.createParagraph(cell);
                logger.debug(`updateParagraph: sync cell metadata`, cell);
                await this.updateNoteMetadata(
                    cell.notebook,
                    await this.getNoteInfo(cell.notebook) ?? {}
                );
                if (this._isLiveCell(cell) && cell.notebook.metadata.paragraphs) {
                    this._structureBases.set(cell.notebook, cell.notebook.metadata.paragraphs.map((p: ParagraphData) => p.id));
                }
            }
            // check if cell index has changed
            else if (cell.index !==
                (cell.notebook.metadata.paragraphs ?? []).findIndex(
                    (paragraph: ParagraphData) => paragraph.id === cell.metadata.id))
            {
                logger.debug(`updateParagraph: cell position to be changed`, cell);
                // cell index has changed, update to server
                await this.getService()?.moveParagraphToIndex(
                    cell.notebook.metadata.id, cell.metadata.id, cell.index
                );
                logger.debug(`updateParagraph: sync cell metadata`, cell);
                await this.updateNoteMetadata(
                    cell.notebook,
                    await this.getNoteInfo(cell.notebook) ?? {}
                );
                if (this._isLiveCell(cell) && cell.notebook.metadata.paragraphs) {
                    this._structureBases.set(cell.notebook, cell.notebook.metadata.paragraphs.map((p: ParagraphData) => p.id));
                }
            }
            else
            {
                // Before pushing local changes, check whether the server
                // paragraph has changed independently since the edit was
                // registered.  If so, flag a sync conflict instead of
                // blindly overwriting the server version.
                //
                // NOTE (TOCTOU): There is an inherent time-of-check to
                // time-of-use gap between this fetch and the subsequent
                // updateParagraphConfig/updateParagraphText calls.  The
                // server paragraph could change again in that window.
                // True atomic conflict resolution would require server-
                // side locking or optimistic concurrency (e.g. ETags),
                // which the Zeppelin REST API does not currently support.
                let mapEntry = this._mapUpdateParagraph.get(cell);
                // Only a tracked session/registration base is trustworthy. With
                // none, a text divergence is treated as a conflict rather than
                // overwriting an independent server change (e.g. a remote clear).
                let base = this._baseText(cell) ?? mapEntry?.baseText;

                let freshRes = await this.getService()?.getParagraphInfo(
                    cell.notebook.metadata.id, cell.metadata.id
                );
                if (!this._isLiveCell(cell) || cell.metadata.resolvingDiff || cell.metadata.syncConflict) { return; }
                if (freshRes === undefined || freshRes instanceof AxiosError) { return; }
                if (freshRes !== undefined && !(freshRes instanceof AxiosError))
                {
                    let serverParagraph: ParagraphData = freshRes.data.body ?? freshRes.data;
                    let serverText = serverParagraph.text ?? '';
                    let localText = cell.document.getText();

                    if (localText !== serverText && (base === undefined || serverText !== base))
                    {
                        // Server changed independently — flag conflict
                        // instead of pushing.
                        logger.warn("updateParagraph: server changed independently, flagging sync conflict");
                        await this.editWithoutParagraphUpdate(async () => {
                            await this.updateCellMetadata(cell, {
                                syncConflict: serverParagraph
                            });
                        });
                        // Unregister without pushing
                        this._unregisterParagraphUpdateDirect(cell);
                        return;
                    }
                }

                logger.debug("updateParagraph: updateParagraphConfig");
                let res = await this.updateParagraphConfig(cell);
                if (!this._isLiveCell(cell)) { return; }
                logger.debug("updateParagraph: updateParagraphText");
                res = await this.updateParagraphText(cell);
            }

            if (cell.kind <= vscode.NotebookCellKind.Markup)
            {
                // need to call remote execution for markup paragraph languages
                // so remote notebook paragraph result could be generated
                // as markup languages are rendered locally
                await this.runParagraph(cell, false);
            }
        } catch (err)
        {
            logger.error("error in _updateParagraph", err);
            if (cell.metadata.id === undefined)
            {
                // retry creating cell
                return;
            }
            // Notify the user about the failed update so errors
            // are not silently swallowed for existing paragraphs.
            vscode.window.showWarningMessage(
                `Failed to update paragraph ${cell.metadata.id}: `
                + `${err instanceof Error ? err.message : err}`
            );
        }

        // unregister cell from poll, as the update is either finished or failed now
        // Note: _updateParagraph is always called from within _updateMutex, use direct version
        this._unregisterParagraphUpdateDirect(cell);

        // Flush deferred metadata updates (queued by pollUpdateCellMetadata)
        // while still holding updateMutex. This ensures cell.metadata.text is
        // current before the next registerParagraphUpdate can snapshot baseText,
        // preventing false sync-conflict detection on rapid edit-execute cycles.
        await this.applyPolledNotebookEdits();
    }

    public async updateParagraph(cell: vscode.NotebookCell)
    {
        return this._updateMutex.runExclusive(
            async () => 
            {
                return await this._updateParagraph(cell);
            }
        );
    }

    /**
     * Auto-detect the cell language from the Magic command (e.g. `%python`, `%spark.sql`)
     * in the cell text. Uses the cached interpreter map to resolve the interpreter ID
     * to a VS Code language ID, then applies it via `vscode.languages.setTextDocumentLanguage`.
     */
    public async autoDetectCellLanguage(cell: vscode.NotebookCell)
    {
        // Extract the full interpreter ID from the Magic command
        // (return_full = true -> e.g. "spark.pyspark"; false -> root group "spark")
        let fullInterpreterId = parseCellInterpreter(cell, true);
        if (fullInterpreterId === undefined)
        {
            return;
        }

        // Use cached interpreter map; if not available, skip silently
        let interpreterMap = this._mapInterpreterCache;
        if (interpreterMap === undefined)
        {
            logger.warn("autoDetectCellLanguage: interpreter cache not available, skipping");
            return;
        }

        // Look up by full ID first (e.g. spark.sql), then by root ID (e.g. spark)
        let vscLang = interpreterMap.get(fullInterpreterId);
        if (vscLang === undefined)
        {
            let rootInterpreterId = parseCellInterpreter(cell, false);
            if (rootInterpreterId !== undefined)
            {
                vscLang = interpreterMap.get(rootInterpreterId);
            }
        }

        if (vscLang === undefined)
        {
            logger.warn(`autoDetectCellLanguage: unknown interpreter '${fullInterpreterId}'`);
            return;
        }

        // Skip if language already matches
        if (cell.document.languageId === vscLang)
        {
            return;
        }

        await this._applyCellLanguage(cell, vscLang);
    }

    /**
     * Apply a VS Code language ID to a notebook cell using
     * `vscode.languages.setTextDocumentLanguage`, then sync the metadata
     * config to match.
     */
    private async _applyCellLanguage(cell: vscode.NotebookCell, vscLang: string)
    {
        try
        {
            await this.editWithoutParagraphUpdate(async () =>
            {
                await vscode.languages.setTextDocumentLanguage(cell.document, vscLang);

                // Sync metadata config to match the new language
                let zepLang = mapZeppelinLanguage.get(vscLang) ?? 'plain_text';

                await this.updateCellMetadata(cell, {
                    config: {
                        ...cell.metadata.config,
                        editorMode: `ace/mode/${zepLang}`,
                        editorSetting: {
                            ...cell.metadata.config?.editorSetting,
                            language: zepLang
                        }
                    }
                });
            });

            logger.debug(`autoDetectCellLanguage: set language to '${vscLang}'`);
        }
        catch (err)
        {
            logger.error('_applyCellLanguage error', err);
            vscode.window.showWarningMessage(
                `Unable to auto-detect cell language '${vscLang}'. `
                + `Please select it manually.`
            );
        }
    }
}
