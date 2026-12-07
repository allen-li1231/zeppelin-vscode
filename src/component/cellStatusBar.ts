import * as vscode from 'vscode';
import { AxiosError } from 'axios';
import { ZeppelinKernel } from '../extension/notebookKernel';
import { isLocalNotebookCell } from '../common/common';
import { logger } from '../common/logger';
import { Mutex } from './mutex';
import { parseCellInterpreter } from '../common/parser';


export class CellStatusProvider implements vscode.NotebookCellStatusBarItemProvider {
    private _mapInterpreterStatus = new Map<string, string>();
    private _setCell = new Set<vscode.NotebookCell>();
    public kernel: ZeppelinKernel;
    private readonly _cellStatusUpdateMutex = new Mutex("_cellStatusUpdate");
    private _timerUpdateCellStatus?: ReturnType<typeof setTimeout>;

    constructor(kernel: ZeppelinKernel) {
        this.kernel = kernel;
        // caller should use scheduleTracking() when the kernel is active
    }

    onDidChangeCellStatusBarItems?: vscode.Event<void> | undefined;

    provideCellStatusBarItems(cell: vscode.NotebookCell):
        vscode.ProviderResult<vscode.NotebookCellStatusBarItem | vscode.NotebookCellStatusBarItem[]> {

        if (!isLocalNotebookCell(cell.document.uri)) {
            return [];
        }

        return this._cellStatusUpdateMutex.runExclusive(async () => {
            // Re-check kernel state inside the mutex to avoid TOCTOU races
            // where the state changes between the outer check and lock acquisition.
            if (!this.kernel.isActive()
                || this.kernel.isNoteSyncing(cell.notebook)
                || this.kernel.hasPendingParagraphUpdate(cell)) {
                return [];
            }

            this._setCell.add(cell);
            const items: vscode.NotebookCellStatusBarItem[] = [];

            // Note-level structural conflict: per-cell text resolution cannot
            // clear it, so offer the whole-note structural resolution instead.
            // Wired on every cell so the action is always reachable.
            if (cell.notebook.metadata.structureConflict && !this.kernel.isEditLocked()) {
                const indicator = new vscode.NotebookCellStatusBarItem(
                    '$(diff) Structure Changed',
                    vscode.NotebookCellStatusBarAlignment.Right,
                );
                indicator.tooltip = 'Notebook structure differs from the server. Resolve for the whole note.';
                items.push(indicator);

                const acceptRemoteStruct = new vscode.NotebookCellStatusBarItem(
                    '$(cloud-download) Accept Remote (All)',
                    vscode.NotebookCellStatusBarAlignment.Right,
                );
                acceptRemoteStruct.command = <vscode.Command> {
                    title: '$(cloud-download) Accept Remote (All)',
                    command: 'zeppelin-vscode.acceptRemoteStructure',
                    arguments: [cell.notebook],
                };
                acceptRemoteStruct.tooltip = 'Rebuild this notebook to match the server (adopt the server structure)';
                items.push(acceptRemoteStruct);

                const keepLocalStruct = new vscode.NotebookCellStatusBarItem(
                    '$(cloud-upload) Keep Local (All)',
                    vscode.NotebookCellStatusBarAlignment.Right,
                );
                keepLocalStruct.command = <vscode.Command> {
                    title: '$(cloud-upload) Keep Local (All)',
                    command: 'zeppelin-vscode.keepLocalStructure',
                    arguments: [cell.notebook],
                };
                keepLocalStruct.tooltip = 'Push the local structure to the server (delete/reorder to match local)';
                items.push(keepLocalStruct);

                return items;
            }

            // Show sync conflict indicator if present
            if (cell.metadata.syncConflict !== undefined
                && !this.kernel.isEditLocked()
            ) {
                const conflictItem = new vscode.NotebookCellStatusBarItem(
                    cell.metadata.resolvingDiff
                        ? '$(loading~spin) Resolving Diff'
                        : '$(diff) Remote Changed',
                    vscode.NotebookCellStatusBarAlignment.Right,
                );
                conflictItem.command = <vscode.Command> {
                    title: '$(diff) Remote Changed',
                    command: 'zeppelin-vscode.showCellDiff',
                    arguments: [cell],
                };
                conflictItem.tooltip = cell.metadata.resolvingDiff
                    ? `Resolving sync conflict (click to view diff again)`
                    : `Cell differs from server (click to view diff)`;
                items.push(conflictItem);

                const acceptRemoteItem = new vscode.NotebookCellStatusBarItem(
                    '$(cloud-download) Accept Remote',
                    vscode.NotebookCellStatusBarAlignment.Right,
                );
                acceptRemoteItem.command = <vscode.Command> {
                    title: '$(cloud-download) Accept Remote',
                    command: 'zeppelin-vscode.acceptRemoteCell',
                    arguments: [cell],
                };
                acceptRemoteItem.tooltip = `Accept remote (server) version of this cell`;
                items.push(acceptRemoteItem);

                const acceptLocalItem = new vscode.NotebookCellStatusBarItem(
                    '$(cloud-upload) Keep Local',
                    vscode.NotebookCellStatusBarAlignment.Right,
                );
                acceptLocalItem.command = <vscode.Command> {
                    title: '$(cloud-upload) Keep Local',
                    command: 'zeppelin-vscode.acceptLocalCell',
                    arguments: [cell],
                };
                acceptLocalItem.tooltip = `Keep local version and push to server`;
                items.push(acceptLocalItem);
            }

            // status === string: normal status
            // status === undefined: cannot reach remote server
            // status === number: remote server responds with problem
            if (typeof cell.metadata.status !== 'string') {
                if (cell.metadata.status === 404) {
                    const item = new vscode.NotebookCellStatusBarItem(
                        '$(warning)',
                        vscode.NotebookCellStatusBarAlignment.Right,
                    );
                    item.command = <vscode.Command> {
                        title: '$(warning)',
                        command: 'zeppelin-vscode.createMissingParagraph',
                        arguments: [cell],
                    };
                    item.tooltip = `Remote paragraph doesn't exist (click to create)`;
                    items.push(item);
                }
                else {
                    const item = new vscode.NotebookCellStatusBarItem(
                        '$(debug-disconnect)',
                        vscode.NotebookCellStatusBarAlignment.Right,
                    );
                    if (cell.metadata.status === undefined) {
                        item.tooltip = `Sync pending`;
                    }
                    else {
                        item.tooltip = `Sync pending (${cell.metadata.status})`;
                    }
                    return [item];
                }
            }

            let interpreterId = parseCellInterpreter(cell, false);
            if (interpreterId === undefined) {
                return items;
            }

            let status = this._mapInterpreterStatus.get(interpreterId);
            if (status === undefined) {
                return items;
            }
            const item = new vscode.NotebookCellStatusBarItem(
                status, vscode.NotebookCellStatusBarAlignment.Right,
            );
            item.command = <vscode.Command> {
                title: status,
                command: 'zeppelin-vscode.restartInterpreter',
                arguments: [interpreterId],
            };
            item.tooltip = `Interpreter status (click to restart)`;
            items.push(item);

            return items;
        });
    }

