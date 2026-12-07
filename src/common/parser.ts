import * as vscode from 'vscode';
import { logger } from './logger';
import {
    mapLanguage,
    mapLanguageKind,
    mapZeppelinLanguage,
    reInterpreter,
} from '../common/common';
import {
    ParagraphData,
	ParagraphResult,
	ParagraphResultMsg
} from './types';
import {
    renderStructuredResultAsHtml,
    formatTextOutput,
    shouldUseEnhancedTextFormat,
} from './formatters';


export function parseCellInterpreter(
    cell: vscode.NotebookCell,
    return_full: Boolean | undefined
) {
    let interpreterIds = cell.document.getText().match(reInterpreter);
    if (interpreterIds === null || interpreterIds.length === 0) {
        return undefined;
    }

    let interpreterId = interpreterIds[1];
    if (!return_full) {
        let rootIdx = interpreterId.indexOf('.');
        interpreterId = rootIdx > 0
                        ? interpreterId.slice(0, rootIdx)
                        : interpreterId;
    }
    return interpreterId;
}

export function parseParagraphToCellData(
    paragraph: ParagraphData,
): vscode.NotebookCellData {
    let lang = paragraph.config?.editorSetting?.language ?? '';
    lang = mapLanguage.get(lang) ?? "plaintext";
    // default cell kind is markup language
    let kind: number = mapLanguageKind.get(lang) ?? vscode.NotebookCellKind.Code;
    // empty cell could have no text method, while NotebookCellData must have text value,
    // thus we give it an empty string.
    let text = paragraph.text ?? '';

    let cell = new vscode.NotebookCellData(kind, text, lang);
    if (paragraph.results) {
        let cellOutputs = parseParagraphResultToCellOutput(paragraph.results, undefined, paragraph.id ?? '');
        cell.outputs = [new vscode.NotebookCellOutput(cellOutputs)];
    }
    // insert notebook id into metadata so we can get sufficient information to call api
    cell.metadata = <ParagraphData> paragraph;

    return cell;
}

