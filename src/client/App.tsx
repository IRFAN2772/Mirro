import { useEffect, useRef, useState, type FormEvent } from 'react';
import type Konva from 'konva';
import { Arrow, Ellipse, Group, Layer, Rect, Stage, Text, Transformer } from 'react-konva';
import * as Y from 'yjs';
import {
  commentLimitError, connectorPoints, isBoardComment, isBoardMember, isBoardNotification, maxCommentBytes,
  maxContentRequestBytes, notificationLimitError, objectTypes, readObjects, versionLimitError,
  type BoardComment, type BoardMember, type BoardNotification, type BoardObject, type ObjectInput,
} from '../shared/board';
import AiPanel from './AiPanel';
import { IdentityPanel } from './IdentityPanel';
import { SharePanel } from './SharePanel';
import { openBoardCache } from './board-cache';
import { readPending, removePending, savePending, type PendingGeometry, type PendingObject } from './pending';
import type { Role } from '../shared/identity';
import { arrowLayout, objectsInViewport } from './viewport';

type Session = { board: string; role: Role; userId: string };
type Cursor = { name: Role; x: number; y: number };
type Version = { id: string; name: string; created_at: number };
type Restore = { id: string; version_id: string; actor_id: string; actor_role: Role; created_at: number };
type History = { versions: Version[]; restores: Restore[] };
type Geometry = Pick<BoardObject, 'id' | 'x' | 'y' | 'w' | 'h'>;
type ObjectPatch =
  Partial<Pick<BoardObject, 'type' | 'x' | 'y' | 'w' | 'h' | 'text'>> &
  { startId?: string | null; endId?: string | null; frameId?: string | null };
type GeometryChange = { id: string; patch: PendingGeometry };
type ObjectChange = { id: string; patch: ObjectPatch };
type UndoEntry =
  | { kind: 'patch'; id: string; before: ObjectPatch; after: ObjectPatch }
  | { kind: 'lifecycle'; action: 'create' | 'delete'; object: BoardObject; operationId?: string };
type Tool = 'select' | BoardObject['type'];
type TextDraft = { id: string; text: string; base: string };

const oversizedPendingError = 'A saved change exceeds the server size limit. It remains on this device and was not applied.';
const capacityPendingError = "A saved change would exceed the board's 7 MiB limit. It remains on this device and was not applied.";
const accessPendingError = 'Unable to sync pending changes because access changed or was denied. They remain saved locally; retrying.';

function isRole(value: unknown): value is Role {
  return value === 'owner' || value === 'editor' || value === 'commenter' || value === 'viewer';
}

function memberSuffix(id: string, members: BoardMember[]): string {
  for (let length = 8; length < id.length; length++) {
    const suffix = id.slice(-length);
    if (members.filter((member) => member.id.slice(-length) === suffix).length === 1) {
      return suffix;
    }
  }
  return id;
}