    private async _updateInterpreterStatus(
        interpreterId: string,
        targetMap: Map<string, string>
    ) {
        try{
            var res = await this.kernel.getService()?.getInterpreterSetting(interpreterId);
        }
        catch (error) {
            logger.error(`error in _updateInterpreterStatus for '${interpreterId}'`);
            return undefined;
        }

        if (res === undefined || res.data === undefined || res.data.status !== 'OK') {
            return undefined;
        }

        const status: string = res.data.body.status;
        targetMap.set(interpreterId, status);
        return status;
    }

    public async doUpdateAllInterpreterStatus() {
        return this._cellStatusUpdateMutex.runExclusive(async () => {
            // build a new map and swap atomically instead of
            // clear-and-repopulate in place, so provideCellStatusBarItems()
            // never sees a partially-populated map
            const newMap = new Map<string, string>();

            // It is safe to add elements or remove elements to a set while iterating it.
            // Supported in JavaScript 2015 (ES6)
            for (let cell of this._setCell) {
                if (cell.document.isClosed || cell.notebook.isClosed) {
                    this._setCell.delete(cell);
                    continue;
                }

                    let interpreterId = parseCellInterpreter(cell, false);
                    if (interpreterId === undefined) {
                        continue;
                    }

                if (!newMap.has(interpreterId)) {
                    await this._updateInterpreterStatus(interpreterId, newMap);
                }
            }

            // Atomic swap — provideCellStatusBarItems() always sees
            // either the old complete map or the new complete map
            this._mapInterpreterStatus = newMap;
        });
    }

    public async untrackCell(cell: vscode.NotebookCell) {
        return this._cellStatusUpdateMutex.runExclusive(async () => {
            return this._setCell.delete(cell);
        });
    }

