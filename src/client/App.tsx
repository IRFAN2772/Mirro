import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowUpRight, Bell, Box, Boxes, Check, ChevronRight, CircleHelp, Database, Download, Frame, Hand, KeyRound, Layers, List, Maximize,
  MessageSquare, Minus, MousePointer2, PanelLeftClose, Plus, Redo2, Send, Share2, Sparkles, StickyNote,
  Trash2, Type, Undo2, X,
} from 'lucide-react';
import type Konva from 'konva';
import { Arrow, Ellipse, Group, Layer, Path, Rect, Stage, Text, Transformer } from 'react-konva';
import * as Y from 'yjs';
import {
  architectureKinds, connectorPoints, isBoardComment, isBoardMember, isBoardNotification, maxCommentBytes,
  maxContentRequestBytes, objectTypes, readObjects, versionLimitError,
  type BoardComment, type BoardMember, type BoardNotification, type BoardObject, type ObjectInput,
} from '../shared/board';
import AiPanel from './AiPanel';
import { IdentityPanel } from './IdentityPanel';
import { SharePanel } from './SharePanel';
import { boardFont, stickyLineHeight, stickyPadding, stickySize } from './board-text';
import type { BoardExportFormat } from './board-export';
import { openBoardCache } from './board-cache';
import { readPending, removePending, savePending, type PendingGeometry, type PendingObject } from './pending';
import { pendingCommentPrefix, readPendingComments, removePendingComment, savePendingComment, type PendingComment } from './pending-comments';
import type { Role } from '../shared/identity';
import { arrowLayout, objectsInViewport } from './viewport';

type Session = { board: string; role: Role; userId: string; name?: string };
type Cursor = { name: Role; x: number; y: number };
type Version = { id: string; name: string; created_at: number };
type Restore = { id: string; version_id: string; actor_id: string; actor_role: Role; created_at: number };
type History = { versions: Version[]; restores: Restore[] };
type Geometry = Pick<BoardObject, 'id' | 'x' | 'y' | 'w' | 'h'>;
type ObjectPatch =
  Partial<Pick<BoardObject, 'type' | 'x' | 'y' | 'w' | 'h' | 'text'>> &
  { architectureKind?: BoardObject['architectureKind'] | null; startId?: string | null; endId?: string | null; frameId?: string | null };
type GeometryChange = { id: string; patch: PendingGeometry };
type ObjectChange = { id: string; patch: ObjectPatch };
type UndoEntry =
  | { kind: 'patch'; id: string; before: ObjectPatch; after: ObjectPatch }
  | { kind: 'lifecycle'; action: 'create' | 'delete'; object: BoardObject; operationId?: string };
type Tool = 'select' | 'pan' | 'database' | BoardObject['type'];
type Drawer = 'comments' | 'outline' | 'ai' | 'history' | 'notifications';
type TextDraft = { id: string; text: string; base: string };

const canvasTools = [
  ['select', 'Select', MousePointer2], ['pan', 'Pan', Hand], ['rect', 'Service', Box],
  ['database', 'Database', Database], ['text', 'Text', Type], ['sticky', 'Note', StickyNote],
  ['connector', 'Connect', ArrowUpRight], ['frame', 'Frame', Frame],
] as const;
const boardTemplates = {
  retro: ['What went well', 'What could improve', 'Actions to take'],
  journey: ['Discover', 'Get started', 'Reach the goal', 'Follow up'],
};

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