async function fetchComments(
  session: Session, objectId: string, signal?: AbortSignal,
): Promise<BoardComment[]> {
  const response = await fetch(`/api/boards/${session.board}/objects/${objectId}/comments`, {
    headers: { 'x-mirro-identity': session.userId },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || !('comments' in value) ||
    !Array.isArray(value.comments) || !value.comments.every(isBoardComment)) {
    throw new Error('Invalid comment thread');
  }
  return value.comments;
}

async function fetchMembers(session: Session, signal?: AbortSignal): Promise<BoardMember[]> {
  const response = await fetch(`/api/boards/${session.board}/mention-members`, {
    headers: { 'x-mirro-identity': session.userId }, signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || !('members' in value) ||
    !Array.isArray(value.members) || !value.members.every(isBoardMember)) {
    throw new Error('Invalid board members');
  }
  return value.members;
}

async function fetchNotifications(
  session: Session, signal?: AbortSignal,
): Promise<BoardNotification[]> {
  const response = await fetch(`/api/boards/${session.board}/notifications`, {
    headers: { 'x-mirro-identity': session.userId }, signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || !('notifications' in value) ||
    !Array.isArray(value.notifications) || !value.notifications.every(isBoardNotification)) {
    throw new Error('Invalid notifications');
  }
  return value.notifications;
}

function isVersion(value: unknown): value is Version {
  return !!value && typeof value === 'object' &&
    'id' in value && typeof value.id === 'string' &&
    'name' in value && typeof value.name === 'string' &&
    'created_at' in value && typeof value.created_at === 'number' && Number.isFinite(value.created_at);
}

function isRestore(value: unknown): value is Restore {
  return !!value && typeof value === 'object' &&
    'id' in value && typeof value.id === 'string' &&
    'version_id' in value && typeof value.version_id === 'string' &&
    'actor_id' in value && typeof value.actor_id === 'string' &&
    'actor_role' in value && isRole(value.actor_role) &&
    'created_at' in value && typeof value.created_at === 'number' && Number.isFinite(value.created_at);
}

function applyPendingObjects(objects: BoardObject[], pending: PendingObject[]): BoardObject[] {
  const visible = [...objects];
  for (const change of pending) {
    if (change.kind === 'create') {
      if (!visible.some((object) => object.id === change.id)) {
        visible.push({ id: change.id, ...change.input });
      }
    } else {
      const index = visible.findIndex((object) => object.id === change.objectId);
      if (index !== -1) visible[index] = { ...visible[index], ...change.input };
    }
  }
  return visible;
}

async function fetchHistory(session: Session, signal?: AbortSignal): Promise<History> {
  const response = await fetch(`/api/boards/${session.board}/versions`, {
    headers: { 'x-mirro-identity': session.userId },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' ||
    !('versions' in value) || !Array.isArray(value.versions) || !value.versions.every(isVersion) ||
    !('restores' in value) || !Array.isArray(value.restores) || !value.restores.every(isRestore)) {
    throw new Error('Invalid version history');
  }
  return { versions: value.versions, restores: value.restores };
}

function BoardShape({
  object, objects, geometry, selected, editable, connecting, onSelect, onEditText,
  onConnectionStart, onConnectionEnd, onInteractionStart, onInteractionMove, onInteractionEnd,
}: {
  object: BoardObject;
  objects: Map<string, BoardObject>;
  geometry?: Geometry;
  selected: boolean;
  editable: boolean;
  connecting: boolean;
  onSelect: () => void;
  onEditText: () => void;
  onConnectionStart: () => void;
  onConnectionEnd: () => void;
  onInteractionStart: () => void;
  onInteractionMove: (change: GeometryChange) => void;
  onInteractionEnd: (change: GeometryChange) => void;
}) {
  const group = useRef<Konva.Group>(null);
  const transformer = useRef<Konva.Transformer>(null);
  const interactionStart = useRef<Geometry | null>(null);
  const interactionAnchor = useRef<string | null>(null);
  const { text, type } = object;
  const { x, y, w, h } = geometry ?? object;
  const [x1, y1, x2, y2] = connectorPoints({ ...object, x, y, w, h }, objects);
  const line = arrowLayout([x1 - x, y1 - y, x2 - x, y2 - y]);

  useEffect(() => {
    transformer.current?.nodes(selected && editable && group.current ? [group.current] : []);
    transformer.current?.getLayer()?.batchDraw();
  }, [editable, selected]);

  return (
    <>
      <Group
        ref={group}
        x={x}
        y={y}
        draggable={editable && type !== 'connector'}
        onClick={(event) => { event.cancelBubble = true; onSelect(); }}
        onTap={(event) => { event.cancelBubble = true; onSelect(); }}
        onDblClick={(event) => { event.cancelBubble = true; onEditText(); }}
        onDblTap={(event) => { event.cancelBubble = true; onEditText(); }}
        onMouseDown={(event) => { if (connecting) { event.cancelBubble = true; onConnectionStart(); } }}
        onTouchStart={(event) => { if (connecting) { event.cancelBubble = true; onConnectionStart(); } }}
        onMouseUp={(event) => { if (connecting) { event.cancelBubble = true; onConnectionEnd(); } }}
        onTouchEnd={(event) => { if (connecting) { event.cancelBubble = true; onConnectionEnd(); } }}
        onDragStart={() => {
          interactionStart.current = { id: object.id, x, y, w, h };
          onInteractionStart();
        }}
        onDragMove={(event) => {
          event.cancelBubble = true;
          onInteractionMove({ id: object.id, patch: { x: event.target.x(), y: event.target.y() } });
        }}
        onDragEnd={(event) => {
          event.cancelBubble = true;
          onInteractionEnd({ id: object.id, patch: { x: event.target.x(), y: event.target.y() } });
        }}
      >
        {type === 'ellipse' ? (
          <Ellipse x={w / 2} y={h / 2} radiusX={w / 2} radiusY={h / 2} fill="#e1e8ff"
            stroke={selected && connecting ? '#5148d7' : '#6472b5'} strokeWidth={selected && connecting ? 3 : 1} />
        ) : type === 'connector' ? (
          <Arrow points={line.points} bezier stroke="#495278" fill="#495278" strokeWidth={2}
            pointerLength={10} pointerWidth={8} hitStrokeWidth={12} />
        ) : type !== 'text' ? (
          <Rect width={w} height={h}
            fill={type === 'sticky' ? '#fff1aa' : '#f0f3ff'} opacity={type === 'frame' ? 0.12 : 1}
            stroke={selected && connecting ? '#5148d7' : '#a8aed0'} strokeWidth={selected && connecting ? 3 : 1}
            dash={type === 'frame' ? [6, 4] : undefined} cornerRadius={4} />
        ) : <Rect width={w} height={h} fill="rgba(0,0,0,0.001)"
          stroke={selected && connecting ? '#5148d7' : undefined} />}
        {type === 'frame' && <Rect width={w} height={28} fill="#dfe4ff" />}
        <Text
          x={type === 'connector' ? line.labelX : 10}
          y={type === 'connector' ? line.labelY : 10}
          width={type === 'connector' ? 120 : Math.max(w - 20, 1)}
          text={text} fontSize={15} fill="#202640"
        />
      </Group>
      {selected && editable && type !== 'connector' && (
        <Transformer
          ref={transformer}
          rotateEnabled={false}
          flipEnabled={false}
          keepRatio={false}
          enabledAnchors={['top-left', 'top-right', 'bottom-left', 'bottom-right']}
          boundBoxFunc={(oldBox, box) => box.width < 20 || box.height < 20 ? oldBox : box}
          onTransformStart={() => {
            const node = group.current;
            interactionStart.current = { id: object.id, x: node?.x() ?? x, y: node?.y() ?? y, w, h };
            interactionAnchor.current = transformer.current?.getActiveAnchor() ?? null;
            onInteractionStart();
          }}
          onTransformEnd={(event) => {
            const node = group.current;
            if (!node) return;
            const start = interactionStart.current ?? { id: object.id, x, y, w, h };
            const next = {
              w: Math.max(20, start.w * node.scaleX()),
              h: Math.max(20, start.h * node.scaleY()),
            };
            const patch: GeometryChange['patch'] = {};
            if (Math.abs(next.w - start.w) > 0.01) patch.w = next.w;
            if (Math.abs(next.h - start.h) > 0.01) patch.h = next.h;
            const anchor = interactionAnchor.current ?? '';
            if ((anchor.includes('left') || anchor.includes('top')) &&
              (Math.abs(node.x() - start.x) > 0.01 || Math.abs(node.y() - start.y) > 0.01)) {
              patch.x = node.x();
              patch.y = node.y();
            }
            node.scale({ x: 1, y: 1 });
            interactionStart.current = null;
            interactionAnchor.current = null;
            event.cancelBubble = true;
            onInteractionEnd({ id: object.id, patch });
          }}
        />
      )}
    </>
  );
}

export function App() {
  const [board, setBoard] = useState('');
  const [token, setToken] = useState('');
  const [session, setSession] = useState<Session | null>(null);
  const [objects, setObjects] = useState<BoardObject[]>([]);
  const [pendingGeometry, setPendingGeometry] = useState<ObjectChange | null>(null);
  const [dragPreview, setDragPreview] = useState<GeometryChange | null>(null);
  const [cursors, setCursors] = useState<Record<string, Cursor>>({});
  const [pending, setPending] = useState<PendingObject[]>([]);
  const [history, setHistory] = useState<History>({ versions: [], restores: [] });
  const [historyError, setHistoryError] = useState('');
  const [historyBusy, setHistoryBusy] = useState(false);
  const [versionName, setVersionName] = useState('');
  const [localReady, setLocalReady] = useState(false);
  const [cacheReady, setCacheReady] = useState(false);
  const [serviceWorkerReady, setServiceWorkerReady] = useState(false);
  const [sessionSaved, setSessionSaved] = useState(false);
  const [status, setStatus] = useState('Not connected');
  const [error, setError] = useState('');
  const [objectText, setObjectText] = useState('');
  const [objectType, setObjectType] = useState<BoardObject['type']>('sticky');
  const [tool, setTool] = useState<Tool>('select');
  const [connectorStart, setConnectorStart] = useState<string | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedText, setSelectedText] = useState('');
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [redoStack, setRedoStack] = useState<UndoEntry[]>([]);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [comments, setComments] = useState<BoardComment[]>([]);
  const [commentText, setCommentText] = useState('');
  const [commentsBusy, setCommentsBusy] = useState(false);
  const [commentsError, setCommentsError] = useState('');
  const [members, setMembers] = useState<BoardMember[]>([]);
  const [notifications, setNotifications] = useState<BoardNotification[]>([]);
  const [notificationsError, setNotificationsError] = useState('');
  const [interacting, setInteracting] = useState(false);
  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight });
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const socketRef = useRef<WebSocket | null>(null);
  const lastCursor = useRef(0);
  const rejectedPending = useRef(new Map<string, string>());
  const objectsRef = useRef<BoardObject[]>([]);
  const pendingGeometryRef = useRef<ObjectChange | null>(null);
  const lifecycleBusyRef = useRef(false);
  const localCreations = useRef(new Set<string>());
  const textEditingId = useRef<string | null>(null);
  const textDirty = useRef(false);
  const textBase = useRef('');
  const textDraftRevision = useRef(0);

  useEffect(() => {
    const selected = objects.find((object) => object.id === selectedId);
    if (textEditingId.current !== selectedId) {
      textEditingId.current = selectedId;
      textDirty.current = false;
      textDraftRevision.current++;
      textBase.current = selected?.text ?? '';
      setSelectedText(selected?.text ?? '');
    } else if (!textDirty.current) {
      textDraftRevision.current++;
      textBase.current = selected?.text ?? '';
      setSelectedText(selected?.text ?? '');
    }
  }, [objects, selectedId]);
  const selectedConfirmedId = objects.some((object) => object.id === selectedId) ? selectedId : null;

  useEffect(() => {
    try {
      const saved = sessionStorage.getItem('mirro:active-board');
      if (!saved) return;
      const value: unknown = JSON.parse(saved);
      if (!value || typeof value !== 'object' ||
        !('board' in value) || typeof value.board !== 'string' || !/^[a-f0-9]{64}$/.test(value.board) ||
        !('userId' in value) || typeof value.userId !== 'string' ||
        !/^(?:token:[a-f0-9]{64}|user:[a-f0-9-]{36})$/i.test(value.userId) ||
        !('role' in value) || !isRole(value.role)) {
        throw new Error('Invalid saved session');
      }
      setSession({ board: value.board, userId: value.userId, role: value.role });
      setSessionSaved(true);
    } catch (cause) {
      console.error('Unable to restore the board session', cause);
      setError('Unable to restore the previous board session.');
    }
  }, []);

  useEffect(() => {
    let active = true;
    const message = 'Offline refresh is unavailable on this device.';
    if (!('serviceWorker' in navigator)) {
      setError(message);
      return;
    }
    const timeout = window.setTimeout(() => { if (active) setError(message); }, 10_000);
    void navigator.serviceWorker.register('/service-worker.js')
      .then(() => navigator.serviceWorker.ready)
      .then(() => {
        if (!active) return;
        window.clearTimeout(timeout);
        setServiceWorkerReady(true);
        setError((current) => current === message ? '' : current);
      })
      .catch((cause) => {
        if (!active) return;
        console.error('Unable to prepare offline app', cause);
        window.clearTimeout(timeout);
        setError(message);
      });
    return () => { active = false; window.clearTimeout(timeout); };
  }, []);

  useEffect(() => {
    const resize = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  useEffect(() => {
    if (!session) return;
    let doc = new Y.Doc();
    const url = new URL(`/api/boards/${session.board}/sync`, window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let active = true;
    let socket: WebSocket | undefined;
    let retry: number | undefined;
    let delay = 1000;
    let cache: Awaited<ReturnType<typeof openBoardCache>> | undefined;
    let cacheVersion = 0;
    let cacheLoaded = false;
    const connectionError = 'The board connection failed. Reconnecting...';
    const cacheError = 'Unable to cache this board for offline refresh.';

    const cacheObjects = (next: BoardObject[]) => {
      if (!cache) return;
      const version = ++cacheVersion;
      setCacheReady(false);
      void cache.write(next).then(() => {
        if (!active || version !== cacheVersion) return;
        setCacheReady(true);
        setError((current) => current === cacheError ? '' : current);
      }).catch((cause) => {
        if (!active) return;
        console.error('Unable to cache board', cause);
        setCacheReady(false);
        setError(cacheError);
      });
    };

    const connect = () => {
      if (!active) return;
      if (!navigator.onLine) {
        setStatus('Offline');
        return;
      }
      setStatus('Connecting');
      const connection = new WebSocket(url);
      socket = connection;
      socketRef.current = connection;
      connection.binaryType = 'arraybuffer';
      let firstMessage = true;
      connection.onmessage = (event: MessageEvent<unknown>) => {
        if (!active || socket !== connection) return;
        if (typeof event.data === 'string') {
          try {
            const value: unknown = JSON.parse(event.data);
            if (!value || typeof value !== 'object' || !('type' in value) ||
              !('id' in value) || typeof value.id !== 'string') throw new Error('Invalid presence');
            const id = value.id;
            if (value.type === 'leave') {
              setCursors((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)));
            } else if (value.type === 'cursor' && 'name' in value && isRole(value.name) &&
              'x' in value && typeof value.x === 'number' && Number.isFinite(value.x) &&
              'y' in value && typeof value.y === 'number' && Number.isFinite(value.y)) {
              const cursor = { name: value.name, x: value.x, y: value.y };
              setCursors((current) => ({ ...current, [id]: cursor }));
            } else {
              throw new Error('Invalid presence');
            }
          } catch (cause) {
            console.error('Unable to read presence update', cause);
            setError('Unable to read a presence update.');
            connection.close();
          }
          return;
        }
        if (!(event.data instanceof ArrayBuffer)) {
          setError('Received an invalid board update.');
          connection.close();
          return;
        }
        try {
          const current = firstMessage ? new Y.Doc() : doc;
          let next: BoardObject[];
          try {
            Y.applyUpdate(current, new Uint8Array(event.data));
            next = readObjects(current);
          } catch (cause) {
            if (current !== doc) current.destroy();
            throw cause;
          }
          if (current !== doc) {
            doc.destroy();
            doc = current;
          }
          objectsRef.current = next;
          setObjects(next);
          cacheObjects(next);
          if (firstMessage) {
            firstMessage = false;
            try {
              const visible = new Set(next.map((object) => object.id));
              const unseen = readPending(session).filter((item) =>
                item.kind === 'create' && item.sent && !visible.has(item.id));
              if (unseen.length) {
                unseen.forEach((item) => savePending(session, { ...item, sent: false }));
                setPending(readPending(session));
              }
            } catch (cause) {
              console.error('Unable to prepare local changes for recovery', cause);
              setLocalReady(false);
              setError('Unable to prepare locally saved changes for recovery.');
            }
            delay = 1000;
            setStatus('Connected');
            setError((current) => current === connectionError ? '' : current);
          }
        } catch (cause) {
          console.error('Unable to apply board update', cause);
          setError('Unable to read a board update.');
          connection.close();
        }
      };
      connection.onerror = () => {
        if (active && socket === connection && navigator.onLine) setError(connectionError);
      };
      connection.onclose = () => {
        if (!active || socket !== connection) return;
        socketRef.current = null;
        setCursors({});
        if (!navigator.onLine) {
          setStatus('Offline');
          return;
        }
        setStatus('Reconnecting');
        retry = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30_000);
      };
    };
    const offline = () => {
      window.clearTimeout(retry);
      const connection = socket;
      socket = undefined;
      socketRef.current = null;
      setCursors({});
      connection?.close();
      setStatus('Offline');
    };
    const online = () => {
      window.clearTimeout(retry);
      if (!cacheLoaded) return;
      socket?.close();
      connect();
    };
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    void (async () => {
      try {
        cache = await openBoardCache(session.board, session.userId);
        const saved = await cache.read();
        if (!active) {
          cache.close();
          return;
        }
        if (saved) {
          objectsRef.current = saved;
          setObjects(saved);
          setCacheReady(true);
        }
      } catch (cause) {
        if (!active) return;
        console.error('Unable to open board cache', cause);
        setError(cacheError);
      }
      cacheLoaded = true;
      connect();
    })();
    return () => {
      active = false;
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
      window.clearTimeout(retry);
      socket?.close();
      socketRef.current = null;
      cache?.close();
      doc.destroy();
    };
  }, [session]);

  useEffect(() => {
    if (!session) return;
    const refresh = () => {
      try {
        setPending(readPending(session));
        setLocalReady(true);
      } catch (cause) {
        console.error('Unable to read locally saved changes', cause);
        setLocalReady(false);
        setError('Unable to read locally saved changes. They have not been deleted.');
      }
    };
    const changed = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith('mirro:pending:')) refresh();
    };
    refresh();
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [session]);

  useEffect(() => {
    if (!session || !localReady || status !== 'Connected') return;
    const saved = new Set(objects.map((object) => object.id));
    const confirmed = pending.filter((item) => item.kind === 'create' && item.sent && saved.has(item.id));
    if (!confirmed.length) return;
    try {
      confirmed.forEach((item) => removePending(session, item.id));
      const created = confirmed.flatMap((item) => {
        if (!localCreations.current.delete(item.id)) return [];
        const object = objects.find((candidate) => candidate.id === item.id);
        return object ? [{ kind: 'lifecycle', action: 'create', object } satisfies UndoEntry] : [];
      });
      if (created.length) {
        setUndoStack((stack) => [...stack, ...created].slice(-50));
        setRedoStack([]);
      }
      setPending(readPending(session));
      setError((message) => message.startsWith('Unable to sync pending changes.') ||
        message === accessPendingError ? '' : message);
    } catch (cause) {
      console.error('Unable to clear acknowledged changes', cause);
      setLocalReady(false);
      setError('Unable to update locally saved changes. Some pending records may remain.');
    }
  }, [session, localReady, status, objects, pending]);

  useEffect(() => {
    if (!session || !localReady || status !== 'Connected') return;
    const rejected = pending.find((change) => !change.sent && rejectedPending.current.has(change.id));
    const pendingError = rejected && rejectedPending.current.get(rejected.id);
    setError((message) => {
      if (!message || message === oversizedPendingError || message === capacityPendingError) return pendingError ?? '';
      return message;
    });
    const item = pending.find((change) => !change.sent && !rejectedPending.current.has(change.id));
    if (!item) return;
    let active = true;
    let retry: number | undefined;
    const controller = new AbortController();
    const send = async () => {
      try {
        const path = item.kind === 'create'
          ? `/api/boards/${session.board}/objects`
          : `/api/boards/${session.board}/objects/${item.objectId}`;
        const response = await fetch(path, {
          method: item.kind === 'create' ? 'POST' : 'PATCH',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': item.id,
            'x-mirro-identity': session.userId,
            'x-mirro-recover': 'true',
          },
          body: JSON.stringify(item.input),
          signal: controller.signal,
        });
        if (response.status === 413 || response.status === 507) {
          if (!active) return;
          const message = response.status === 413 ? oversizedPendingError : capacityPendingError;
          rejectedPending.current.set(item.id, message);
          setError(message);
          setPending((current) => [...current]);
          return;
        }
        if (response.status === 401 || response.status === 403) {
          if (!active) return;
          setError(accessPendingError);
          retry = window.setTimeout(send, 5000);
          return;
        }
        if (response.status === 404 || response.status === 409) {
          if (!active) return;
          const conflict = response.status === 409
            ? await response.clone().json().catch(() => null) as { code?: unknown } | null
            : null;
          const message = item.kind === 'edit' && conflict?.code === 'edit_target_unavailable'
            ? 'A saved edit conflicts with the restored board because its object no longer exists. It remains on this device.'
            : 'A saved change was rejected by the server. It remains on this device and was not applied.';
          rejectedPending.current.set(item.id, message);
          setError(message);
          setPending((current) => [...current]);
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result: unknown = await response.json();
        const acknowledgedId = item.kind === 'create' ? item.id : item.objectId;
        if (!result || typeof result !== 'object' || !('id' in result) || result.id !== acknowledgedId) {
          throw new Error('Invalid acknowledgement');
        }
        if (!active) return;
        if (item.kind === 'create') {
          const current = readPending(session).find((change) => change.id === item.id);
          if (current) savePending(session, { ...current, sent: true });
        } else {
          removePending(session, item.id);
          setObjects((current) => current.map((object) =>
            object.id === item.objectId ? { ...object, ...item.input } : object));
        }
        setPending(readPending(session));
        setError((message) => message.startsWith('Unable to sync pending changes.') ? '' : message);
      } catch (cause) {
        if (!active) return;
        console.error('Unable to sync pending change', cause);
        setError('Unable to sync pending changes. They remain saved locally; retrying.');
        retry = window.setTimeout(send, 5000);
      }
    };
    void send();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [session, localReady, status, pending]);

  useEffect(() => {
    if (!session || status !== 'Connected') return;
    const controller = new AbortController();
    void fetchHistory(session, controller.signal).then((value) => {
      setHistory(value);
      setHistoryError('');
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      console.error('Unable to load version history', cause);
      setHistoryError('Unable to load version history.');
    });
    return () => controller.abort();
  }, [session, status]);

  function openAccountBoard(boardId: string, role: Role, userId: string) {
    const next = { board: boardId, role, userId };
    setSession(next);
    setBoard('');
    setStatus('Not connected');
    try {
      sessionStorage.setItem('mirro:active-board', JSON.stringify(next));
      setSessionSaved(true);
    } catch (cause) {
      console.error('Unable to save the board session', cause);
      setSessionSaved(false);
    }
  }

  useEffect(() => {
    if (!session || status !== 'Connected') {
      setMembers([]);
      setNotifications([]);
      setNotificationsError('');
      return;
    }
    const controller = new AbortController();
    let active = true;
    const refresh = async () => {
      try {
        const [nextMembers, nextNotifications] = await Promise.all([
          fetchMembers(session, controller.signal),
          fetchNotifications(session, controller.signal),
        ]);
        if (!active) return;
        setMembers(nextMembers);
        setNotifications(nextNotifications);
        setNotificationsError('');
      } catch (cause) {
        if (!active || controller.signal.aborted) return;
        console.error('Unable to load board notifications', cause);
        setNotificationsError('Unable to load notifications. Refresh to retry.');
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 10_000);
    return () => {
      active = false;
      controller.abort();
      window.clearInterval(interval);
    };
  }, [session, status]);

  useEffect(() => {
    setCommentText('');
    if (!session || !selectedConfirmedId) {
      setComments([]);
      setCommentsBusy(false);
      setCommentsError('');
      return;
    }
    const controller = new AbortController();
    setCommentsBusy(true);
    setCommentsError('');
    void fetchComments(session, selectedConfirmedId, controller.signal).then((value) => {
      if (!controller.signal.aborted) setComments(value);
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      console.error('Unable to load comments', cause);
      setCommentsError('Unable to load comments. Refresh the thread to retry.');
    }).finally(() => {
      if (!controller.signal.aborted) setCommentsBusy(false);
    });
    return () => controller.abort();
  }, [session, selectedConfirmedId]);

  async function openBoard(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setStatus('Connecting');
    try {
      const response = await fetch('/api/eval/bootstrap', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ board_id: board.trim() }),
      });
      if (!response.ok) throw new Error(`Unable to open board (${response.status}).`);
      const result: unknown = await response.json();
      if (!result || typeof result !== 'object' || !('role' in result) || !isRole(result.role) ||
        !('user_id' in result) || typeof result.user_id !== 'string') {
        throw new Error('The board returned an invalid session.');
      }

      setToken('');
      const next = { board: board.trim(), role: result.role, userId: result.user_id };
      try {
        sessionStorage.setItem('mirro:active-board', JSON.stringify(next));
        setSessionSaved(true);
      } catch (cause) {
        console.error('Unable to save the board session', cause);
        setSessionSaved(false);
        setError('Unable to save the session for offline refresh.');
      }
      setSession(next);
    } catch (cause) {
      setStatus('Not connected');
      setError(cause instanceof Error ? cause.message : 'Unable to open board.');
    }
  }

  function createObject(input: ObjectInput): string | null {
    if (!session || !localReady || (session.role !== 'owner' && session.role !== 'editor')) return null;
    setError('');
    try {
      const item: PendingObject = {
        kind: 'create',
        id: crypto.randomUUID(),
        input,
        sent: false,
        createdAt: Math.max(Date.now(), ...pending.map((change) => change.createdAt + 1)),
      };
      if (new TextEncoder().encode(JSON.stringify(item.input)).byteLength > maxContentRequestBytes) {
        setError('This object exceeds the 256 KiB limit. Your text remains in the input.');
        return null;
      }
      savePending(session, item);
      localCreations.current.add(item.id);
      setPending((current) => [...current, item]);
      return item.id;
    } catch (cause) {
      console.error('Unable to save a local change', cause);
      setError('Unable to save this change locally. Your text remains in the input.');
      return null;
    }
  }

  function addObject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!objectText.trim()) return;
    const id = createObject({
      type: objectType, x: 80 + (objects.length + pending.length) * 20,
      y: 80 + (objects.length + pending.length) * 20, w: 200, h: 120, text: objectText.trim(),
    });
    if (id) setObjectText('');
  }

  async function commitObjectPatch(
    id: string, patch: ObjectPatch, expected?: ObjectPatch, record = true,
    editBase?: string, draftRevision?: number,
  ) {
    const current = objects.find((object) => object.id === id);
    if (!current) return false;
    if (!session || session.role === 'commenter' || session.role === 'viewer') return false;
    if (status !== 'Connected' || !navigator.onLine) {
      setError('Existing objects can only be edited while connected. Reconnect before editing them.');
      return false;
    }
    if (pendingGeometryRef.current || lifecycleBusyRef.current) return false;
    const normalize = (value: unknown) => value ?? null;
    const unchanged = Object.entries(patch).every(([field, value]) =>
      normalize(current[field as keyof BoardObject]) === normalize(value));
    if (unchanged) return false;
    const change = { id, patch };
    pendingGeometryRef.current = change;
    setPendingGeometry(change);
    setError('');
    try {
      const before = Object.fromEntries(Object.keys(patch).map((field) =>
        [field, normalize(current[field as keyof BoardObject])])) as ObjectPatch;
      const response = await fetch(`/api/boards/${session.board}/objects/${id}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'x-mirro-identity': session.userId,
          ...(expected ? { 'x-mirro-expected': JSON.stringify(expected) } : {}),
        },
        body: JSON.stringify({
          ...patch,
          ...(typeof patch.text === 'string' ? { text_base: editBase ?? current.text } : {}),
        }),
      });
      if (response.status === 409) {
        throw new Error(await response.text() === 'Conflicting text edit'
          ? 'This text edit overlaps another editor’s change and was not applied.'
          : 'This object was changed by someone else, so the edit was not applied.');
      }
      if (response.status === 413) throw new Error('The object update exceeds the 256 KiB server limit.');
      if (response.status === 507) throw new Error("The object update would exceed the board's 7 MiB limit.");
      if (!response.ok) throw new Error(`The object update was rejected (HTTP ${response.status}).`);
      const result: unknown = await response.json();
      if (!result || typeof result !== 'object' || !('id' in result) || result.id !== id) {
        throw new Error('Invalid object update acknowledgement');
      }
      if (record) {
        if (typeof patch.text === 'string') {
          if (!('text' in result) || typeof result.text !== 'string') {
            throw new Error('Invalid object update acknowledgement');
          }
          if (textEditingId.current === id && textDraftRevision.current === draftRevision) {
            textDirty.current = false;
            const currentText = objectsRef.current.find((object) => object.id === id)?.text ?? result.text;
            textBase.current = currentText;
            setSelectedText(currentText);
          }
        }
        setUndoStack((stack) => [...stack.slice(-49), { kind: 'patch', id, before, after: patch }]);
        setRedoStack([]);
      }
      if (pendingGeometryRef.current === change) {
        pendingGeometryRef.current = null;
        setPendingGeometry(null);
      }
      return true;
    } catch (cause) {
      console.error('Unable to save object edit', cause);
      if (pendingGeometryRef.current === change) {
        pendingGeometryRef.current = null;
        setPendingGeometry(null);
      }
      setError(cause instanceof Error && (
        cause.message.startsWith('The object update') ||
        cause.message.startsWith('This object') || cause.message.startsWith('This text')
      ) ? cause.message : 'Could not confirm the object change. It may have been applied; the authoritative board remains visible. Reconnect before checking or retrying.');
      return false;
    }
  }

  function discardPending(id: string) {
    if (!session) return;
    try {
      removePending(session, id);
      rejectedPending.current.delete(id);
      localCreations.current.delete(id);
      setPending(readPending(session));
      setError('');
    } catch (cause) {
      console.error('Unable to discard saved change', cause);
      setError('Unable to discard the saved change. It remains on this device.');
    }
  }

  function commitGeometry(change: GeometryChange) {
    setInteracting(false);
    setDragPreview(null);
    if (!session || !localReady || lifecycleBusyRef.current ||
      session.role === 'commenter' || session.role === 'viewer') return;
    const current = applyPendingObjects(objects, pending).find((object) => object.id === change.id);
    if (!current) {
      setError('This object is not yet confirmed by the server and cannot be edited.');
      return;
    }
    if (Object.entries(change.patch).every(([field, value]) =>
      current[field as keyof GeometryChange['patch']] === value)) return;
    setError('');
    try {
      const item: PendingObject = {
        kind: 'edit',
        id: crypto.randomUUID(),
        objectId: change.id,
        input: change.patch,
        sent: false,
        createdAt: Math.max(Date.now(), ...pending.map((item) => item.createdAt + 1)),
      };
      savePending(session, item);
      setPending((current) => [...current, item]);
      const before = Object.fromEntries(Object.keys(change.patch).map((field) =>
        [field, current[field as keyof BoardObject] ?? null])) as ObjectPatch;
      setUndoStack((stack) => [...stack.slice(-49), {
        kind: 'patch', id: change.id, before, after: change.patch,
      }]);
      setRedoStack([]);
    } catch (cause) {
      console.error('Unable to save object change locally', cause);
      setError('Unable to save this object change locally. Reconnect and try again.');
    }
  }

  async function setDeleted(object: BoardObject, deleted: boolean, operationId: string): Promise<boolean> {
    if (!session || lifecycleBusyRef.current || pendingGeometryRef.current || pending.length) return false;
    if (status !== 'Connected' || !navigator.onLine) {
      setError('Reconnect and sync pending changes before deleting or restoring an object.');
      return false;
    }
    lifecycleBusyRef.current = true;
    setLifecycleBusy(true);
    setError('');
    try {
      const response = await fetch(`/api/boards/${session.board}/objects/${object.id}${deleted ? '' : '/restore'}`, {
        method: deleted ? 'DELETE' : 'POST',
        headers: { 'content-type': 'application/json', 'x-mirro-identity': session.userId },
        body: JSON.stringify({ operationId, ...(deleted ? { expected: object } : {}) }),
      });
      if (response.status === 409) throw new Error('This object or its connections changed, so the action was not applied.');
      if (!response.ok) throw new Error(`The object action was rejected (HTTP ${response.status}).`);
      const result: unknown = await response.json();
      if (!result || typeof result !== 'object' || !('id' in result) || result.id !== object.id) {
        throw new Error('Invalid object action acknowledgement');
      }
      return true;
    } catch (cause) {
      console.error('Unable to confirm object action', cause);
      setError(cause instanceof Error && (cause.message.startsWith('This object') ||
        cause.message.startsWith('The object action')) ? cause.message :
        'Could not confirm the object action. Refresh the board before retrying.');
      return false;
    } finally {
      lifecycleBusyRef.current = false;
      setLifecycleBusy(false);
    }
  }

  async function deleteSelected() {
    const object = objects.find((item) => item.id === selectedId);
    if (!object || !session || (session.role !== 'owner' && session.role !== 'editor')) return;
    if (pending.length) { setError('Wait for pending changes to sync before deleting an object.'); return; }
    if (textDirty.current && textEditingId.current === object.id) {
      setError('Save the object text before deleting it.');
      return;
    }
    const operationId = crypto.randomUUID();
    if (!await setDeleted(object, true, operationId)) return;
    setSelectedId((id) => id === object.id ? null : id);
    setTextDraft((draft) => draft?.id === object.id ? null : draft);
    setUndoStack((stack) => [...stack.slice(-49), { kind: 'lifecycle', action: 'delete', object, operationId }]);
    setRedoStack([]);
  }

  async function undo() {
    const entry = undoStack.at(-1);
    if (!entry || pending.length) return;
    let result: UndoEntry = entry;
    if (entry.kind === 'patch') {
      if (!await commitObjectPatch(entry.id, entry.before, entry.after, false)) return;
    } else if (entry.action === 'create') {
      const operationId = crypto.randomUUID();
      if (!await setDeleted(entry.object, true, operationId)) return;
      result = { ...entry, operationId };
    } else {
      if (!entry.operationId || !await setDeleted(entry.object, false, entry.operationId)) return;
    }
    setUndoStack((stack) => stack.slice(0, -1));
    setRedoStack((stack) => [...stack, result]);
  }

  async function redo() {
    const entry = redoStack.at(-1);
    if (!entry || pending.length) return;
    let result: UndoEntry = entry;
    if (entry.kind === 'patch') {
      if (!await commitObjectPatch(entry.id, entry.after, entry.before, false)) return;
    } else if (entry.action === 'delete') {
      const operationId = crypto.randomUUID();
      if (!await setDeleted(entry.object, true, operationId)) return;
      result = { ...entry, operationId };
    } else {
      if (!entry.operationId || !await setDeleted(entry.object, false, entry.operationId)) return;
    }
    setRedoStack((stack) => stack.slice(0, -1));
    setUndoStack((stack) => [...stack, result]);
  }

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)) return;
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId && !textDraft) {
        event.preventDefault();
        void deleteSelected();
        return;
      }
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
      event.preventDefault();
      if (event.shiftKey) void redo();
      else void undo();
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });

  function closeBoard() {
    if (lifecycleBusyRef.current || pendingGeometryRef.current) return;
    const warnings = [
      pending.length ? 'Pending changes will remain on this device for this identity.' : '',
      objectText.trim() ? 'Text in the input is not saved and will be lost.' : '',
      textDraft && textDraft.text !== textDraft.base ? 'The canvas text draft is not saved and will be lost.' : '',
      textDirty.current ? 'The selected object text is not saved and will be lost.' : '',
    ].filter(Boolean);
    if (warnings.length && !window.confirm(`${warnings.join(' ')} Close the board?`)) return;
    try {
      sessionStorage.removeItem('mirro:active-board');
    } catch (cause) {
      console.error('Unable to close the board session', cause);
      setError('Unable to close this board session.');
      return;
    }
    setSession(null);
    setBoard('');
    setToken('');
    objectsRef.current = [];
    setObjects([]);
    setCursors({});
    setPending([]);
    rejectedPending.current.clear();
    localCreations.current.clear();
    setObjectText('');
    setHistory({ versions: [], restores: [] });
    setHistoryError('');
    setVersionName('');
    setLocalReady(false);
    setCacheReady(false);
    setSessionSaved(false);
    setStatus('Not connected');
    setError('');
    setViewport({ x: 0, y: 0, scale: 1 });
    setSelectedId(null);
    setSelectedText('');
    setUndoStack([]);
    setRedoStack([]);
    setComments([]);
    setCommentText('');
    setCommentsBusy(false);
    setCommentsError('');
    setInteracting(false);
    setDragPreview(null);
    setTool('select');
    setConnectorStart(null);
    setTextDraft(null);
  }

  async function refreshHistory() {
    if (!session) return;
    try {
      setHistory(await fetchHistory(session));
      setHistoryError('');
    } catch (cause) {
      console.error('Unable to refresh version history', cause);
      setHistoryError('Unable to refresh version history.');
    }
  }

  async function saveVersion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !versionName.trim()) return;
    setHistoryBusy(true);
    setHistoryError('');
    try {
      const response = await fetch(`/api/boards/${session.board}/versions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mirro-identity': session.userId },
        body: JSON.stringify({ name: versionName.trim() }),
      });
      if (response.status === 413 && await response.text() === 'Version request exceeds 256 KiB') {
        setHistoryError('Version request exceeds 256 KiB. Your name remains in the input.');
        return;
      }
      if (response.status === 507 && await response.text() === versionLimitError) {
        setHistoryError(`${versionLimitError}. Delete a version before saving another.`);
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value: unknown = await response.json();
      if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string') {
        throw new Error('Invalid version acknowledgement');
      }
      setVersionName('');
      await refreshHistory();
    } catch (cause) {
      console.error('Unable to confirm version save', cause);
      setHistoryError('Could not confirm version save. Refresh history before retrying.');
    } finally {
      setHistoryBusy(false);
    }
  }

  async function restoreVersion(version: Version) {
    if (!session || !window.confirm('Restore this version for everyone? Offline changes may appear after reconnect.')) return;
    setHistoryBusy(true);
    setHistoryError('');
    try {
      const response = await fetch(`/api/boards/${session.board}/versions/${version.id}/restore`, {
        method: 'POST',
        headers: { 'x-mirro-identity': session.userId },
      });
      if (response.status === 507) {
        setHistoryError("Restore was not applied: it would exceed the board's 7 MiB limit.");
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value: unknown = await response.json();
      if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string') {
        throw new Error('Invalid restore acknowledgement');
      }
      await refreshHistory();
    } catch (cause) {
      console.error('Unable to confirm version restore', cause);
      setHistoryError('Could not confirm restore. Refresh the board and history before retrying.');
    } finally {
      setHistoryBusy(false);
    }
  }

  async function deleteVersion(version: Version) {
    if (!session || !window.confirm(`Permanently delete version "${version.name}"?`)) return;
    setHistoryBusy(true);
    setHistoryError('');
    try {
      const response = await fetch(`/api/boards/${session.board}/versions/${version.id}`, {
        method: 'DELETE',
        headers: { 'x-mirro-identity': session.userId },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value: unknown = await response.json();
      if (!value || typeof value !== 'object' || !('id' in value) || value.id !== version.id) {
        throw new Error('Invalid deletion acknowledgement');
      }
      await refreshHistory();
    } catch (cause) {
      console.error('Unable to confirm version deletion', cause);
      setHistoryError('Could not confirm version deletion. Refresh history before retrying.');
    } finally {
      setHistoryBusy(false);
    }
  }

  async function refreshComments() {
    if (!session || !selectedConfirmedId) return;
    setCommentsBusy(true);
    setCommentsError('');
    try {
      setComments(await fetchComments(session, selectedConfirmedId));
    } catch (cause) {
      console.error('Unable to refresh comments', cause);
      setCommentsError('Unable to refresh comments.');
    } finally {
      setCommentsBusy(false);
    }
  }

  async function addComment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !selectedConfirmedId || !commentText.trim()) return;
    setCommentsBusy(true);
    setCommentsError('');
    try {
      const response = await fetch(
        `/api/boards/${session.board}/objects/${selectedConfirmedId}/comments`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-mirro-identity': session.userId,
          },
          body: JSON.stringify({ text: commentText.trim() }),
        },
      );
      if (response.status === 413 && await response.text() === 'Comment exceeds 4 KiB') {
        setCommentsError('Comment exceeds 4 KiB. Shorten it and try again.');
        return;
      }
      if (response.status === 507) {
        const message = await response.text();
        if (message === commentLimitError || message === notificationLimitError) {
          setCommentsError(message);
          return;
        }
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const value: unknown = await response.json();
      if (!isBoardComment(value)) throw new Error('Invalid comment acknowledgement');
      setComments((current) => [...current, value].sort((a, b) =>
        a.created_at - b.created_at || a.id.localeCompare(b.id)));
      setCommentText('');
    } catch (cause) {
      console.error('Unable to save comment', cause);
      setCommentsError('Could not confirm the comment. Refresh the thread before retrying.');
    } finally {
      setCommentsBusy(false);
    }
  }

  async function refreshNotifications() {
    if (!session) return;
    try {
      setNotifications(await fetchNotifications(session));
      setNotificationsError('');
    } catch (cause) {
      console.error('Unable to refresh notifications', cause);
      setNotificationsError('Unable to refresh notifications.');
    }
  }

  async function readNotification(notification: BoardNotification, openThread: boolean) {
    if (!session) return;
    try {
      const response = await fetch(
        `/api/boards/${session.board}/notifications/${notification.id}/read`,
        {
          method: 'POST',
          headers: { 'x-mirro-identity': session.userId },
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setNotifications((current) => current.map((item) =>
        item.id === notification.id ? { ...item, read_at: Date.now() } : item));
      if (openThread) {
        if (objects.some((object) => object.id === notification.object_id)) {
          if (selectedConfirmedId === notification.object_id) await refreshComments();
          else setSelectedId(notification.object_id);
        } else {
          setError('The mentioned object is currently hidden or deleted.');
        }
      }
    } catch (cause) {
      console.error('Unable to mark notification as read', cause);
      setNotificationsError('Unable to mark the notification as read.');
    }
  }

  const savedIds = new Set(objects.map((object) => object.id));
  const visibleObjects = applyPendingObjects(objects, pending).map((object) =>
    dragPreview?.id === object.id ? { ...object, ...dragPreview.patch } : object);
  const objectsById = new Map(visibleObjects.map((object) => [object.id, object]));
  const selectedObject = visibleObjects.find((object) => object.id === selectedId);
  const selectedGeometry = selectedObject;
  const canEditObjects = session?.role === 'owner' || session?.role === 'editor';
  const width = Math.max(size.width - 320, 320);
  const height = Math.max(size.height - 76, 320);
  const layerOrder = (object: BoardObject) => object.type === 'frame' ? 0 : object.type === 'connector' ? 1 : 2;
  const canvasObjects = objectsInViewport(visibleObjects, viewport, width, height)
    .sort((a, b) => layerOrder(a) - layerOrder(b));
  const editingObject = textDraft ? objectsById.get(textDraft.id) : undefined;
  const editingPoints = editingObject?.type === 'connector' ? connectorPoints(editingObject, objectsById) : undefined;
  const editingLine = editingPoints ? arrowLayout(editingPoints) : undefined;
  const unsavedText = !!objectText.trim() || !!(textDraft && textDraft.text !== textDraft.base) || textDirty.current;
  function startConnection(object: BoardObject) {
    if (connectorStart) return;
    if (!savedIds.has(object.id) || object.type === 'connector') {
      setError('Choose a saved shape to connect.');
      return;
    }
    setConnectorStart(object.id);
    setError('');
  }
  function finishConnection(object: BoardObject) {
    if (!connectorStart || connectorStart === object.id) return;
    if (!savedIds.has(object.id) || object.type === 'connector') {
      setError('Choose a saved shape to connect.');
      return;
    }
    const start = objectsById.get(connectorStart);
    if (!start) {
      setConnectorStart(null);
      setError('The starting shape is no longer available.');
      return;
    }
    const x = start.x + start.w / 2;
    const y = start.y + start.h / 2;
    const id = createObject({
      type: 'connector', x, y,
      w: Math.max(1, Math.abs(object.x + object.w / 2 - x)),
      h: Math.max(1, Math.abs(object.y + object.h / 2 - y)),
      text: '', startId: start.id, endId: object.id,
    });
    if (id) {
      setSelectedId(id);
      setConnectorStart(null);
      setTool('select');
    }
  }
  function zoom(factor: number, point: { x: number; y: number }) {
    setViewport((current) => {
      const scale = Math.max(0.1, Math.min(8, current.scale * factor));
      return {
        scale,
        x: point.x - ((point.x - current.x) / current.scale) * scale,
        y: point.y - ((point.y - current.y) / current.scale) * scale,
      };
    });
  }
  function sendPresence(message: object) {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch (cause) {
      console.error('Unable to send presence update', cause);
      socket.close();
    }
  }

  return (
    <main className="app">
      <aside className="sidebar">
        <div className="brand"><span className="mark">M</span><div><strong>Mirro</strong><small>Collaborative whiteboard</small></div></div>
        <div className="section-label">{session ? 'BOARD' : 'GET STARTED'}</div>
        {!session ? (
          <>
            <IdentityPanel onOpen={openAccountBoard} />
            <details>
              <summary>Evaluation access</summary>
              <form onSubmit={openBoard} className="form">
                <h2>Open evaluation board</h2>
                <p>Use a board ID and token from an evaluation session.</p>
                <label>Board ID<input value={board} onChange={(event) => setBoard(event.target.value)} required /></label>
                <label>Access token<input type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} required /></label>
                <button type="submit">Open board</button>
              </form>
            </details>
          </>
        ) : (
          <>
            <h1>Live board</h1>
            <p className="meta">{session.role} access</p>
            <button type="button" onClick={closeBoard} disabled={historyBusy || !!pendingGeometry || lifecycleBusy}>Close board</button>
            {session.role === 'owner' && <details><summary>Share board</summary><SharePanel board={session.board} /></details>}
            {sessionSaved && serviceWorkerReady && cacheReady && localReady && <p>Offline ready</p>}
            {(session.role === 'owner' || session.role === 'editor') && (
              <>
                {localReady && <p role="status">{pending.length
                  ? `${pending.length} ${pending.length === 1 ? 'change' : 'changes'} saved locally`
                  : unsavedText ? 'Text in input is not saved' : 'All changes saved'}</p>}
                {localReady && pending.length > 0 && unsavedText && <p>Text in input is not saved</p>}
                {pending.some((change) => change.sent) && <p>Waiting for board confirmation</p>}
                {pending.filter((change) => rejectedPending.current.has(change.id)).map((change) => (
                  <div key={change.id}>
                    <p>{rejectedPending.current.get(change.id)}</p>
                    <button type="button" onClick={() => discardPending(change.id)}>Discard saved change</button>
                  </div>
                ))}
              </>
            )}
            {canEditObjects && status === 'Offline' && (
              <p className="edit-warning">Move and resize changes are saved on this device until reconnect.</p>
            )}
            <h2>Board objects <span>{visibleObjects.length}</span></h2>
            <ul className="object-list">
              {visibleObjects.map((object) => (
                <li key={object.id}>
                  <button
                    type="button"
                    className={selectedId === object.id ? 'object-item selected' : 'object-item'}
                    aria-label={`Select ${object.text || `Untitled ${object.type}`}`}
                    onClick={() => setSelectedId(object.id)}
                  >{object.text || `Untitled ${object.type}`}</button>
                </li>
              ))}
            </ul>
            <section className="notifications" aria-label="Notifications">
              <h2>Unread notifications <span>{notifications.filter((item) =>
                item.read_at === undefined).length}</span></h2>
              <ul className="notification-list">
                {notifications.filter((item) => item.read_at === undefined).map((notification) => (
                  <li key={notification.id}>
                    <p>{notification.actor_role} mentioned you on an object.</p>
                    <div className="notification-actions">
                      <button type="button" onClick={() => void readNotification(notification, true)}>
                        Open thread
                      </button>
                      <button type="button" onClick={() => void readNotification(notification, false)}>
                        Mark read
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
              {!notifications.some((item) => item.read_at === undefined) && <p>No unread notifications.</p>}
              <button type="button" onClick={() => void refreshNotifications()}
                disabled={status !== 'Connected'}>Refresh notifications</button>
              {notificationsError && <p className="error" aria-live="polite">{notificationsError}</p>}
            </section>
            {selectedObject && selectedGeometry && (
              <section className="selection" aria-label="Selected object">
                <p role="status">
                  <span>Selected: {selectedObject.text || `Untitled ${selectedObject.type}`}</span>
                  <output aria-label="Selected object geometry">
                    x {Math.round(selectedGeometry.x)}, y {Math.round(selectedGeometry.y)}, {Math.round(selectedGeometry.w)} × {Math.round(selectedGeometry.h)}
                  </output>
                  {!canEditObjects && <small>Read only</small>}
                  {pendingGeometry && <small>Saving object change…</small>}
                </p>
                {canEditObjects && savedIds.has(selectedObject.id) && (
                  <form className="form" onSubmit={(event) => {
                    event.preventDefault();
                    void commitObjectPatch(
                      selectedObject.id, { text: selectedText }, undefined, true,
                      textBase.current, textDraftRevision.current,
                    );
                  }}>
                    <label>Selected object text
                      <input value={selectedText} onChange={(event) => {
                        if (!textDirty.current) textBase.current = selectedObject.text;
                        textDirty.current = true;
                        textDraftRevision.current++;
                        setSelectedText(event.target.value);
                      }} />
                    </label>
                    <button type="submit" disabled={!!pendingGeometry || status !== 'Connected'}>Save text</button>
                    <label>Parent frame
                      <select value={selectedObject.frameId ?? ''}
                        disabled={!!pendingGeometry || status !== 'Connected'}
                        onChange={(event) => void commitObjectPatch(selectedObject.id, {
                          frameId: event.target.value || null,
                        })}>
                        <option value="">None</option>
                        {objects.filter((object) => object.type === 'frame' && object.id !== selectedObject.id)
                          .map((frame) => <option key={frame.id} value={frame.id}>
                            {frame.text || `Untitled frame ${frame.id.slice(0, 4)}`}
                          </option>)}
                      </select>
                    </label>
                    {selectedObject.type === 'connector' && (
                      <>
                        <label>Connector start
                          <select value={selectedObject.startId ?? ''}
                            disabled={!!pendingGeometry || status !== 'Connected'}
                            onChange={(event) => void commitObjectPatch(selectedObject.id, {
                              startId: event.target.value || null,
                            })}>
                            <option value="">Detached</option>
                            {objects.filter((object) => object.id !== selectedObject.id)
                              .map((object) => <option key={object.id} value={object.id}>
                                {object.text || `Untitled ${object.type}`}
                              </option>)}
                          </select>
                        </label>
                        <label>Connector end
                          <select value={selectedObject.endId ?? ''}
                            disabled={!!pendingGeometry || status !== 'Connected'}
                            onChange={(event) => void commitObjectPatch(selectedObject.id, {
                              endId: event.target.value || null,
                            })}>
                            <option value="">Detached</option>
                            {objects.filter((object) => object.id !== selectedObject.id)
                              .map((object) => <option key={object.id} value={object.id}>
                                {object.text || `Untitled ${object.type}`}
                              </option>)}
                          </select>
                        </label>
                      </>
                    )}
                  </form>
                )}
              </section>
            )}
            {selectedObject && savedIds.has(selectedObject.id) && (
              <section className="comments" aria-label="Object comments">
                <h2>Object comments <span>{comments.length}</span></h2>
                <ul className="comment-list">
                  {comments.map((comment) => (
                    <li key={comment.id}>
                      <p>{comment.text}</p>
                      <small>{comment.author_role} · {comment.author_id.slice(-8)}</small>
                    </li>
                  ))}
                </ul>
                {!comments.length && !commentsBusy && <p>No comments yet.</p>}
                {session.role !== 'viewer' ? (
                  <form className="form" onSubmit={addComment}>
                    <div className="mention-targets" aria-label="Mention board members">
                      {members.filter((member) => member.id !== session.userId).map((member) => (
                        <button
                          key={member.id}
                          type="button"
                          title={member.id}
                          onClick={() => setCommentText((current) =>
                            `${current}${current && !current.endsWith(' ') ? ' ' : ''}@${member.id} `)}
                        >Mention {member.role} · {memberSuffix(member.id, members)}</button>
                      ))}
                    </div>
                    <label>
                      Comment
                      <input
                        value={commentText}
                        onChange={(event) => setCommentText(event.target.value)}
                        maxLength={maxCommentBytes}
                        required
                      />
                    </label>
                    <button type="submit" disabled={commentsBusy || status !== 'Connected' || !commentText.trim()}>
                      Add comment
                    </button>
                  </form>
                ) : <p>Viewer access is read only.</p>}
                <button type="button" disabled={commentsBusy || status !== 'Connected'} onClick={() => void refreshComments()}>
                  Refresh comments
                </button>
                {commentsError && <p className="error" aria-live="polite">{commentsError}</p>}
              </section>
            )}
            <AiPanel
              key={`${session.board}:${session.userId}`}
              board={session.board}
              userId={session.userId}
              objects={objects}
              canEdit={!!canEditObjects}
            />
            <section aria-label="Version history">
              <h2>Version history</h2>
              <p>Restoring changes the board for everyone. Offline edits may appear after reconnect.</p>
              {(session.role === 'owner' || session.role === 'editor') && (
                <form onSubmit={saveVersion} className="form">
                  <label>Version name<input value={versionName} onChange={(event) => setVersionName(event.target.value)} required /></label>
                  <button type="submit" disabled={historyBusy || status !== 'Connected' || !localReady || pending.length > 0}>Save version</button>
                </form>
              )}
              <ul className="version-list">
                {history.versions.map((version) => (
                  <li key={version.id}>
                    <span>{version.name}</span>
                    {(session.role === 'owner' || session.role === 'editor') && (
                      <div className="version-actions">
                        <button type="button" aria-label={`Restore ${version.name}`} onClick={() => void restoreVersion(version)}
                          disabled={historyBusy || status !== 'Connected' || !localReady || pending.length > 0}>Restore</button>
                        <button type="button" aria-label={`Delete ${version.name}`} onClick={() => void deleteVersion(version)}
                          disabled={historyBusy || status !== 'Connected'}>Delete</button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              {history.restores.map((restore) => (
                <p key={restore.id}>
                  <span>{restore.actor_role} restored {history.versions.find((version) => version.id === restore.version_id)?.name ?? 'a removed version'}</span>
                  {' '}<small title={restore.actor_id}>({restore.actor_id.slice(-8)})</small>
                </p>
              ))}
              <button type="button" disabled={status !== 'Connected' || historyBusy} onClick={() => void refreshHistory()}>Refresh history</button>
              {historyError && <p className="error" aria-live="polite">{historyError}</p>}
            </section>
            {canEditObjects && (
              <form onSubmit={addObject} className="form">
                <h2>Add using a form</h2>
                <label>Object type<select value={objectType} onChange={(event) => {
                  const selected = objectTypes.find((type) => type === event.target.value);
                  if (selected) setObjectType(selected);
                }}>
                  {objectTypes.map((type) => <option key={type} value={type}>{type}</option>)}
                </select></label>
                <label>New {objectType}<input value={objectText} onChange={(event) => setObjectText(event.target.value)} required /></label>
                <button type="submit" disabled={!localReady}>Add {objectType}</button>
              </form>
            )}
          </>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="connection" role="status"><span className={status === 'Connected' ? 'dot active' : 'dot'} />{status}</div>
      </aside>
      <section className="workspace" aria-label="Whiteboard">
        <header>
          <div><strong>{session ? 'Your shared canvas' : 'A little space for big ideas'}</strong><small>{session ? 'Updates appear live' : 'Connect an evaluation board to begin'}</small></div>
          {session ? (
            <div className="viewport-controls">
              <button type="button" aria-label="Undo" onClick={() => void undo()}
                disabled={!canEditObjects || !undoStack.length || !!pendingGeometry || lifecycleBusy || !!pending.length}>↶</button>
              <button type="button" aria-label="Redo" onClick={() => void redo()}
                disabled={!canEditObjects || !redoStack.length || !!pendingGeometry || lifecycleBusy || !!pending.length}>↷</button>
              {canEditObjects && <button type="button" aria-label="Delete selected object" title="Delete selected object"
                disabled={!selectedObject || !savedIds.has(selectedObject.id) || !!pending.length ||
                  !!pendingGeometry || lifecycleBusy || !!textDraft}
                onClick={() => void deleteSelected()}>Delete</button>}
              <button type="button" aria-label="Zoom out" onClick={() => zoom(0.8, { x: width / 2, y: height / 2 })}>-</button>
              <output aria-label="Zoom level">{Math.round(viewport.scale * 100)}%</output>
              <button type="button" aria-label="Zoom in" onClick={() => zoom(1.25, { x: width / 2, y: height / 2 })}>+</button>
            </div>
          ) : <span className="badge">EARLY PREVIEW</span>}
        </header>
        {session ? (
          <>
          {canEditObjects && (
            <div className="canvas-toolbar" role="toolbar" aria-label="Canvas tools">
              {([
                ['select', 'Select', '↖'],
                ['sticky', 'Sticky note', '▧'],
                ['rect', 'Rectangle', '▭'],
                ['ellipse', 'Ellipse', '◯'],
                ['text', 'Text', 'T'],
                ['connector', 'Arrow', '↗'],
                ['frame', 'Frame', '▣'],
              ] as const).map(([value, label, icon]) => (
                <button key={value} type="button" aria-label={label} title={label}
                  aria-pressed={tool === value} disabled={!localReady || lifecycleBusy}
                  onClick={() => { setTool(value); setConnectorStart(null); setError(''); }}>
                  <span aria-hidden="true">{icon}</span><small>{label}</small>
                </button>
              ))}
            </div>
          )}
          {canEditObjects && (
            <p className="canvas-hint" role="status">
              {tool === 'connector'
                ? connectorStart ? 'Choose the shape the arrow points to.' : 'Choose the shape the arrow starts from.'
                : tool === 'select' ? 'Double-click an object to edit its text.'
                  : 'Click the canvas to place an object.'}
            </p>
          )}
          <Stage
            width={width}
            height={height}
            x={viewport.x}
            y={viewport.y}
            scaleX={viewport.scale}
            scaleY={viewport.scale}
            draggable={!interacting && tool === 'select'}
            onMouseDown={(event) => {
              const stage = event.target.getStage();
              if (!stage || event.target !== stage) return;
              if (tool === 'select') {
                setSelectedId(null);
              } else if (tool !== 'connector' && canEditObjects) {
                const point = stage.getPointerPosition();
                if (!point) return;
                const w = tool === 'text' ? 200 : tool === 'frame' ? 400 : 200;
                const h = tool === 'text' ? 60 : tool === 'frame' ? 240 : 120;
                const id = createObject({
                  type: tool, x: (point.x - stage.x()) / stage.scaleX() - w / 2,
                  y: (point.y - stage.y()) / stage.scaleY() - h / 2, w, h, text: '',
                });
                if (id) { setSelectedId(id); setTool('select'); }
              }
            }}
            onMouseMove={(event) => {
              const now = performance.now();
              if (now - lastCursor.current < 50) return;
              const stage = event.target.getStage();
              const point = stage?.getPointerPosition();
              if (!stage || !point) return;
              lastCursor.current = now;
              sendPresence({
                type: 'cursor',
                x: (point.x - stage.x()) / stage.scaleX(),
                y: (point.y - stage.y()) / stage.scaleY(),
              });
            }}
            onMouseLeave={() => sendPresence({ type: 'leave' })}
            onDragEnd={(event) => setViewport((current) => ({
              ...current, x: event.target.x(), y: event.target.y(),
            }))}
            onWheel={(event) => {
              event.evt.preventDefault();
              const point = event.target.getStage()?.getPointerPosition();
              if (point) zoom(event.evt.deltaY < 0 ? 1.1 : 1 / 1.1, point);
            }}
          >
            <Layer>
              {canvasObjects.map((object) => {
                const confirmed = savedIds.has(object.id) &&
                  !pending.some((change) => change.kind === 'create' && change.id === object.id);
                return (
                  <BoardShape
                    key={object.id}
                    object={object}
                    objects={objectsById}
                    geometry={{ ...object, ...(pendingGeometry?.id === object.id ? pendingGeometry.patch : {}) }}
                    selected={tool === 'connector' ? connectorStart === object.id : selectedId === object.id}
                    editable={!!canEditObjects && confirmed && tool === 'select' && !lifecycleBusy}
                    connecting={tool === 'connector' && !!canEditObjects}
                    onSelect={() => { if (tool === 'select') setSelectedId(object.id); }}
                    onConnectionStart={() => startConnection(object)}
                    onConnectionEnd={() => finishConnection(object)}
                    onEditText={() => {
                      if (tool !== 'select' || !canEditObjects) return;
                      if (textDraft) { setError('Save or cancel the current text edit first.'); return; }
                      if (!confirmed) { setError('Wait for this object to finish syncing before editing text.'); return; }
                      setSelectedId(object.id);
                      setTextDraft({ id: object.id, text: object.text, base: object.text });
                    }}
                    onInteractionStart={() => setInteracting(true)}
                    onInteractionMove={setDragPreview}
                    onInteractionEnd={(change) => void commitGeometry(change)}
                  />
                );
              })}
            </Layer>
          </Stage>
          {textDraft && editingObject && (
            <form className="canvas-editor" aria-label="Edit canvas text"
              style={{
                left: viewport.x + (editingLine ? editingLine.labelX : editingObject.x) * viewport.scale,
                top: 76 + viewport.y + (editingLine ? editingLine.labelY : editingObject.y) * viewport.scale,
              }}
              onSubmit={(event) => {
                event.preventDefault();
                const draft = textDraft;
                if (draft.text === draft.base) { setTextDraft(null); return; }
                void commitObjectPatch(draft.id, { text: draft.text }, undefined, true, draft.base)
                  .then((saved) => { if (saved) setTextDraft((current) => current === draft ? null : current); });
              }}>
              <textarea aria-label="Canvas object text" autoFocus value={textDraft.text}
                onChange={(event) => setTextDraft({ ...textDraft, text: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') { event.preventDefault(); setTextDraft(null); }
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }} />
              <div><button type="submit" disabled={!!pendingGeometry}>Save</button>
                <button type="button" onClick={() => setTextDraft(null)}>Cancel</button></div>
            </form>
          )}
          {textDraft && !editingObject && <p className="canvas-draft-warning" role="alert">
            This object is no longer available. Your text draft is: {textDraft.text}
            <button type="button" onClick={() => setTextDraft(null)}>Dismiss</button>
          </p>}
          </>
        ) : <div className="empty"><div className="empty-icon">✦</div><h2>Make room to think.</h2><p>Your board will appear here once connected.</p></div>}
        {Object.entries(cursors).map(([id, cursor]) => (
          <div
            key={id}
            className="remote-cursor"
            role="img"
            aria-label={`${cursor.name} cursor`}
            style={{ left: viewport.x + cursor.x * viewport.scale, top: 76 + viewport.y + cursor.y * viewport.scale }}
          >&gt; <span>{cursor.name}</span></div>
        ))}
      </section>
    </main>
  );
}
