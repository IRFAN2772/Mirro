import { useEffect, useRef, useState } from 'react';
import type { BoardObject } from '../shared/board';
import { VoiceSticky } from './VoiceSticky';

type Operation = 'cluster' | 'diagram' | 'summary';
type AiState = 'queued' | 'running' | 'applying' | 'complete' | 'failed';
type AiJob = {
  id: string;
  state: AiState;
  provider: string;
  disclosure: string;
  change_count: number;
  diagram_object_ids?: string[];
  summary?: { summary: string; action_items: string[] };
  failure?: { message: string };
  skipped?: string[];
  undone_at?: number;
};
type UndoResult = { id: string; status: 'undone'; skipped: string[] };
type Attempt = {
  key: string;
  body:
    | { operation: 'cluster'; selected_ids: string[]; consent: true }
    | { operation: 'diagram' | 'summary'; prompt: string; consent: true };
};
type StoredAiState = { version: 1; attempt?: Attempt; job?: AiJob };

const progressText: Record<Exclude<AiState, 'complete' | 'failed'>, string> = {
  queued: 'Waiting for an AI worker…',
  running: 'Cloudflare Workers AI is processing the request…',
  applying: 'Applying the AI result to the board…',
};

function storageKey(board: string, userId: string): string {
  return `mirro:ai:${board}:${userId}`;
}

function isAttempt(value: unknown): value is Attempt {
  if (!value || typeof value !== 'object' || !('key' in value) ||
    typeof value.key !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.key) ||
    !('body' in value) || !value.body || typeof value.body !== 'object' ||
    !('operation' in value.body) || !('consent' in value.body) || value.body.consent !== true) return false;
  if (value.body.operation === 'cluster') {
    return 'selected_ids' in value.body && Array.isArray(value.body.selected_ids) &&
      value.body.selected_ids.every((id) => typeof id === 'string');
  }
  return (value.body.operation === 'diagram' || value.body.operation === 'summary') &&
    'prompt' in value.body && typeof value.body.prompt === 'string';
}

function isJob(value: unknown): value is AiJob {
  if (!value || typeof value !== 'object' || !('id' in value) || !('state' in value)) return false;
  const validJob = typeof value.id === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.id) &&
    ['queued', 'running', 'applying', 'complete', 'failed'].includes(String(value.state)) &&
    'provider' in value && typeof value.provider === 'string' &&
    'disclosure' in value && typeof value.disclosure === 'string' &&
    'change_count' in value && typeof value.change_count === 'number';
  if (!validJob) return false;
  if ('diagram_object_ids' in value && value.diagram_object_ids !== undefined &&
    (!Array.isArray(value.diagram_object_ids) || !value.diagram_object_ids.every((id: unknown) => typeof id === 'string'))) return false;
  if ('failure' in value && value.failure !== undefined) {
    if (!value.failure || typeof value.failure !== 'object' ||
      !('message' in value.failure) || typeof value.failure.message !== 'string') return false;
  }
  if ('summary' in value && value.summary !== undefined) {
    if (!value.summary || typeof value.summary !== 'object' ||
      !('summary' in value.summary) || typeof value.summary.summary !== 'string' ||
      !('action_items' in value.summary) || !Array.isArray(value.summary.action_items) ||
      !value.summary.action_items.every((item: unknown) => typeof item === 'string')) return false;
  }
  return (!('skipped' in value) || value.skipped === undefined ||
    Array.isArray(value.skipped) && value.skipped.every((item) => typeof item === 'string')) &&
    (!('undone_at' in value) || value.undone_at === undefined ||
      typeof value.undone_at === 'number' && Number.isFinite(value.undone_at));
}

function readStoredAiState(board: string, userId: string): StoredAiState | null {
  const raw = localStorage.getItem(storageKey(board, userId));
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 ||
    ('attempt' in value && value.attempt !== undefined && !isAttempt(value.attempt)) ||
    ('job' in value && value.job !== undefined && !isJob(value.job))) {
    throw new Error('Invalid locally saved AI request');
  }
  return value as StoredAiState;
}

