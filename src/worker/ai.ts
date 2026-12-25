import { architectureKinds, isObjectInput, type ArchitectureKind, type BoardObject, type ObjectInput } from '../shared/board';

export const aiProvider = 'cloudflare-workers-ai';
export const maxAiInputBytes = 64 * 1024;
export const maxAiOutputBytes = 32 * 1024;
export const maxAiSelectedObjects = 50;
export const maxSummarySourceChunks = 4;
export const maxSummaryModelCalls = maxSummarySourceChunks + 1;

export type AiOperation = 'cluster' | 'diagram' | 'summary';

export type AiCreateInput =
  | { operation: 'cluster'; selected_ids: string[]; consent: true; prompt?: string }
  | { operation: 'diagram' | 'summary'; consent: true; prompt: string };

export type ClusterResult = { themes: Array<{ label: string; item_ids: string[] }> };
export type DiagramResult = { objects: ObjectInput[] } | {
  nodes: Array<{ id: string; label: string; kind: ArchitectureKind }>;
  edges: Array<{ from: string; to: string; label: string }>;
};
export type SummaryResult = { summary: string; action_items: string[] };
export type AiResult = ClusterResult | DiagramResult | SummaryResult;

type SummaryFragment = BoardObject & { fragment_index: number; fragment_count: number };

export class SummaryWorkLimitError extends Error {}

export function isAiOperation(value: unknown): value is AiOperation {
  return value === 'cluster' || value === 'diagram' || value === 'summary';
}

export function validateAiCreateInput(value: unknown): AiCreateInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('operation' in value) ||
    !isAiOperation(value.operation) || !('consent' in value) || value.consent !== true) return null;
  if (value.operation === 'cluster') {
    if (!('selected_ids' in value) || !Array.isArray(value.selected_ids) ||
      value.selected_ids.length === 0 || value.selected_ids.length > maxAiSelectedObjects ||
      value.selected_ids.some((id) => typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) ||
      new Set(value.selected_ids).size !== value.selected_ids.length ||
      ('prompt' in value && (typeof value.prompt !== 'string' || value.prompt.length > 1000))) return null;
    const prompt = 'prompt' in value ? value.prompt : undefined;
    return {
      operation: 'cluster', selected_ids: value.selected_ids, consent: true,
      ...(typeof prompt === 'string' && prompt ? { prompt } : {}),
    };
  }
  if (!('prompt' in value) || typeof value.prompt !== 'string' || !value.prompt.trim() ||
    value.prompt.length > 4000) return null;
  return { operation: value.operation, prompt: value.prompt.trim(), consent: true };
}