    public async doUpdateVisibleCells() {
        const activeNotebook = vscode.window.activeNotebookEditor;
        if (activeNotebook === undefined
            || activeNotebook.notebook.cellCount === 0
            || !(await this.kernel.doesNotebookExist(activeNotebook.notebook))
            || this.kernel.isNoteSyncing(activeNotebook.notebook)) {
            return;
        }
        // Snapshot visibleRanges so that cells added/removed during the
        // async loop don't cause us to read a stale or shifted range list.
        const visibleRanges = [...activeNotebook.visibleRanges];
        const notebook = activeNotebook.notebook;
        // Per invocation: a later tick must fetch again, including after failures.
        const reconciledNotebooks = new Set<vscode.NotebookDocument>();
            logger.debug("doUpdateVisibleCells: updating", visibleRanges);

        for (let range of visibleRanges) {
            if (range.isEmpty) {
                continue;
            }

            for (let i = range.start; i < range.end; i ++) {
                // Guard against cells removed during async iteration
                if (i >= notebook.cellCount) {
                    break;
                }
                let cell = notebook.cellAt(i);
                // Skip freshly added/removed cells
                if (cell === undefined
                    || cell.metadata.id === undefined
                    || cell.index === -1) {
                    continue;
                }
                let execution = this.kernel.getExecutionByParagraphId(cell.metadata.id);
                if (execution !== undefined
                    || i < range.start
                    || i >= range.end)
                {
                    continue;
                }
                if (this.kernel.hasPendingParagraphUpdate(cell)) {
                    // Apply all polled edits before processing
                    await this.kernel.updatePollingParagraphsDirect();
                }
                try {
                    let paragraph = await this.kernel.getParagraphInfo(cell);

                    // Detect server-only changes: if the server text differs
                    // from local document text and no conflict is already
                    // flagged, mark a sync conflict so the user sees a
                    // "Remote Changed" indicator without needing to switch
                    // notebooks.
                    // Also clear stale syncConflict markers when the server
                    // and local texts now match (e.g. after "Keep Local").
                    // Skip conflict detection when the cell has a pending
                    // local edit that hasn't been pushed to the server yet,
                    // to avoid false "Remote Changed" indicators after
                    // quick tab switches.
                    if (paragraph !== undefined)
                    {
                        // Acquire _cellStatusUpdateMutex so that metadata
                        // reads and writes here are atomic with respect to
                        // provideCellStatusBarItems(), preventing it from
                        // seeing half-updated syncConflict / status fields.
                        // Lock order: _cellStatusUpdateMutex -> _updateMutex -> _editMutex.
                        // Never await this status mutex while holding the kernel update mutex.
                        await this._cellStatusUpdateMutex.runExclusive(async () => {
                            // Re-check guards inside the mutex to close TOCTOU
                            // windows opened while getParagraphInfo() was in-flight
                            if (notebook.isClosed || cell.index < 0 || cell.document.isClosed
                                || cell.metadata.resolvingDiff
                                || this.kernel.hasPendingParagraphUpdate(cell)
                                || this.kernel.isNoteSyncing(notebook)
                                || this.kernel.getExecutionByParagraphId(cell.metadata.id) !== undefined)
                            {
                                return;
                            }

                            if (reconciledNotebooks.has(notebook)) { return; }
                            // Mark before awaiting: at most one attempt per notebook this tick.
                            // Guarded-out cells above must not consume the notebook's attempt.
                            reconciledNotebooks.add(notebook);
                            await this.kernel.reconcilePolledCell(cell);
                        });
                    }
                }
                catch (err) {
                    let status = err instanceof AxiosError
                        ? err.response?.status
                        : undefined;
                    logger.error("error in doUpdateVisibleCells:" + err);
                    // Move the status-equality check inside the mutex so
                    // cell.metadata.status cannot change between the check
                    // and the update.
                    await this._cellStatusUpdateMutex.runExclusive(async () => {
                        if (status === cell.metadata.status) {
                            // ignore the same error
                            return;
                        }
                        await this.kernel.updateCellMetadata(cell, { status });
                    });
                }
            }
        }

        await this.kernel.applyPolledNotebookEdits();
    }

    public isTrackingScheduled() {
        return this._timerUpdateCellStatus !== undefined;
    }

    public scheduleTracking() {
        if (this.isTrackingScheduled()) {
            logger.debug("cellStatusBar omits duplicated scheduling");
            return;
        }

        const trackInterval = vscode.workspace.getConfiguration('zeppelin')
            .get('interpreter.trackInterval', 5);
        this._scheduleUpdateCellStatus(trackInterval * 1000);
    }

    private _scheduleUpdateCellStatus(intervalMs: number) {
        this._timerUpdateCellStatus = setTimeout(async () => {
            await this.doUpdateAllInterpreterStatus();
            // Only reschedule if not cancelled
            if (this._timerUpdateCellStatus !== undefined) {
                this._scheduleUpdateCellStatus(intervalMs);
            }
        }, intervalMs);
    }

    public unscheduleTracking() {
        if (this.isTrackingScheduled()) {
            clearTimeout(this._timerUpdateCellStatus);
            this._timerUpdateCellStatus = undefined;
        }
    }

    public dispose() {
        this.unscheduleTracking();
    }
}