function saveStoredAiState(board: string, userId: string, value: StoredAiState): void {
  localStorage.setItem(storageKey(board, userId), JSON.stringify(value));
}

function isUndoResult(value: unknown): value is UndoResult {
  return !!value && typeof value === 'object' &&
    'id' in value && typeof value.id === 'string' &&
    'status' in value && value.status === 'undone' &&
    'skipped' in value && Array.isArray(value.skipped) &&
    value.skipped.every((item) => typeof item === 'string');
}

async function responseError(response: Response): Promise<string> {
  const detail = (await response.text()).trim();
  if (response.status === 503) return `AI is unavailable (503)${detail ? `: ${detail}` : '.'}`;
  return `${detail || 'Request failed'} (HTTP ${response.status})`;
}

class SubmissionError extends Error {
  constructor(message: string, readonly uncertain: boolean) {
    super(message);
  }
}

export default function AiPanel({
  board,
  userId,
  objects,
  canEdit,
  waitingForEdits,
  onShowDiagram,
  voice,
}: {
  board: string;
  userId: string;
  objects: BoardObject[];
  canEdit: boolean;
  waitingForEdits: boolean;
  onShowDiagram: (ids: string[]) => void;
  voice?: { active: boolean; connected: boolean; onAdd: (text: string) => boolean };
}) {
  const [operation, setOperation] = useState<Operation>('cluster');
  const [selected, setSelected] = useState<string[]>([]);
  const [prompts, setPrompts] = useState({ diagram: '', summary: '' });
  const [consent, setConsent] = useState(false);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [job, setJob] = useState<AiJob | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submissionUncertain, setSubmissionUncertain] = useState(false);
  const [undoState, setUndoState] = useState<'idle' | 'working' | 'uncertain' | 'done'>('idle');
  const [undoSkipped, setUndoSkipped] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [knownJobId, setKnownJobId] = useState('');
  const [loadingKnownJob, setLoadingKnownJob] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const promptField = useRef<HTMLTextAreaElement>(null);
  const stickies = objects.filter((object) => object.type === 'sticky');
  const busy = submitting || loadingKnownJob ||
    !!job && ['queued', 'running', 'applying'].includes(job.state);
  const canSubmit = canEdit && !busy && !attempt && consent && !waitingForEdits &&
    (operation === 'cluster' ? selected.length > 0 && selected.length <= 50 :
      prompts[operation].trim().length > 0);
  const recoveredClusterIds = attempt?.body.operation === 'cluster'
    ? attempt.body.selected_ids
    : null;
  const visibleSelected = recoveredClusterIds ?? selected;
  const availableStickyIds = new Set(stickies.map((object) => object.id));
  const unavailableSelected = recoveredClusterIds?.filter((id) => !availableStickyIds.has(id)) ?? [];

  useEffect(() => {
    setAttempt(null);
    setJob(null);
    setConsent(false);
    setSubmissionUncertain(false);
    setUndoState('idle');
    setUndoSkipped([]);
    setError('');
    try {
      const saved = readStoredAiState(board, userId);
      if (!saved) return;
      setPanelOpen(true);
      if (saved.attempt) {
        const { body } = saved.attempt;
        setOperation(body.operation);
        if (body.operation === 'cluster') setSelected(body.selected_ids);
        else setPrompts((current) => ({ ...current, [body.operation]: body.prompt }));
        setAttempt(saved.attempt);
        setSubmissionUncertain(!saved.job);
        setError(!saved.job
          ? 'Restored an AI request whose submission is uncertain. Review the consent below before retrying.'
          : ['complete', 'failed'].includes(saved.job.state) ? ''
            : 'Restored a saved AI job. Its status is being checked without sending board content again.');
      }
      setJob(saved.job ?? null);
      if (saved.job?.undone_at) {
        setUndoState('done');
        setUndoSkipped(saved.job.skipped ?? []);
      }
    } catch (failure) {
      setError(`${failure instanceof Error ? failure.message : 'Unable to restore saved AI state'}. ` +
        'No AI request will be sent automatically.');
    }
  }, [board, userId]);

  useEffect(() => {
    if (recoveredClusterIds) return;
    const available = new Set(stickies.map((object) => object.id));
    setSelected((current) => current.every((id) => available.has(id))
      ? current
      : current.filter((id) => available.has(id)));
  }, [objects, recoveredClusterIds]);

  useEffect(() => {
    if (!job || ['complete', 'failed'].includes(job.state)) return;
    const controller = new AbortController();
    let timer: number;
    let active = true;
    const check = async () => {
      try {
        const response = await fetch(`/api/boards/${board}/ai/${job.id}`, {
          headers: { 'x-mirro-identity': userId },
          credentials: 'include',
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(await responseError(response));
        const value: unknown = await response.json();
        if (!isJob(value)) throw new Error('The AI service returned an invalid job status.');
        if (value.id !== job.id) throw new Error('The AI service returned a status for a different job.');
        if (!active) return;
        setJob(value);
        try {
          saveStoredAiState(board, userId, { version: 1, ...(attempt ? { attempt } : {}), job: value });
          setError('');
        } catch {
          setError('AI status was received, but it could not be saved locally. Keep this page open or load the job ID again.');
        }
      } catch (failure) {
        if (controller.signal.aborted) return;
        setError(`${failure instanceof Error ? failure.message : 'Status check failed'} ` +
          'The job status is still unknown; it will be checked again.');
      }
      if (active) timer = window.setTimeout(() => void check(), 1200);
    };
    timer = window.setTimeout(() => void check(), 1200);
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [attempt, board, job, userId]);

  function changeOperation(next: Operation) {
    setOperation(next);
    setConsent(false);
  }

  function toggleSelected(id: string) {
    setSelected((current) => current.includes(id)
      ? current.filter((item) => item !== id)
      : current.length < 50 ? [...current, id] : current);
    setConsent(false);
  }

  async function submit(currentAttempt?: Attempt) {
    if (!canEdit || busy || waitingForEdits) return;
    const stableAttempt = currentAttempt ?? {
      key: crypto.randomUUID(),
      body: operation === 'cluster'
        ? { operation, selected_ids: selected, consent: true }
        : { operation, prompt: prompts[operation].trim(), consent: true },
    } satisfies Attempt;
    if (!consent) return;

    try {
      saveStoredAiState(board, userId, {
        version: 1,
        attempt: stableAttempt,
        ...(currentAttempt && job ? { job } : {}),
      });
    } catch {
      setError('The AI request could not be saved locally. Nothing was sent; enable local storage and try again.');
      if (!currentAttempt) setSubmissionUncertain(false);
      return;
    }
    setAttempt(stableAttempt);
    setSubmitting(true);
    setSubmissionUncertain(false);
    setError('');
    try {
      const response = await fetch(`/api/boards/${board}/ai`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-mirro-identity': userId,
          'Idempotency-Key': stableAttempt.key,
        },
        credentials: 'include',
        body: JSON.stringify(stableAttempt.body),
      });
      if (!response.ok) {
        const message = await responseError(response);
        throw new SubmissionError(message, response.status < 400 || response.status >= 500 ||
          response.status === 408);
      }
      const value: unknown = await response.json();
      if (!isJob(value)) throw new Error('The AI service returned an invalid job response.');
      if (value.id !== stableAttempt.key) throw new Error('The AI service returned a job ID that did not match the request.');
      setJob(value);
      try {
        saveStoredAiState(board, userId, { version: 1, attempt: stableAttempt, job: value });
      } catch {
        setSubmissionUncertain(true);
        setError('The AI job started, but its reference could not be saved locally. ' +
          'Keep this page open or retry to recover the job safely.');
      }
    } catch (failure) {
      const uncertain = !(failure instanceof SubmissionError) || failure.uncertain;
      setSubmissionUncertain(uncertain);
      setError(`${failure instanceof Error ? failure.message : 'Submission failed'} ` +
        (uncertain
          ? 'Retrying uses the same idempotency key and request, so the operation is not duplicated.'
          : 'The server rejected the request, so no AI operation was started. Start another action to edit it.'));
    } finally {
      setSubmitting(false);
    }
  }

  function startAnother() {
    try {
      localStorage.removeItem(storageKey(board, userId));
    } catch {
      setError('Unable to clear the saved AI state. It was not discarded; enable local storage before continuing.');
      return;
    }
    setAttempt(null);
    setJob(null);
    setSubmissionUncertain(false);
    setUndoState('idle');
    setUndoSkipped([]);
    setError('');
    setConsent(false);
  }

  function abandonAttempt() {
    if (!window.confirm(
      'Clear this saved AI attempt? The original operation may still complete, and its local retry key/body will be removed.',
    )) return;
    startAnother();
  }

  async function loadKnownJob() {
    if (!canEdit || !knownJobId.trim()) return;
    const id = knownJobId.trim();
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) {
      setError('Enter a valid AI job UUID.');
      return;
    }
    setLoadingKnownJob(true);
    setError('');
    try {
      const response = await fetch(`/api/boards/${board}/ai/${id}`, {
        headers: { 'x-mirro-identity': userId },
        credentials: 'include',
      });
      if (!response.ok) throw new Error(await responseError(response));
      const value: unknown = await response.json();
      if (!isJob(value) || value.id !== id) {
        throw new Error('The AI service returned a job that did not match the requested job ID.');
      }
      try {
        saveStoredAiState(board, userId, { version: 1, job: value });
      } catch {
        setError('The job was loaded but could not be saved locally. You can still use it while this page remains open.');
      }
      setAttempt(null);
      setJob(value);
      setSubmissionUncertain(false);
      setUndoState(value.undone_at ? 'done' : 'idle');
      setUndoSkipped(value.skipped ?? []);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to load AI job.');
    } finally {
      setLoadingKnownJob(false);
    }
  }

  async function undo() {
    if (!canEdit || !job || job.state !== 'complete' || undoState === 'working') return;
    setUndoState('working');
    setError('');
    try {
      const response = await fetch(`/api/boards/${board}/ai/${job.id}/undo`, {
        method: 'POST',
        headers: { 'x-mirro-identity': userId },
        credentials: 'include',
      });
      if (!response.ok) throw new Error(await responseError(response));
      const value: unknown = await response.json();
      if (!isUndoResult(value)) throw new Error('The AI service returned an invalid undo response.');
      if (value.id !== job.id) throw new Error('The AI service returned an undo result for a different job.');
      setUndoSkipped(value.skipped);
      setUndoState('done');
      try {
        saveStoredAiState(board, userId, {
          version: 1,
          ...(attempt ? { attempt } : {}),
          job: { ...job, skipped: value.skipped, undone_at: Date.now() },
        });
      } catch {
        setError('Undo completed, but its result could not be saved locally. The skipped results remain shown on this page.');
      }
    } catch (failure) {
      setUndoState('uncertain');
      setError(`${failure instanceof Error ? failure.message : 'Undo failed'} ` +
        'The undo result is uncertain. Retrying is safe because this endpoint is idempotent.');
    }
  }

  const diagramIds = job?.diagram_object_ids;
  return (<>
    <section className="ai-card" aria-label="AI workflow">
      <button
        type="button"
        className="action"
        aria-expanded={panelOpen}
        aria-controls="ai-facilitator-controls"
        onClick={() => setPanelOpen((open) => !open)}
      >
        {panelOpen ? 'Hide AI controls' : 'Open AI controls'}
      </button>
      {!panelOpen && attempt && (
        <p role="status">
          A saved AI request or job needs attention. Attempt ID: <output>{attempt.key}</output>
        </p>
      )}
      {panelOpen && (
        <div id="ai-facilitator-controls" className="ai-controls">
      {!canEdit && <p className="edit-warning">Only board editors can request or undo AI changes.</p>}

      <div className="ai-fields" hidden={job?.state === 'complete' && !submissionUncertain}>
      <label>
        Action
        <select
          value={operation}
          disabled={!canEdit || !!attempt}
          onChange={(event) => changeOperation(event.target.value as Operation)}
        >
          <option value="cluster">Cluster selected notes</option>
          <option value="diagram">Generate a diagram</option>
          <option value="summary">Summarize the board</option>
        </select>
      </label>

      {operation === 'cluster' ? (
        <fieldset disabled={!canEdit || !!attempt} className="ai-sticky-list">
          <legend>Select sticky notes ({visibleSelected.length}/50)</legend>
          <div style={{ display: 'grid', gap: 6 }}>
            {stickies.length === 0 && <p>No sticky notes are available.</p>}
            {unavailableSelected.length > 0 && (
              <p className="edit-warning">
                {unavailableSelected.length} selected note{unavailableSelected.length === 1 ? ' is' : 's are'} currently
                unavailable. The original IDs remain in the saved request and will not be changed.
              </p>
            )}
            {stickies.map((object) => (
              <label key={object.id} style={{ display: 'flex', gap: 8, alignItems: 'start' }}>
                <input
                  type="checkbox"
                  style={{ width: 18, flex: '0 0 18px' }}
                  checked={visibleSelected.includes(object.id)}
                  onChange={() => toggleSelected(object.id)}
                  disabled={!!attempt || !visibleSelected.includes(object.id) && visibleSelected.length >= 50}
                />
                <span>{object.text || 'Untitled sticky note'}</span>
              </label>
            ))}
            {unavailableSelected.map((id) => (
              <label key={id} style={{ display: 'flex', gap: 8, alignItems: 'start' }}>
                <input
                  type="checkbox"
                  style={{ width: 18, flex: '0 0 18px' }}
                  checked
                  disabled
                  readOnly
                />
                <span>Unavailable selected note ({id})</span>
              </label>
            ))}
          </div>
        </fieldset>
      ) : (
        <label>
          {operation === 'diagram' ? 'Diagram request' : 'Summary request'}
          <textarea
            ref={promptField}
            rows={4}
            maxLength={4000}
            style={{ width: '100%', font: 'inherit' }}
            value={prompts[operation]}
            disabled={!canEdit || !!attempt}
            onChange={(event) => {
              const value = event.target.value;
              setPrompts((current) => ({ ...current, [operation]: value }));
              setConsent(false);
            }}
          />
        </label>
      )}

      {(!attempt || submissionUncertain) && (
        <label style={{ display: 'flex', gap: 8, alignItems: 'start' }}>
          <input
            type="checkbox"
            style={{ width: 18, flex: '0 0 18px', marginTop: 3 }}
            checked={consent}
            disabled={!canEdit}
            onChange={(event) => setConsent(event.target.checked)}
          />
          <span>
            I consent to send {attempt?.body.operation === 'cluster' || !attempt && operation === 'cluster'
              ? 'the text and metadata of the selected sticky notes'
              : 'the prompt and current board content'} to Cloudflare Workers AI.
            AI may create, move, or summarize board content. I understand this data leaves Mirro for AI processing.
          </span>
        </label>
      )}

      {!attempt && (
        <button type="button" className="primary" disabled={!canSubmit} onClick={() => void submit()}>
          {submitting ? 'Submitting…' : `Run ${operation}`}
        </button>
      )}
      {waitingForEdits && (!attempt || submissionUncertain) &&
        <p role="status">AI can run after your saved board edits finish syncing.</p>}
      </div>

      {submitting && <p role="status">Submitting AI request…</p>}
      {job && (
        <div className="ai-result" aria-live="polite">
          <p role="status">
            {job.state === 'complete'
              ? `AI job completed with ${job.change_count} recorded board change${job.change_count === 1 ? '' : 's'}.`
              : job.state === 'failed'
                ? `AI job failed: ${job.failure?.message || 'Unknown failure'}`
                : progressText[job.state]}
          </p>
          <details>
            <summary>Job details</summary>
            <p>Job ID: <output aria-label="AI job ID">{job.id}</output></p>
            <p>Provider: {job.provider}. {job.disclosure}</p>
          </details>
          {job.summary && <section aria-label="AI summary">
            <h3>Summary at time of request</h3>
            <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{job.summary.summary}</p>
            {job.summary.action_items.length > 0 && <>
              <h4>Action items</h4>
              <ul>{job.summary.action_items.map((item, index) => <li key={index}>{item}</li>)}</ul>
            </>}
          </section>}
        </div>
      )}
      {!!diagramIds?.length && !job?.undone_at && undoState !== 'done' &&
        <button type="button" className="action" onClick={() => onShowDiagram(diagramIds)}>
          Show diagram on canvas
        </button>}

      {submissionUncertain && attempt && (
        <button
          type="button"
          disabled={submitting || !canEdit || !consent || busy || waitingForEdits}
          onClick={() => void submit(attempt)}
        >
          Retry safely with the same request
        </button>
      )}

      {job?.state === 'complete' && undoState === 'idle' && canEdit && (
        <button type="button" onClick={() => void undo()}>Undo AI changes</button>
      )}
      {job?.state === 'complete' && undoState === 'working' && <p role="status">Undoing AI changes…</p>}
      {job?.state === 'complete' && undoState === 'uncertain' && canEdit && (
        <button type="button" onClick={() => void undo()}>Retry undo safely</button>
      )}
      {undoState === 'done' && (
        <div role="status">
          <p>Undo completed. {undoSkipped.length} change{undoSkipped.length === 1 ? '' : 's'} skipped.</p>
          {undoSkipped.length > 0 && <ul>{undoSkipped.map((item) => <li key={item}>{item}</li>)}</ul>}
        </div>
      )}

      {error && <p className="error" role="alert">{error}</p>}
      {attempt && (
        <details>
          <summary>Saved request details</summary>
          <p>This request stays on this device until you start another action.</p>
          <p>Attempt ID: <output aria-label="AI attempt ID">{attempt.key}</output>.</p>
        </details>
      )}
      {attempt && !job && !submitting && submissionUncertain && (
        <button type="button" disabled={!canEdit} onClick={abandonAttempt}>
          Clear uncertain attempt
        </button>
      )}
      {((job?.state === 'complete' && ['idle', 'done'].includes(undoState)) ||
        job?.state === 'failed' || attempt && !job && !submitting && !submissionUncertain) && (
        <button
          type="button"
          disabled={undoState === 'working'}
          onClick={startAnother}
        >
          Start another AI action
        </button>
      )}
      <details className="ai-recovery">
        <summary>Recover an existing job</summary>
        <label>
          Load an AI job ID
          <input type="text" value={knownJobId} autoComplete="off" spellCheck={false}
            disabled={!canEdit || loadingKnownJob}
            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            onChange={(event) => setKnownJobId(event.target.value)} />
        </label>
        <button type="button" disabled={!canEdit || loadingKnownJob || !knownJobId.trim() || busy || !!attempt}
          onClick={() => void loadKnownJob()}>
          {loadingKnownJob ? 'Loading job…' : 'Load AI job'}
        </button>
      </details>
        </div>
      )}
    </section>
    {voice && <VoiceSticky board={board} userId={userId} {...voice}
      onDiagram={!canEdit || !!attempt || busy ? undefined : (text) => {
        changeOperation('diagram');
        setPrompts((current) => ({ ...current, diagram: text }));
        setPanelOpen(true);
        window.requestAnimationFrame(() => promptField.current?.focus());
      }} />}
  </>);
}