export function buildPrompt(operation: AiOperation, objects: BoardObject[], request: AiCreateInput): string {
  const board = JSON.stringify(objects);
  if (operation === 'cluster') {
    if (request.operation !== 'cluster') throw new Error('AI request operation mismatch');
    return `Cluster these selected sticky notes without deleting or changing their text. ` +
      `Return only JSON with this exact shape: ` +
      `{"themes":[{"label":"string","item_ids":["uuid"]}]}. ` +
      `Return every selected id exactly once. ${request.prompt ?? ''}\n` +
      `Selected board objects: ${board}`;
  }
  if (operation === 'diagram') {
    if (request.operation !== 'diagram') throw new Error('AI request operation mismatch');
    return `Design an accurate, editable architecture diagram for the request. ` +
      `Return only JSON: {"nodes":[{"id":"browser","label":"Browser","kind":"client"}],` +
      `"edges":[{"from":"browser","to":"api","label":"Request"}]}. ` +
      `List nodes in logical order, starting with the user or entry point. ` +
      `Use unique short IDs and kinds client, service, database, gateway, or queue. ` +
      `Every edge must reference two different node IDs and show the actual direction of data flow. ` +
      `Use brief labels and represent important conditional paths and responses, including cache hits, ` +
      `misses and cache updates when requested. Do not invent components or connections. ` +
      `Combine multiple operations in the same direction into one edge label. ` +
      `Use at most 12 nodes and at most 20 total nodes and edges. ` +
      `Request: ${request.prompt}\nExisting board context: ${board}`;
  }
  if (request.operation !== 'summary') throw new Error('AI request operation mismatch');
  return `Summarize the entire board without omitting any object and propose concrete actions. ` +
    `Return only JSON with this exact shape: ` +
    `{"summary":"string","action_items":["string"]}. ` +
    `Request: ${request.prompt}\nEntire board: ${board}`;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function summaryChunkPrompt(parts: SummaryFragment[] | BoardObject[], request: AiCreateInput): string {
  if (request.operation !== 'summary') throw new Error('AI request operation mismatch');
  return `Summarize every supplied board fragment without omitting any content and propose concrete actions. ` +
    `Fragments with the same object id are consecutive parts of that object's text. ` +
    `Return only JSON with this exact shape: ` +
    `{"summary":"string","action_items":["string"]}. ` +
    `Request: ${request.prompt}\nBoard fragments: ${JSON.stringify(parts)}`;
}

function splitSummaryObject(object: BoardObject, request: AiCreateInput): SummaryFragment[] {
  const fragments: SummaryFragment[] = [];
  let start = 0;
  while (start < object.text.length) {
    let low = 1;
    let high = object.text.length - start;
    let fittingEnd = start;
    while (low <= high) {
      const length = Math.floor((low + high) / 2);
      let end = start + length;
      if (end < object.text.length) {
        const previous = object.text.charCodeAt(end - 1);
        const next = object.text.charCodeAt(end);
        if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
      }
      if (end === start) end += object.text.codePointAt(start)! > 0xffff ? 2 : 1;
      const candidate = [{
        ...object,
        text: object.text.slice(start, end),
        fragment_index: fragments.length + 1,
        fragment_count: 999999,
      }];
      if (utf8Bytes(summaryChunkPrompt(candidate, request)) <= maxAiInputBytes) {
        fittingEnd = end;
        low = length + 1;
      } else {
        high = length - 1;
      }
    }
    if (fittingEnd === start) throw new Error('AI request instructions exceed the input limit');
    fragments.push({
      ...object,
      text: object.text.slice(start, fittingEnd),
      fragment_index: fragments.length + 1,
      fragment_count: 0,
    });
    if (fragments.length > maxSummarySourceChunks) {
      throw new SummaryWorkLimitError(`AI summary needs more than ${maxSummarySourceChunks} chunks`);
    }
    start = fittingEnd;
  }
  return fragments.map((fragment) => ({ ...fragment, fragment_count: fragments.length }));
}

export function buildSummaryPrompts(objects: BoardObject[], request: AiCreateInput): string[] {
  if (request.operation !== 'summary') throw new Error('AI request operation mismatch');
  const whole = buildPrompt('summary', objects, request);
  if (utf8Bytes(whole) <= maxAiInputBytes) return [whole];

  const fragments = objects.flatMap((object) =>
    utf8Bytes(summaryChunkPrompt([object], request)) <= maxAiInputBytes
      ? [object]
      : splitSummaryObject(object, request));
  const prompts: string[] = [];
  let batch: Array<BoardObject | SummaryFragment> = [];
  for (const fragment of fragments) {
    const candidate = [...batch, fragment];
    if (batch.length && utf8Bytes(summaryChunkPrompt(candidate, request)) > maxAiInputBytes) {
      prompts.push(summaryChunkPrompt(batch, request));
      batch = [fragment];
    } else {
      batch = candidate;
    }
  }
  if (batch.length) prompts.push(summaryChunkPrompt(batch, request));
  if (prompts.some((prompt) => utf8Bytes(prompt) > maxAiInputBytes)) {
    throw new Error('Unable to bound AI summary input');
  }
  if (prompts.length > maxSummarySourceChunks) {
    throw new SummaryWorkLimitError(`AI summary needs more than ${maxSummarySourceChunks} chunks`);
  }
  return prompts;
}

export function buildSummaryMergePrompts(summaries: SummaryResult[], request: AiCreateInput): string[] {
  if (request.operation !== 'summary') throw new Error('AI request operation mismatch');
  const build = (parts: SummaryResult[]) =>
    `Combine all supplied partial summaries into one complete board summary without omitting content. ` +
    `Preserve concrete actions and do not mention that the board was processed in batches. ` +
    `Return only JSON with this exact shape: ` +
    `{"summary":"string","action_items":["string"]}. ` +
    `Request: ${request.prompt}\nPartial summaries: ${JSON.stringify(parts)}`;
  const prompts: string[] = [];
  let batch: SummaryResult[] = [];
  for (const summary of summaries) {
    const candidate = [...batch, summary];
    if (batch.length && utf8Bytes(build(candidate)) > maxAiInputBytes) {
      prompts.push(build(batch));
      batch = [summary];
    } else {
      batch = candidate;
    }
  }
  if (batch.length) prompts.push(build(batch));
  if (prompts.some((prompt) => utf8Bytes(prompt) > maxAiInputBytes)) {
    throw new Error('Unable to bound AI summary merge input');
  }
  return prompts;
}

export function parsePartialSummary(raw: unknown): SummaryResult | null {
  const result = parseAiResult('summary', raw);
  if (!result || !('summary' in result) || result.summary.length > 3000 ||
    result.action_items.length > 10 || result.action_items.some((item) => item.length > 200) ||
    utf8Bytes(JSON.stringify(result)) > 8 * 1024) return null;
  return result;
}

export function parseAiResult(operation: AiOperation, raw: unknown, selectedIds: string[] = []): AiResult | null {
  let value = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'response' in raw) value = raw.response;
  if (typeof value === 'string') {
    if (new TextEncoder().encode(value).byteLength > maxAiOutputBytes) return null;
    try {
      value = JSON.parse(value);
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > maxAiOutputBytes) return null;
  if (operation === 'cluster') {
    if (!('themes' in value) || !Array.isArray(value.themes) || value.themes.length === 0 ||
      value.themes.length > 12) return null;
    const themes: ClusterResult['themes'] = [];
    const found: string[] = [];
    for (const theme of value.themes) {
      if (!theme || typeof theme !== 'object' || !('label' in theme) || typeof theme.label !== 'string' ||
        !theme.label.trim() || theme.label.length > 80 || !('item_ids' in theme) ||
        !Array.isArray(theme.item_ids) || theme.item_ids.length === 0) return null;
      if (theme.item_ids.some((id: unknown) => typeof id !== 'string' || !selectedIds.includes(id))) return null;
      themes.push({ label: theme.label.trim(), item_ids: theme.item_ids });
      found.push(...theme.item_ids);
    }
    if (found.length !== selectedIds.length || new Set(found).size !== found.length ||
      selectedIds.some((id) => !found.includes(id))) return null;
    return { themes };
  }
  if (operation === 'diagram') {
    if ('nodes' in value || 'edges' in value) {
      if (!('nodes' in value) || !Array.isArray(value.nodes) || !value.nodes.length || value.nodes.length > 12 ||
        !('edges' in value) || !Array.isArray(value.edges) ||
        value.nodes.length + value.edges.length > 20 || (value.nodes.length > 1 && !value.edges.length)) return null;
      const nodes: Extract<DiagramResult, { nodes: unknown }>['nodes'] = [];
      const ids = new Set<string>();
      for (const node of value.nodes) {
        if (!node || typeof node !== 'object' || typeof node.id !== 'string' ||
          !/^[a-zA-Z0-9_-]{1,32}$/.test(node.id) || ids.has(node.id) ||
          typeof node.label !== 'string' || !node.label.trim() || node.label.length > 80 ||
          !architectureKinds.some((kind) => kind === node.kind)) return null;
        ids.add(node.id);
        nodes.push({ id: node.id, label: node.label.trim(), kind: node.kind });
      }
      const edges: Extract<DiagramResult, { edges: unknown }>['edges'] = [];
      for (const edge of value.edges) {
        if (!edge || typeof edge !== 'object' || typeof edge.from !== 'string' || typeof edge.to !== 'string' ||
          !ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to ||
          typeof edge.label !== 'string' || edge.label.length > 120) return null;
        edges.push({ from: edge.from, to: edge.to, label: edge.label.trim() });
      }
      return { nodes, edges };
    }
    if (!('objects' in value) || !Array.isArray(value.objects) ||
      value.objects.length === 0 || value.objects.length > 20) return null;
    if (value.objects.some((object) => !isObjectInput(object) ||
      !Number.isFinite(object.x) || !Number.isFinite(object.y) ||
      Math.abs(object.x) > 1_000_000 || Math.abs(object.y) > 1_000_000 ||
      object.w > 10_000 || object.h > 10_000 || object.text.length > 1000)) return null;
    return { objects: value.objects };
  }
  if (!('summary' in value) || typeof value.summary !== 'string' ||
    !value.summary.trim() || value.summary.length > 8000 ||
    !('action_items' in value) || !Array.isArray(value.action_items) ||
    value.action_items.length > 20 || value.action_items.some((item) =>
      typeof item !== 'string' || !item.trim() || item.length > 500)) return null;
  return { summary: value.summary.trim(), action_items: value.action_items.map((item) => item.trim()) };
}