export function parseParagraphResultToCellOutput(
    results: ParagraphResult, progressbarText?: string, paragraphId: string = ''
) {
    let outputs: vscode.NotebookCellOutputItem[] = [];

    let encoder = new TextEncoder();
    let textOutput = '', htmlOutput = '', errorOutput = '';
    let imageOutputs: Uint8Array[] = [];
    // IDs are embedded in both HTML attributes and quoted card handlers.
    paragraphId = encodeURIComponent(paragraphId).replace(/'/g, '%27');
    let msgIndex = 0;
    for (let msg of results.msg ?? []) {
        if (msg.type === 'HTML') {
            htmlOutput += msg.data;
        }
        else if (msg.type === 'IMG') {
            let data = Uint8Array.from(atob(msg.data), c => c.charCodeAt(0));
            imageOutputs.push(data);
        }
        else if (results.code === 'ERROR') {
            errorOutput += msg.data;
        }
        else {
            // Upgrade recognized structured results (tab-separated tables,
            // PySpark DataFrames/Rows, DataFrame schemas) to rendered HTML.
            // Anything unrecognized falls back to plain text unchanged.
            const outputId = `${paragraphId}-${msgIndex}`;
            let structuredHtml = renderStructuredResultAsHtml(
                msg.type, msg.data, outputId
            );
            if (structuredHtml) {
                htmlOutput += structuredHtml;
            }
            else {
                textOutput += msg.data;
            }
        }
        msgIndex++;
    }

    if (htmlOutput.length > 0) {
        outputs.push(
            new vscode.NotebookCellOutputItem(
                encoder.encode(htmlOutput),
                'text/html'
            )
        );
    }

    if (errorOutput.length > 0) {
        outputs.push(
            vscode.NotebookCellOutputItem.stderr(errorOutput)
        );
    }

    if (imageOutputs.length > 0) {
        let allArrayLength = imageOutputs.map((array) => array.length);
        var mergedArray = new Uint8Array(
            allArrayLength.reduce((partialSum, cur) => partialSum + cur)
        );

        let offset = 0;
        imageOutputs.forEach(item => {
            mergedArray.set(item, offset);
            offset += item.length;
        });
        outputs.push(
            new vscode.NotebookCellOutputItem(mergedArray, 'image/png')
        );
    }

    if (progressbarText || textOutput.length > 0) {
        // Use the enhanced text formatter for substantial plain-text output
        // (multi-line / long / tabular-looking), but keep the simple text/plain
        // item while a progress bar is live so progress updates stay readable.
        if (!progressbarText && shouldUseEnhancedTextFormat(textOutput)) {
            outputs.push(formatTextOutput(textOutput, { outputId: `${paragraphId}-text` }));
        }
        else {
            outputs.push(
                new vscode.NotebookCellOutputItem(
                    encoder.encode((progressbarText ?? '') + textOutput),
                    'text/plain'
                )
            );
        }
    }

    return outputs;
}

export function parseCellOutputsToParagraphResult(
    cellOutputs: vscode.NotebookCellOutput[]
): ParagraphResult {

    let results: ParagraphResultMsg[] = [];
    let code = 'READY';
    let msgType = 'TEXT';
    for (let cellOutput of cellOutputs){
        for (let output of cellOutput.items ?? []) {
            let outputContents = '';
            try {
                outputContents = new TextDecoder().decode(output.data);
            } catch(err) {
                // pass
                logger.error("error in decoding output data", err);
                throw err;
            }

            try {
                switch (output.mime)  {
                    case 'text/plain': 
                        code = 'SUCCESS';
                        msgType = 'TEXT';
                        break;
                    case 'text/html': 
                        code = 'SUCCESS';
                        msgType = 'HTML';
                        break;
                    case 'application/vnd.code.notebook.stdout': 
                        code = 'SUCCESS';
                        msgType = 'TEXT';
                        break;
                    case 'application/vnd.code.notebook.stderr': 
                        code = 'ERROR';
                        msgType = 'TEXT';
                        break;
                    case 'application/vnd.code.notebook.error': 
                        code = 'ERROR';
                        msgType = 'TEXT';
                        break;
                    default:
                        code = 'SUCCESS';
                        msgType = 'TEXT';
                        break;
                }
                results.push({
                    data: outputContents,
                    type: msgType
                });
            } catch(err) {
                logger.error("error in parsing output countents to JSON", err);
                throw err;
            }
        }
    }
    return { code: code, msg: results };
}

export function parseCellToParagraphData(
    cell: vscode.NotebookCellData | vscode.NotebookCell
): ParagraphData {
    let paragraph = <ParagraphData> {...cell.metadata};

    paragraph.text = cell instanceof vscode.NotebookCellData
        ? cell.value
        : cell.document.getText();

    let languageId = cell instanceof vscode.NotebookCellData
        ? mapZeppelinLanguage.get(cell.languageId) ?? "plain_text"
        : mapZeppelinLanguage.get(cell.document.languageId) ?? "plain_text";

    if (paragraph.id !== undefined) {
        if (paragraph.config === undefined) {
            paragraph.config = {"editorSetting": {}};
        }
        if (paragraph.config.editorSetting === undefined) {
            paragraph.config.editorSetting = {};
        }

        paragraph.config.editorSetting.language = languageId;
    }
    else {
        let lineNumbers = vscode.workspace.getConfiguration("editor")
            .get("lineNumbers", vscode.TextEditorLineNumbersStyle.Off)
                !== vscode.TextEditorLineNumbersStyle.Off;
        paragraph.config = {
            "lineNumbers": paragraph.config?.lineNumbers ?? lineNumbers,
            "editorMode": `ace/mode/${languageId}`,
            "editorSetting": {
                "language": languageId,
                "editOnDblClick": false,
                "completionKey": "TAB",
                "completionSupport": cell.kind !== vscode.NotebookCellKind.Markup
            }
        };
    }

    paragraph.results = cell.metadata?.results;
    return paragraph;
}


// NEEDED Declaration to silence errors
export declare class TextDecoder {
	decode(data: Uint8Array): string;
}

export declare class TextEncoder {
	encode(data: string): Uint8Array;
}