async function fetchComments(session: Session, signal: AbortSignal): Promise<BoardComment[]> {
  const response = await fetch(`/api/boards/${session.board}/comments`, {
    headers: { 'x-mirro-identity': session.userId },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || !('comments' in value) ||
    !Array.isArray(value.comments) || !value.comments.every(isBoardComment)) {
    throw new Error('Invalid board comments');
  }
  return value.comments;
}

function mergeComments(current: BoardComment[], incoming: BoardComment[]) {
  const byId = new Map(current.map((comment) => [comment.id, comment]));
  for (const comment of incoming) byId.set(comment.id, comment);
  if (byId.size === current.length) return current;
  return [...byId.values()].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
}

function keepReadNotifications(current: BoardNotification[], incoming: BoardNotification[]) {
  const read = new Map(current.filter((item) => item.read_at !== undefined).map((item) => [item.id, item.read_at]));
  return incoming.map((item) => item.read_at === undefined && read.has(item.id)
    ? { ...item, read_at: read.get(item.id) } : item);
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
  if (!pending.length) return objects;
  const visible = [...objects];
  const detached = new Map<string, string>();
  for (const change of pending) {
    if (change.kind === 'create') {
      if (!visible.some((object) => object.id === change.id)) {
        visible.push({ id: change.id, ...change.input });
      }
    } else if (change.kind === 'delete') {
      const index = visible.findIndex((object) => object.id === change.objectId);
      if (index !== -1) {
        const byId = new Map(visible.map((object) => [object.id, object]));
        for (let position = 0; position < visible.length; position++) {
          const other = visible[position];
          if (other.id === change.objectId) continue;
          const updated = { ...other };
          if (other.type === 'connector' &&
            (other.startId === change.objectId || other.endId === change.objectId)) {
            const [x1, y1, x2, y2] = connectorPoints(other, byId);
            if (other.startId === change.objectId) {
              delete updated.startId;
              updated.startPoint = { x: x1, y: y1 };
              detached.set(`${other.id}:startId`, change.operationId);
            }
            if (other.endId === change.objectId) {
              delete updated.endId;
              updated.endPoint = { x: x2, y: y2 };
              detached.set(`${other.id}:endId`, change.operationId);
            }
          }
          if (other.frameId === change.objectId) {
            delete updated.frameId;
            detached.set(`${other.id}:frameId`, change.operationId);
          }
          visible[position] = updated;
        }
        visible.splice(index, 1);
      }
    } else if (change.kind === 'restore') {
      if (!visible.some((object) => object.id === change.objectId)) visible.push(change.object);
      for (let position = 0; position < visible.length; position++) {
        const other = visible[position];
        const updated = { ...other };
        for (const field of ['startId', 'endId', 'frameId'] as const) {
          const marker = `${other.id}:${field}`;
          if (detached.get(marker) !== change.operationId || updated[field] ||
            (field === 'frameId' ? change.object.type !== 'frame' : other.type !== 'connector')) continue;
          updated[field] = change.objectId;
          if (field === 'startId') delete updated.startPoint;
          if (field === 'endId') delete updated.endPoint;
          detached.delete(marker);
        }
        visible[position] = updated;
      }
    } else {
      const index = visible.findIndex((object) => object.id === change.objectId);
      if (index !== -1) visible[index] = change.kind === 'text'
        ? { ...visible[index], text: change.input.text }
        : { ...visible[index], ...change.input };
    }
  }
  return visible;
}

function canQueueOfflineUndo(entry: UndoEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.kind === 'lifecycle') return true;
  const fields = Object.keys(entry.before);
  return fields.length > 0 && (fields.every((field) => ['x', 'y', 'w', 'h'].includes(field)) ||
    (fields.length === 1 && fields[0] === 'text'));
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

const outlineBatchSize = 100;

function BoardOutline({ objects, selectedId, onSelect }: {
  objects: BoardObject[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const [limit, setLimit] = useState(outlineBatchSize);
  return <>
    <h2>Board objects <span>{objects.length}</span></h2>
    <ul className="object-list">
      {objects.slice(0, limit).map((object) => (
        <li key={object.id}>
          <button
            type="button"
            className={selectedId === object.id ? 'object-item selected' : 'object-item'}
            aria-label={`Select ${object.text || `Untitled ${object.type}`}`}
            onClick={() => onSelect(object.id)}
          >{object.text || `Untitled ${object.type}`}</button>
        </li>
      ))}
    </ul>
    {objects.length > limit && (
      <button type="button" onClick={() => setLimit((current) => current + outlineBatchSize)}>Show more objects</button>
    )}
  </>;
}

function BoardShape({
  object, objects, geometry, selected, editable, connecting, bend, onSelect, onEditText,
  onConnectionStart, onConnectionEnd, onInteractionStart, onInteractionMove, onInteractionEnd,
}: {
  object: BoardObject;
  objects: Map<string, BoardObject>;
  geometry?: Geometry;
  selected: boolean;
  editable: boolean;
  connecting: boolean;
  bend: number;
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
  const kind = object.architectureKind;
  const card = type === 'rect' && kind;
  const database = kind === 'database';
  const cardIcon = database
    ? 'M20 5a8 3 0 1 0-16 0a8 3 0 1 0 16 0M4 5v14a8 3 0 0 0 16 0V5M4 12a8 3 0 0 0 16 0'
    : kind === 'client' ? 'M2 3h20v14H2zM8 21h8m-4-4v4'
      : kind === 'queue' ? 'M4 4h16v4H4zM4 10h16v4H4zM4 16h16v4H4z'
        : kind === 'gateway' ? 'M7 3a2 2 0 1 0 0 4a2 2 0 1 0 0-4M7 7v12m0 0a2 2 0 1 0 0 4a2 2 0 1 0 0-4M7 15c0-4 10-3 10-8m0 0a2 2 0 1 0 0-4a2 2 0 1 0 0 4'
          : 'm18 6 6 6-6 6M6 6l-6 6 6 6m8-14-4 16';
  const [x1, y1, x2, y2] = connectorPoints({ ...object, x, y, w, h }, objects);
  const line = arrowLayout([x1 - x, y1 - y, x2 - x, y2 - y], bend);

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
        {card ? (
          <>
            <Rect width={w} height={h} cornerRadius={kind === 'queue' ? 20 : 8}
              fill={database ? '#edf8ee' : kind === 'queue' ? '#f8f3ed' : '#f9fafa'}
              stroke={selected ? '#2456d5' : database ? '#648471' : kind === 'queue' ? '#a77a43' : '#526079'}
              strokeWidth={selected ? 2 : 1.5} dash={kind === 'gateway' ? [5, 4] : undefined}
              shadowColor="#d5dfed" shadowOffset={{ x: 2, y: 3 }} />
            {w >= 74 && h >= 40 && <>
              <Rect x={8} y={(h - 34) / 2} width={33} height={34} cornerRadius={5}
                fill={database ? '#e1f0e4' : kind === 'queue' ? '#f2e8d8' : '#eaf0f9'} listening={false} />
              <Path x={14} y={(h - 22) / 2} scaleX={0.9} scaleY={0.9} data={cardIcon}
                stroke={database ? '#486952' : '#35558a'} strokeWidth={1.8}
                lineCap="round" lineJoin="round" listening={false} />
            </>}
            <Text x={w >= 74 && h >= 40 ? 49 : 5} y={Math.max(2, h / 2 - 14)}
              width={Math.max(1, w - (w >= 74 && h >= 40 ? 55 : 10))} height={Math.min(26, h)}
              text={text || 'Untitled'} fill="#172438" fontSize={12} fontStyle="bold" ellipsis />
            {w >= 74 && h >= 40 && <Text x={49} y={h / 2 + 3} text={kind[0].toUpperCase() + kind.slice(1)}
              width={w - 55} fontSize={11} fill="#58677c" listening={false} />}
          </>
        ) : type === 'ellipse' ? (
          <Ellipse x={w / 2} y={h / 2} radiusX={w / 2} radiusY={h / 2} fill="#e1e8ff"
            stroke={selected && connecting ? '#5148d7' : '#6472b5'} strokeWidth={selected && connecting ? 3 : 1} />
        ) : type === 'connector' ? (
          <Arrow points={line.points} bezier stroke="#64748b" fill="#64748b" strokeWidth={1.5}
            pointerLength={8} pointerWidth={7} hitStrokeWidth={12} />
        ) : type !== 'text' ? (
          <Rect width={w} height={h}
            fill={type === 'sticky' ? '#fff1aa' : '#f0f3ff'} opacity={type === 'frame' ? 0.12 : 1}
            stroke={selected && connecting ? '#5148d7' : '#a8aed0'} strokeWidth={selected && connecting ? 3 : 1}
            dash={type === 'frame' ? [6, 4] : undefined} cornerRadius={4} />
        ) : <Rect width={w} height={h} fill="rgba(0,0,0,0.001)"
          stroke={selected && connecting ? '#5148d7' : undefined} />}
        {type === 'frame' && <Rect width={w} height={28} fill="#dfe4ff" />}
        {!card && <Text
          x={type === 'connector' ? line.labelX : stickyPadding}
          y={type === 'connector' ? line.labelY : stickyPadding}
          width={type === 'connector' ? 120 : Math.max(w - 2 * stickyPadding, 1)}
          height={type === 'sticky' ? Math.max(0, h - 2 * stickyPadding) : undefined}
          lineHeight={type === 'sticky' ? stickyLineHeight : 1}
          ellipsis={type === 'sticky'}
          text={text} fontSize={type === 'connector' ? 11 : 15} fill="#172438"
          align={type === 'connector' ? 'center' : 'left'}
          fontFamily={type === 'connector' ? 'monospace' : boardFont}
        />}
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
  const [evaluationAvailable, setEvaluationAvailable] = useState(false);
  const [evaluationVoiceAvailable, setEvaluationVoiceAvailable] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [objects, setObjects] = useState<BoardObject[]>([]);
  const [pendingGeometry, setPendingGeometry] = useState<ObjectChange | null>(null);
  const [dragPreview, setDragPreview] = useState<GeometryChange | null>(null);
  const [cursors, setCursors] = useState<Record<string, Cursor>>({});
  const [pending, setPending] = useState<PendingObject[]>([]);
  const [history, setHistory] = useState<History>({ versions: [], restores: [] });
  const [historyRevision, setHistoryRevision] = useState(0);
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
  const [commentLoadError, setCommentLoadError] = useState('');
  const [commentRefresh, setCommentRefresh] = useState(0);
  const [pendingComments, setPendingComments] = useState<PendingComment[]>([]);
  const [commentRevision, refreshCommentQueue] = useState(0);
  const [failedComment, setFailedComment] = useState<string | null>(null);
  const [members, setMembers] = useState<BoardMember[]>([]);
  const [notifications, setNotifications] = useState<BoardNotification[]>([]);
  const [notificationsError, setNotificationsError] = useState('');
  const [interacting, setInteracting] = useState(false);
  const [size, setSize] = useState({ width: 1, height: 1 });
  const [sidebar, setSidebar] = useState(true);
  const [drawer, setDrawer] = useState<Drawer | null>('comments');
  const [dialog, setDialog] = useState<'share' | 'help' | 'members' | 'evaluation' | 'export' | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [accountTrigger, setAccountTrigger] = useState<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const canvasRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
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
    const controller = new AbortController();
    void fetch('/api/eval/status', { signal: controller.signal }).then((response) => {
      if (response.status === 204) {
        setEvaluationAvailable(true);
        setEvaluationVoiceAvailable(response.headers.get('x-mirro-eval-voice') === 'true');
      }
      else if (response.status !== 404) throw new Error(`HTTP ${response.status}`);
    }).catch((cause) => {
      if (!controller.signal.aborted) console.error('Unable to check evaluation access', cause);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const selected = applyPendingObjects(objects, pending).find((object) => object.id === selectedId);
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
  }, [objects, pending, selectedId]);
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
      setSession({ board: value.board, userId: value.userId, role: value.role,
        name: 'name' in value && typeof value.name === 'string' ? value.name : undefined });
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
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(([{ contentRect }]) => {
      setSize({ width: contentRect.width, height: contentRect.height });
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (dialog && !dialogRef.current?.open) dialogRef.current?.showModal();
  }, [dialog]);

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
            if (!value || typeof value !== 'object' || !('type' in value)) throw new Error('Invalid presence');
            if (value.type === 'history-changed') {
              setHistoryRevision((current) => current + 1);
              return;
            }
            if (!('id' in value) || typeof value.id !== 'string') throw new Error('Invalid presence');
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
    const blockedTargets = new Set<string>();
    const item = pending.find((change) => {
      const target = change.kind === 'create' ? change.id : change.objectId;
      if (rejectedPending.current.has(change.id)) {
        blockedTargets.add(target);
        return false;
      }
      return !change.sent && !blockedTargets.has(target);
    });
    if (!item) return;
    let active = true;
    let retry: number | undefined;
    const controller = new AbortController();
    const send = async () => {
      try {
        const path = item.kind === 'create'
          ? `/api/boards/${session.board}/objects`
          : `/api/boards/${session.board}/objects/${item.objectId}${item.kind === 'restore' ? '/restore' : ''}`;
        const response = await fetch(path, {
          method: item.kind === 'create' || item.kind === 'restore' ? 'POST'
            : item.kind === 'delete' ? 'DELETE' : 'PATCH',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': item.id,
            'x-mirro-identity': session.userId,
            'x-mirro-recover': 'true',
            ...(item.kind === 'edit' && item.expected
              ? { 'x-mirro-expected': JSON.stringify(item.expected) } : {}),
          },
          body: JSON.stringify(item.kind === 'delete'
            ? { operationId: item.operationId, expected: item.object }
            : item.kind === 'restore' ? { operationId: item.operationId } : item.input),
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
        if (response.status === 400 || response.status === 404 || response.status === 409) {
          if (!active) return;
          const conflict = response.status === 409
            ? await response.clone().json().catch(() => null) as { code?: unknown } | null
            : null;
          const textConflict = item.kind === 'text' && response.status === 409
            ? await response.clone().text() : '';
          const message = item.kind !== 'create' && conflict?.code === 'edit_target_unavailable'
            ? 'A saved edit conflicts with the restored board because its object no longer exists. It remains on this device.'
            : textConflict === 'Conflicting text edit'
              ? 'A saved text edit overlaps another editor’s change. It remains on this device and was not applied.'
              : item.kind === 'delete' || item.kind === 'restore'
                ? 'A saved object action conflicts with the board. It remains on this device and was not applied.'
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
          if (item.kind === 'edit') setObjects((current) => current.map((object) =>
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
      if (controller.signal.aborted) return;
      setHistory(value);
      setHistoryError('');
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      console.error('Unable to load version history', cause);
      setHistoryError('Unable to load version history.');
    });
    return () => controller.abort();
  }, [session, status, historyRevision]);

  function openAccountBoard(boardId: string, role: Role, userId: string, name?: string) {
    if (session?.board === boardId && session.userId === userId) return;
    if (session && !closeBoard()) return;
    const next = { board: boardId, role, userId, name };
    setSession(next);
    if (window.matchMedia('(max-width: 720px)').matches) setDrawer(null);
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
        setNotifications((current) => keepReadNotifications(current, nextNotifications));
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

  useEffect(() => { setCommentText(''); }, [session, selectedConfirmedId]);
  useEffect(() => {
    if (!session) return;
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(pendingCommentPrefix(session))) {
        refreshCommentQueue((current) => current + 1);
      }
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [session]);

  useEffect(() => {
    if (!session || session.role === 'viewer') return;
    const controller = new AbortController();
    const { signal } = controller;
    let sending: PendingComment | undefined;
    setFailedComment(null);
    setCommentsBusy(false);
    void (async () => {
      const queue = readPendingComments(session);
      setPendingComments(queue);
      if (status !== 'Connected') return;
      setCommentsError('');
      if (!queue.length) return;
      setCommentsBusy(true);
      for (const item of queue) {
        sending = item;
        const response = await fetch(`/api/boards/${session.board}/objects/${item.objectId}/comments`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-mirro-identity': session.userId },
          body: JSON.stringify({ id: item.id, text: item.text }),
          signal,
        });
        if (signal.aborted) return;
        if (!response.ok) {
          const detail = await response.text();
          throw new Error(response.status < 500 || response.status === 507
            ? detail || `HTTP ${response.status}` : `HTTP ${response.status}`);
        }
        const value: unknown = await response.json();
        if (signal.aborted) return;
        if (!isBoardComment(value) || value.id !== item.id || value.object_id !== item.objectId ||
          value.author_id !== session.userId) throw new Error('Invalid comment acknowledgement');
        removePendingComment(session, item.id);
        setPendingComments((current) => current.filter(({ id }) => id !== item.id));
        setComments((current) => mergeComments(current, [value]));
      }
    })().catch((cause: unknown) => {
      if (signal.aborted) return;
      console.error('Unable to sync locally saved comments', cause);
      setFailedComment(sending?.id ?? null);
      setCommentsError(sending
        ? `Comment not confirmed. Still saved on this device. ${cause instanceof Error ? cause.message : ''}`
        : 'Unable to read locally saved comments. They have not been deleted.');
    }).finally(() => {
      if (!signal.aborted) setCommentsBusy(false);
    });
    return () => controller.abort();
  }, [session, status, commentRevision]);

  useEffect(() => {
    if (!session || status !== 'Connected') return;
    const controller = new AbortController();
    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const value = await fetchComments(session, controller.signal);
        if (controller.signal.aborted) return;
        setComments((current) => mergeComments(current, value));
        setCommentLoadError('');
      } catch (cause) {
        if (controller.signal.aborted) return;
        console.error('Unable to load board comments', cause);
        setCommentLoadError('Unable to load comments. Refresh comments to retry.');
      } finally {
        loading = false;
      }
    };
    void load();
    const interval = window.setInterval(() => void load(), 10_000);
    return () => { controller.abort(); window.clearInterval(interval); };
  }, [session, status, commentRefresh]);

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
      setDialog(null);
      if (window.matchMedia('(max-width: 720px)').matches) setDrawer(null);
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

  function createObject(input: ObjectInput, sequence = 0): string | null {
    if (!session || !localReady || (session.role !== 'owner' && session.role !== 'editor')) return null;
    setError('');
    try {
      const item: PendingObject = {
        kind: 'create',
        id: crypto.randomUUID(),
        input,
        sent: false,
        createdAt: Math.max(Date.now(), ...pending.map((change) => change.createdAt + 1)) + sequence,
      };
      if (new TextEncoder().encode(JSON.stringify(item.input)).byteLength > maxContentRequestBytes) {
        setError('This object exceeds the 256 KiB limit. Your text remains in the input.');
        return null;
      }
      savePending(session, item);
      if (status === 'Offline') {
        setUndoStack((stack) => [...stack.slice(-49), {
          kind: 'lifecycle', action: 'create', object: { id: item.id, ...item.input },
        }]);
        setRedoStack([]);
      } else localCreations.current.add(item.id);
      setPending((current) => [...current, item]);
      return item.id;
    } catch (cause) {
      console.error('Unable to save a local change', cause);
      setError('Unable to save this change locally. Your text remains in the input.');
      return null;
    }
  }

  function addApiExample() {
    const nodes = [['Browser', 'client'], ['API', 'service'], ['Database', 'database']] as const;
    const startX = 78;
    const y = 180;
    const ids: string[] = [];
    for (const [index, [text, architectureKind]] of nodes.entries()) {
      const id = createObject({ type: 'rect', x: startX + index * 262, y, w: 140, h: 76, text, architectureKind }, index);
      if (!id) return;
      ids.push(id);
    }
    for (const [index, text] of ['HTTPS', 'SQL'].entries()) {
      if (!createObject({
        type: 'connector', x: startX + index * 262 + 140, y: y + 38, w: 122, h: 1, text,
        startId: ids[index], endId: ids[index + 1],
      }, nodes.length + index)) return;
    }
    fitBounds(startX, y, startX + 664, y + 76);
  }

  function addTemplate(template: keyof typeof boardTemplates) {
    const columns = boardTemplates[template];
    for (const [index, text] of columns.entries()) {
      const x = 80 + index * 330;
      const frameId = createObject({ type: 'frame', x, y: 160, w: 300, h: 240, text }, index * 2);
      if (!frameId || !createObject({
        type: 'sticky', x: x + 24, y: 216, w: 200, h: 120, text: '', frameId,
      }, index * 2 + 1)) return;
    }
    fitBounds(80, 160, 50 + columns.length * 330, 400);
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
    const current = applyPendingObjects(objects, pending).find((object) => object.id === id);
    if (!current) return false;
    if (!session || session.role === 'commenter' || session.role === 'viewer') return false;
    if (status !== 'Connected' || !navigator.onLine) {
      if (status === 'Offline' && localReady && typeof patch.text === 'string' &&
        Object.keys(patch).length === 1) {
        const input = { text: patch.text, text_base: editBase ?? current.text };
        if (new TextEncoder().encode(JSON.stringify(input)).byteLength > maxContentRequestBytes) {
          setError('The object update exceeds the 256 KiB server limit.');
          return false;
        }
        try {
          const item: PendingObject = {
            kind: 'text', id: crypto.randomUUID(), objectId: id, input, sent: false,
            createdAt: Math.max(Date.now(), ...pending.map((change) => change.createdAt + 1)),
          };
          savePending(session, item);
          setPending((items) => [...items, item]);
          if (textEditingId.current === id && textDraftRevision.current === draftRevision) {
            textDirty.current = false;
            textBase.current = patch.text;
          }
          if (record) {
            setUndoStack((stack) => [...stack.slice(-49), {
              kind: 'patch', id, before: { text: current.text }, after: patch,
            }]);
            setRedoStack([]);
          }
          setError('');
          return true;
        } catch (cause) {
          console.error('Unable to save object text locally', cause);
          setError('Unable to save this text change locally. Reconnect and try again.');
          return false;
        }
      }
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

  function queueOfflineGeometry(id: string, patch: ObjectPatch, expected: ObjectPatch): boolean {
    if (!session || !localReady) return false;
    const input: PendingGeometry = {};
    const base: PendingGeometry = {};
    for (const field of ['x', 'y', 'w', 'h'] as const) {
      if (!(field in patch)) continue;
      const value = patch[field];
      const previous = expected[field];
      if (typeof value !== 'number' || typeof previous !== 'number') {
        setError('This object change cannot be undone offline. Reconnect and try again.');
        return false;
      }
      input[field] = value;
      base[field] = previous;
    }
    try {
      const item: PendingObject = {
        kind: 'edit', id: crypto.randomUUID(), objectId: id, input, expected: base, sent: false,
        createdAt: Math.max(Date.now(), ...pending.map((change) => change.createdAt + 1)),
      };
      savePending(session, item);
      setPending((items) => [...items, item]);
      setError('');
      return true;
    } catch (cause) {
      console.error('Unable to save undo locally', cause);
      setError('Unable to save this undo locally. Reconnect and try again.');
      return false;
    }
  }

  async function setDeleted(object: BoardObject, deleted: boolean, operationId: string): Promise<boolean> {
    if (!session || lifecycleBusyRef.current || pendingGeometryRef.current) return false;
    if (status === 'Offline' && localReady) {
      try {
        const item: PendingObject = {
          kind: deleted ? 'delete' : 'restore', id: crypto.randomUUID(), objectId: object.id,
          object, operationId, sent: false,
          createdAt: Math.max(Date.now(), ...pending.map((change) => change.createdAt + 1)),
        };
        savePending(session, item);
        setPending((items) => [...items, item]);
        setError('');
        return true;
      } catch (cause) {
        console.error('Unable to save object action locally', cause);
        setError('Unable to save this object action locally. Reconnect and try again.');
        return false;
      }
    }
    if (pending.length) return false;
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
    const object = applyPendingObjects(objects, pending).find((item) => item.id === selectedId);
    if (!object || !session || (session.role !== 'owner' && session.role !== 'editor')) return;
    if (pending.length && status !== 'Offline') { setError('Wait for pending changes to sync before deleting an object.'); return; }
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
    if (status === 'Offline' && entry && !canQueueOfflineUndo(entry)) {
      setError('This object change cannot be undone offline. Reconnect and try again.');
      return;
    }
    if (!entry || (pending.length && !(status === 'Offline' && canQueueOfflineUndo(entry)))) return;
    let result: UndoEntry = entry;
    if (entry.kind === 'patch') {
      const textOnly = Object.keys(entry.before).length === 1 && typeof entry.before.text === 'string' &&
        typeof entry.after.text === 'string';
      if (status === 'Offline' && !textOnly) {
        if (!canQueueOfflineUndo(entry) || !queueOfflineGeometry(entry.id, entry.before, entry.after)) return;
      } else if (!await commitObjectPatch(entry.id, entry.before, textOnly ? undefined : entry.after, false,
        textOnly ? entry.after.text : undefined)) return;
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
    if (status === 'Offline' && entry && !canQueueOfflineUndo(entry)) {
      setError('This object change cannot be redone offline. Reconnect and try again.');
      return;
    }
    if (!entry || (pending.length && !(status === 'Offline' && canQueueOfflineUndo(entry)))) return;
    let result: UndoEntry = entry;
    if (entry.kind === 'patch') {
      const textOnly = Object.keys(entry.after).length === 1 && typeof entry.before.text === 'string' &&
        typeof entry.after.text === 'string';
      if (status === 'Offline' && !textOnly) {
        if (!canQueueOfflineUndo(entry) || !queueOfflineGeometry(entry.id, entry.after, entry.before)) return;
      } else if (!await commitObjectPatch(entry.id, entry.after, textOnly ? undefined : entry.before, false,
        textOnly ? entry.before.text : undefined)) return;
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
    if (lifecycleBusyRef.current || pendingGeometryRef.current || historyBusy) return false;
    const warnings = [
      pending.length ? 'Pending changes will remain on this device for this identity.' : '',
      pendingComments.length ? 'Queued comments will remain on this device for this identity.' : '',
      commentText.trim() ? 'The unsent comment draft will be lost.' : '',
      objectText.trim() ? 'Text in the input is not saved and will be lost.' : '',
      textDraft && textDraft.text !== textDraft.base ? 'The canvas text draft is not saved and will be lost.' : '',
      textDirty.current ? 'The selected object text is not saved and will be lost.' : '',
    ].filter(Boolean);
    if (warnings.length && !window.confirm(`${warnings.join(' ')} Close the board?`)) return false;
    try {
      sessionStorage.removeItem('mirro:active-board');
    } catch (cause) {
      console.error('Unable to close the board session', cause);
      setError('Unable to close this board session.');
      return false;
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
    setPendingComments([]);
    setFailedComment(null);
    setCommentText('');
    setCommentsBusy(false);
    setCommentsError('');
    setCommentLoadError('');
    setInteracting(false);
    setDragPreview(null);
    setTool('select');
    setConnectorStart(null);
    setTextDraft(null);
    setDrawer('comments');
    setDialog(null);
    return true;
  }

  function refreshHistory() {
    setHistoryRevision((current) => current + 1);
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
      refreshHistory();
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
      refreshHistory();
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
      refreshHistory();
    } catch (cause) {
      console.error('Unable to confirm version deletion', cause);
      setHistoryError('Could not confirm version deletion. Refresh history before retrying.');
    } finally {
      setHistoryBusy(false);
    }
  }

  function addComment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = commentText.trim();
    if (!session || session.role === 'viewer' || !selectedConfirmedId || !text || commentsBusy) return;
    if (new TextEncoder().encode(text).byteLength > maxCommentBytes) {
      setCommentsError('Comment exceeds 4 KiB. Shorten it and try again.');
      return;
    }
    setCommentsError('');
    try {
      savePendingComment(session, { id: crypto.randomUUID(), objectId: selectedConfirmedId, text });
      setCommentText('');
      refreshCommentQueue((current) => current + 1);
    } catch (cause) {
      console.error('Unable to save comment on this device', cause);
      setCommentsError('Unable to save this comment on this device. Your draft is still in the input.');
    }
  }

  async function refreshNotifications() {
    if (!session) return;
    try {
      const incoming = await fetchNotifications(session);
      setNotifications((current) => keepReadNotifications(current, incoming));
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
          setDrawer('comments');
          setSelectedId(notification.object_id);
          setCommentRefresh((current) => current + 1);
        } else {
          setError('The mentioned object is currently hidden or deleted.');
        }
      }
    } catch (cause) {
      console.error('Unable to mark notification as read', cause);
      setNotificationsError('Unable to mark the notification as read.');
    }
  }

  const savedIds = useMemo(() => new Set(objects.map((object) => object.id)), [objects]);
  const visibleObjects = useMemo(() => applyPendingObjects(objects, pending).map((object) =>
    dragPreview?.id === object.id ? { ...object, ...dragPreview.patch } : object), [objects, pending, dragPreview]);
  const objectsById = useMemo(() => new Map(visibleObjects.map((object) => [object.id, object])), [visibleObjects]);
  const commentsByObject = new Map<string, BoardComment[]>();
  for (const comment of comments) {
    const thread = commentsByObject.get(comment.object_id);
    if (thread) thread.push(comment);
    else commentsByObject.set(comment.object_id, [comment]);
  }
  const directed = useMemo(() => new Set(visibleObjects.flatMap(({ startId, endId }) =>
    startId && endId ? [`${startId}:${endId}`] : [])), [visibleObjects]);
  const connectorBend = ({ startId, endId }: BoardObject) =>
    startId && endId && directed.has(`${endId}:${startId}`) ? 24 : 0;
  const selectedObject = visibleObjects.find((object) => object.id === selectedId);
  const selectedGeometry = selectedObject;
  const canEditObjects = session?.role === 'owner' || session?.role === 'editor';
  const undoEntry = undoStack.at(-1);
  const redoEntry = redoStack.at(-1);
  const { width, height } = size;
  const evaluation = session?.userId.startsWith('token:');
  const boardName = session?.name || (session ? 'Live board' : 'Boards');
  const unread = notifications.filter((item) => item.read_at === undefined);
  const rejectedChanges = pending.filter((change) => rejectedPending.current.has(change.id));
  const layerOrder = (object: BoardObject) => object.type === 'frame' ? 0 : object.type === 'connector' ? 1 : 2;
  const canvasObjects = objectsInViewport(visibleObjects, viewport, width, height, objectsById)
    .sort((a, b) => layerOrder(a) - layerOrder(b));
  const editingObject = textDraft ? objectsById.get(textDraft.id) : undefined;
  const editingLine = editingObject?.type === 'connector'
    ? arrowLayout(connectorPoints(editingObject, objectsById), connectorBend(editingObject)) : undefined;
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
  function fitBounds(left: number, top: number, right: number, bottom: number) {
    const scale = Math.max(0.1, Math.min(1, (width - 120) / Math.max(1, right - left),
      (height - 170) / Math.max(1, bottom - top)));
    setViewport({ scale, x: (width - (left + right) * scale) / 2, y: (height - (top + bottom) * scale) / 2 });
  }
  function fitObjects(items: BoardObject[]) {
    const bounds = items.map((object) => object.type === 'connector'
      ? connectorPoints(object, objectsById)
      : [object.x, object.y, object.x + object.w, object.y + object.h]);
    const left = Math.min(...bounds.map(([x1, , x2]) => Math.min(x1, x2)));
    const right = Math.max(...bounds.map(([x1, , x2]) => Math.max(x1, x2)));
    const top = Math.min(...bounds.map(([, y1, , y2]) => Math.min(y1, y2)));
    const bottom = Math.max(...bounds.map(([, y1, , y2]) => Math.max(y1, y2)));
    fitBounds(left, top, right, bottom);
  }
  function fitBoard() {
    if (!visibleObjects.length) { setViewport({ x: 0, y: 0, scale: 1 }); return; }
    fitObjects(visibleObjects);
  }

  async function downloadBoard(format: BoardExportFormat) {
    const openedDialog = dialogRef.current;
    setExporting(true);
    setExportError('');
    try {
      const { exportBoard } = await import('./board-export');
      await exportBoard(objects, boardName, format);
      if (openedDialog?.open) openedDialog.close();
    } catch (cause) {
      setExportError(cause instanceof Error ? cause.message : 'Unable to export the board.');
    } finally {
      setExporting(false);
    }
  }

  function saveVoiceSticky(text: string) {
    if (!localReady) {
      setError('Unable to save the transcript locally. Your draft has not been discarded.');
      return false;
    }
    const { w, h } = stickySize(text);
    const id = createObject({
      type: 'sticky', text, w, h,
      x: (width / 2 - viewport.x) / viewport.scale - w / 2,
      y: (height / 2 - viewport.y) / viewport.scale - h / 2,
    });
    if (id) setSelectedId(id);
    return id !== null;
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

  const drawerTitle = {
    comments: 'Comments', outline: 'Outline', ai: 'AI facilitator',
    history: 'Version history', notifications: 'Notifications',
  };
  function toggleDrawer(panel: Drawer) {
    setDrawer((current) => current === panel ? null : panel);
    if (panel === 'comments' && drawer !== panel) setCommentRefresh((current) => current + 1);
  }
  const commentThreads = (
    <section className="comments" aria-label="Object comments">
      <ul className="comment-list">
        {[...commentsByObject].map(([id, thread]) => {
          const object = objectsById.get(id);
          const name = object ? object.text || `Untitled ${object.type}` : 'Original object unavailable';
          return <li key={id} className={selectedId === id ? 'thread focused' : 'thread'}>
            <button type="button" className="thread-head" disabled={!object} aria-pressed={selectedId === id}
              onClick={() => setSelectedId(id)}>
              <span className="comment-pin"><MessageSquare size={13} /></span>{name}<ChevronRight size={14} />
            </button>
            {thread.map((comment) => <div className="thread-content" key={comment.id}>
              <div className="author"><span className="avatar purple">{comment.author_role[0].toUpperCase()}</span>
                <strong>{comment.author_role}<small>{new Date(comment.created_at).toLocaleString()}</small></strong></div>
              <p>{comment.text}</p>
            </div>)}
          </li>;
        })}
      </ul>
      {!comments.length && !commentLoadError && <p className="muted">No comments yet.</p>}
      {session?.role === 'viewer' && <p>Viewer access is read only.</p>}
      {commentLoadError && <p className="error" role="alert">{commentLoadError}{' '}
        <button type="button" className="text-button" disabled={status !== 'Connected'}
          onClick={() => setCommentRefresh((current) => current + 1)}>Refresh comments</button>
      </p>}
    </section>
  );
  const review = session && (
    <aside className="review" hidden={!drawer} aria-label={drawer ? `${drawerTitle[drawer]} panel` : undefined}>
      {drawer && <div className="panel-title">
        <div>
          <h2>{drawerTitle[drawer]}</h2>
          {drawer === 'comments' && <p>Discussion on this board</p>}
        </div>
        <button type="button" className="icon" aria-label={`Close ${drawerTitle[drawer].toLowerCase()}`} onClick={() => setDrawer(null)}><X size={17} /></button>
      </div>}
      {drawer === 'comments' && <div className="tabs"><span className="tab-active">All comments <b>{comments.length}</b></span></div>}
      <div className="thread-list">
          {drawer === 'comments' && commentThreads}
          {drawer === 'outline' && (
            <>
              {canEditObjects && status === 'Offline' && (
                <p className="edit-warning">Move and resize changes are saved on this device until reconnect.</p>
              )}
              <BoardOutline key={session.board} objects={visibleObjects} selectedId={selectedId} onSelect={setSelectedId} />
            </>
          )}
          {drawer === 'notifications' && (
            <section className="notifications" aria-label="Notifications">
              <h2>Unread notifications <span>{unread.length}</span></h2>
              <ul className="notification-list">
                {unread.map((notification) => (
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
              {!unread.length && <p>No unread notifications.</p>}
              <button type="button" onClick={() => void refreshNotifications()}
                disabled={status !== 'Connected'}>Refresh notifications</button>
              {notificationsError && <p className="error" aria-live="polite">{notificationsError}</p>}
            </section>
          )}
            {drawer === 'outline' && selectedObject && selectedGeometry && (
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
                    <button type="submit" disabled={!localReady || !!pendingGeometry ||
                      (status !== 'Connected' && status !== 'Offline') ||
                      (status === 'Connected' && pending.length > 0)}>Save text</button>
                    {selectedObject.type === 'rect' && <label>Card type
                      <select value={selectedObject.architectureKind ?? ''} disabled={!!pendingGeometry || status !== 'Connected'}
                        onChange={(event) => void commitObjectPatch(selectedObject.id, {
                          architectureKind: architectureKinds.find((kind) => kind === event.target.value) ?? null,
                        })}>
                        <option value="">Rectangle</option>
                        {architectureKinds.map((kind) => <option key={kind} value={kind}>
                          {kind[0].toUpperCase() + kind.slice(1)}
                        </option>)}
                      </select>
                    </label>}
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
            <div className="ai-drawer" hidden={drawer !== 'ai'}>
              {evaluation && (!evaluationVoiceAvailable || !canEditObjects) && <p className="muted">
                {evaluationVoiceAvailable ? 'Voice recording requires an owner or editor token.'
                  : 'Voice recording is disabled for evaluation access. Sign in with GitHub as a board owner or editor to use voice-to-sticky.'}
              </p>}
              <AiPanel
              key={`${session.board}:${session.userId}`}
              board={session.board}
              userId={session.userId}
              objects={objects}
              canEdit={!!canEditObjects}
              waitingForEdits={status !== 'Connected' || !!pending.length || !!pendingGeometry || lifecycleBusy || unsavedText}
              onShowDiagram={(ids) => {
                const items = ids.flatMap((id) => {
                  const object = objectsById.get(id);
                  return object ? [object] : [];
                });
                if (items.length) {
                  setError('');
                  fitObjects(items);
                } else setError('No diagram objects are available yet. Wait for sync and try again.');
              }}
              voice={canEditObjects && (!evaluation || evaluationVoiceAvailable)
                ? { active: drawer === 'ai', connected: status === 'Connected', onAdd: saveVoiceSticky }
                : undefined}
            />
            </div>
            {drawer === 'history' && <section aria-label="Version history">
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
            </section>}
            {canEditObjects && drawer === 'outline' && (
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
      </div>
      {drawer === 'comments' && session.role !== 'viewer' && (
        <form className="composer" onSubmit={addComment}>
          {commentsError && <p className="error" role="alert">{commentsError}</p>}
          {pendingComments.length > 0 && <details>
            <summary>{pendingComments.length} {pendingComments.length === 1 ? 'comment' : 'comments'} saved locally</summary>
            <ul>{pendingComments.map(({ id, text }) => <li key={id}>
              <p>{text}</p>
              {id === failedComment && <>
                <button type="button" disabled={status !== 'Connected' || commentsBusy}
                  onClick={() => refreshCommentQueue((current) => current + 1)}>Retry comment</button>
                <button type="button" disabled={commentsBusy} onClick={() => {
                  try {
                    removePendingComment(session, id);
                    setCommentsError('');
                    refreshCommentQueue((current) => current + 1);
                  } catch (cause) {
                    console.error('Unable to discard locally saved comment', cause);
                    setCommentsError('Unable to discard the locally saved comment.');
                  }
                }}>Discard saved comment</button>
              </>}
            </li>)}</ul>
          </details>}
          {selectedConfirmedId && members.some((member) => member.id !== session.userId) && (
            <details className="comment-mentions"><summary>Mention someone</summary>
              <div className="mention-targets">
                {members.filter((member) => member.id !== session.userId).map((member) => (
                  <button key={member.id} type="button" className="action"
                    onClick={() => setCommentText((current) =>
                      `${current}${current && !current.endsWith(' ') ? ' ' : ''}@${member.id} `)}
                  >Mention {member.role} · {memberSuffix(member.id, members)}</button>
                ))}
              </div>
            </details>
          )}
          <div className="comment-input">
            <textarea aria-label="Comment" title={selectedObject?.text || undefined}
              placeholder={selectedConfirmedId ? 'Write a comment…' : 'Select an object to comment'}
              value={commentText} disabled={!selectedConfirmedId}
              onChange={(event) => setCommentText(event.target.value)} maxLength={maxCommentBytes} required />
            <button type="submit" className="primary" aria-label={status === 'Connected' ? 'Send comment' : 'Queue comment'}
              title={status === 'Connected' ? 'Send comment' : 'Queue comment until connected'}
              disabled={!selectedConfirmedId || commentsBusy || !commentText.trim()}><Send size={15} /></button>
          </div>
        </form>
      )}
    </aside>
  );

  return (
    <main className="ab mirro">
      <header className="global">
        <div className="brand"><span><Layers size={19} /></span>Architecture Board</div>
        <div className="global-actions">
          <span className="prototype">PROTOTYPE</span>
          {session && <button type="button" className="icon" aria-label="Notifications" title="Notifications"
            onClick={() => toggleDrawer('notifications')}><Bell size={17} />{unread.length > 0 && <b>{unread.length}</b>}</button>}
          <div ref={setAccountTrigger} />
        </div>
      </header>
      <div className="workspace">
        <aside className="sidebar" hidden={!sidebar}>
          <IdentityPanel activeBoard={session?.board} activeRole={session?.role} onOpen={openAccountBoard}
            onSignOut={closeBoard} accountTrigger={accountTrigger} footer={<>
              {session && <>
                <button type="button" onClick={() => setDialog('members')}><Boxes size={16} /> Workspace members</button>
                <button type="button" onClick={closeBoard}
                  disabled={historyBusy || !!pendingGeometry || lifecycleBusy}><X size={16} /> Close board</button>
              </>}
              {!session && evaluationAvailable && <button type="button" onClick={() => {
                setError(''); setDialog('evaluation');
              }}><KeyRound size={16} /> Evaluation access</button>}
              <button type="button" onClick={() => setDialog('help')}><CircleHelp size={16} /> Help &amp; shortcuts</button>
            </>} />
        </aside>
      <section className="editor" aria-label="Whiteboard">
        <header className="editor-top">
          <button type="button" className="icon" aria-label={sidebar ? 'Collapse sidebar' : 'Expand sidebar'}
            onClick={() => setSidebar(!sidebar)}><PanelLeftClose size={17} /></button>
          <div className="crumb"><span>Boards</span><ChevronRight size={13} /><strong>{boardName}</strong></div>
          {session ? (
            <div className="editor-actions">
              <span className="status">{canEditObjects && status === 'Connected' && localReady && !pending.length &&
                !unsavedText && !pendingGeometry && !lifecycleBusy ? <><Check size={14} /> Saved</> : `${session.role} access`}</span>
              <button type="button" className={drawer === 'comments' ? 'action on' : 'action'}
                aria-pressed={drawer === 'comments'} onClick={() => toggleDrawer('comments')}>
                <MessageSquare size={16} /> <span>Comments</span>{comments.length > 0 && <b>{comments.length}</b>}
              </button>
              <button type="button" className={drawer === 'ai' ? 'icon chosen' : 'icon'} aria-label="AI facilitator"
                title="AI facilitator" aria-pressed={drawer === 'ai'} onClick={() => toggleDrawer('ai')}><Sparkles size={16} /></button>
              <button type="button" className="icon" aria-label="Export board" title="Export board" disabled={!objects.length}
                onClick={() => { setExportError(''); setDialog('export'); }}><Download size={16} /></button>
              {session.role === 'owner' && <button type="button" className="primary" onClick={() => setDialog('share')}>
                <Share2 size={15} /> Share
              </button>}
            </div>
          ) : null}
        </header>
        <div className="body">
        <div className="canvas" ref={canvasRef}>
        {session ? (
          <>
          <div className="canvas-caption">
            <span>01 / SYSTEM ARCHITECTURE</span>
            <h1>{boardName}</h1>
            <p>{tool === 'connector'
              ? connectorStart ? 'Choose the shape the arrow points to.' : 'Choose the shape the arrow starts from.'
              : tool === 'select' || tool === 'pan' ? 'Architecture diagram' : 'Click the canvas to place an object.'}</p>
          </div>
          {canEditObjects && (
            <div className="rail" role="toolbar" aria-label="Canvas tools">
              {canvasTools.map(([value, label, Icon]) => (
                <button key={value} type="button" aria-label={label} title={label}
                  className={tool === value ? 'chosen' : ''}
                  aria-pressed={tool === value} disabled={!localReady || lifecycleBusy}
                  onClick={() => { setTool(value); setConnectorStart(null); setError(''); }}>
                  <Icon size={18} />
                </button>
              ))}
              <hr />
              <button type="button" aria-label="Undo" title="Undo" onClick={() => void undo()}
                disabled={!undoStack.length || !!pendingGeometry || lifecycleBusy ||
                  (status === 'Offline' && !canQueueOfflineUndo(undoEntry)) ||
                  (!!pending.length && !(status === 'Offline' && canQueueOfflineUndo(undoEntry)))}><Undo2 size={17} /></button>
              <button type="button" aria-label="Redo" title="Redo" onClick={() => void redo()}
                disabled={!redoStack.length || !!pendingGeometry || lifecycleBusy ||
                  (status === 'Offline' && !canQueueOfflineUndo(redoEntry)) ||
                  (!!pending.length && !(status === 'Offline' && canQueueOfflineUndo(redoEntry)))}><Redo2 size={17} /></button>
              {selectedObject && <button type="button" aria-label="Delete selected object" title="Delete selected object"
                disabled={!savedIds.has(selectedObject.id) || (!!pending.length && status !== 'Offline') ||
                  !!pendingGeometry || lifecycleBusy || !!textDraft}
                onClick={() => void deleteSelected()}><Trash2 size={17} /></button>}
            </div>
          )}
          <Stage
            width={width}
            height={height}
            x={viewport.x}
            y={viewport.y}
            scaleX={viewport.scale}
            scaleY={viewport.scale}
            draggable={!interacting && (tool === 'select' || tool === 'pan')}
            onPointerDown={(event) => {
              const stage = event.target.getStage();
              if (!stage || event.target !== stage) return;
              if (tool === 'select') {
                setSelectedId(null);
              } else if (tool !== 'connector' && tool !== 'pan' && canEditObjects) {
                const point = stage.getPointerPosition();
                if (!point) return;
                const architectureKind = tool === 'database' ? 'database' : tool === 'rect' ? 'service' : undefined;
                const w = architectureKind ? 140 : tool === 'frame' ? 400 : 200;
                const h = architectureKind ? 76 : tool === 'text' ? 60 : tool === 'frame' ? 240 : 120;
                const id = createObject({
                  type: tool === 'database' ? 'rect' : tool,
                  x: (point.x - stage.x()) / stage.scaleX() - w / 2,
                  y: (point.y - stage.y()) / stage.scaleY() - h / 2, w, h, text: '', architectureKind,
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
            onDragMove={(event) => {
              if (event.target !== event.target.getStage()) return;
              const { x, y } = event.target.position();
              setViewport((current) => ({ ...current, x, y }));
            }}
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
                    bend={connectorBend(object)}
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
          {canvasObjects.map((object) => {
            const count = commentsByObject.get(object.id)?.length;
            if (!count) return null;
            const line = object.type === 'connector'
              ? arrowLayout(connectorPoints(object, objectsById), connectorBend(object)) : null;
            return <button type="button" key={object.id} className={`comment-pin canvas-pin${selectedId === object.id ? ' focused' : ''}`}
              aria-label={`View ${count} ${count === 1 ? 'comment' : 'comments'} on ${object.text || `Untitled ${object.type}`}`}
              style={{ left: viewport.x + (line ? line.labelX + 60 : object.x + object.w) * viewport.scale,
                top: viewport.y + (line ? line.labelY : object.y) * viewport.scale }}
              onClick={() => { setSelectedId(object.id); setDrawer('comments'); }}>
              <MessageSquare size={13} />
            </button>;
          })}
          {textDraft && editingObject && (
            <form className="canvas-editor" aria-label="Edit canvas text"
              style={{
                left: viewport.x + (editingLine ? editingLine.labelX : editingObject.x) * viewport.scale,
                top: viewport.y + (editingLine ? editingLine.labelY : editingObject.y) * viewport.scale,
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
          {!visibleObjects.length && tool === 'select' && <div className="empty">
            <Frame size={27} />
            <h2>Start with a shape</h2>
            <p>Map out how your system fits together.</p>
            {canEditObjects && <div className="row">
              <button className="primary" type="button" disabled={!localReady}
                onClick={() => setTool('rect')}>Add a shape</button>
              <button className="action" type="button" disabled={!localReady} onClick={addApiExample}>Use API example</button>
              <button className="action" type="button" disabled={!localReady} onClick={() => addTemplate('retro')}>Use retro template</button>
              <button className="action" type="button" disabled={!localReady} onClick={() => addTemplate('journey')}>Use user journey template</button>
            </div>}
          </div>}
          <div className="legend-mini"><span><i /> Sync request</span></div>
          <div className="zoom">
            <button type="button" className="icon" aria-label="Zoom out" onClick={() => zoom(0.8, { x: width / 2, y: height / 2 })}><Minus size={17} /></button>
            <output aria-label="Zoom level">{Math.round(viewport.scale * 100)}%</output>
            <button type="button" className="icon" aria-label="Zoom in" onClick={() => zoom(1.25, { x: width / 2, y: height / 2 })}><Plus size={17} /></button>
            <button type="button" className="icon" aria-label="Fit to board" onClick={fitBoard}><Maximize size={17} /></button>
            <button type="button" className={drawer === 'outline' ? 'icon chosen' : 'icon'} aria-label="Outline"
              aria-pressed={drawer === 'outline'} onClick={() => toggleDrawer('outline')}><List size={17} /></button>
          </div>
          </>
        ) : <div className="empty"><Frame size={27} /><h2>No board open</h2><p>Choose or create a board to get started.</p></div>}
        {Object.entries(cursors).map(([id, cursor]) => (
          <div
            key={id}
            className="remote-cursor"
            role="img"
            aria-label={`${cursor.name} cursor`}
            style={{ left: viewport.x + cursor.x * viewport.scale, top: viewport.y + cursor.y * viewport.scale }}
          >&gt; <span>{cursor.name}</span></div>
        ))}
        {error && dialog !== 'evaluation' && <p className="error board-error" role="alert">{error}</p>}
        </div>
        {review}
        </div>
        <footer>
          <div className="connection" role="status"><span className={status === 'Connected' ? 'dot active' : 'dot'} />{status}</div>
          {session && <div className="board-status">
            {canEditObjects && localReady && <span role="status">{pending.length
              ? `${pending.length} ${pending.length === 1 ? 'change' : 'changes'} saved locally`
              : unsavedText ? 'Text in input is not saved' : 'All changes saved'}</span>}
            {pending.length > 0 && unsavedText && <span>Text in input is not saved</span>}
            {pending.some((change) => change.sent) && <span>Waiting for board confirmation</span>}
            {sessionSaved && serviceWorkerReady && cacheReady && localReady && <span>Offline ready</span>}
            <button type="button" className="text-button" onClick={() => toggleDrawer('history')}>History</button>
          </div>}
        </footer>
        {rejectedChanges.length > 0 && <section className="pending-recovery" aria-label="Rejected local changes">
          {rejectedChanges.map((change) => <div className="row" key={change.id}>
            <p>{rejectedPending.current.get(change.id)}</p>
            <button type="button" className="action" onClick={() => discardPending(change.id)}>Discard saved change</button>
          </div>)}
        </section>}
      </section>
      </div>
      {dialog && <dialog ref={dialogRef} onClose={() => setDialog(null)} aria-labelledby="board-dialog-title">
        <div className="panel-title"><h2 id="board-dialog-title">{dialog === 'share' ? 'Share board'
          : dialog === 'members' ? 'Workspace members' : dialog === 'evaluation' ? 'Open evaluation board'
            : dialog === 'export' ? 'Export board' : 'Help & shortcuts'}</h2>
          <button type="button" className="icon" aria-label="Close dialog" onClick={() => dialogRef.current?.close()}><X size={17} /></button>
        </div>
        <div className="dialog-body">
          {dialog === 'evaluation' && <form onSubmit={openBoard} className="form">
            <p>Use the board ID and access token from your evaluation session.</p>
            <label>Board ID<input value={board} onChange={(event) => setBoard(event.target.value)} required /></label>
            <label>Access token<input type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} required /></label>
            {error && <p className="error" role="alert">{error}</p>}
            <button type="submit" className="primary" disabled={status === 'Connecting'}>Open board</button>
          </form>}
          {dialog === 'export' && <section>
            <p>Export all synced canvas objects, including those outside the current view.</p>
            <div className="row">
              {(['png', 'svg', 'pdf'] as const).map((format) => <button key={format} type="button" className="action"
                disabled={exporting} onClick={() => void downloadBoard(format)}>Download {format.toUpperCase()}</button>)}
            </div>
            {exporting && <p role="status">Preparing export…</p>}
            {exportError && <p className="error" role="alert">{exportError}</p>}
          </section>}
          {dialog === 'share' && session?.role === 'owner' && <SharePanel board={session.board} />}
          {dialog === 'help' && <section>
            <p>Double-click a shape or connection to edit its label. Choose Connect, then select the start and end shapes.</p>
            <p>Undo: Ctrl/⌘+Z. Redo: Ctrl/⌘+Shift+Z. Delete: Delete or Backspace.</p>
          </section>}
          {dialog === 'members' && <>
            <p>Members with access to this board.</p>
            {members.length ? <div className="member-list">{members.map((member) => <div key={member.id} className="member">
              <span>{member.id === session?.userId ? 'You' : memberSuffix(member.id, members)}</span><strong>{member.role}</strong>
            </div>)}</div> : <p>{notificationsError || 'No member information available.'}</p>}
          </>}
        </div>
      </dialog>}
    </main>
  );
}
