import { useState, useRef, useEffect } from "react"
import {
  Box,
  Boxes,
  ChevronDown,
  ChevronRight,
  PanelLeftClose,
  Plus,
  Search,
  Bell,
  MessageSquare,
  Share2,
  MousePointer2,
  Hand,
  Database,
  Type,
  StickyNote,
  ArrowUpRight,
  Frame,
  Undo2,
  Redo2,
  Minus,
  Maximize,
  List,
  X,
  Check,
  Lock,
  Globe,
  GitBranch,
  Monitor,
  CodeXml,
  Radio,
  Send,
  MoreHorizontal,
  Layers,
  CircleHelp,
  Github,
} from "lucide-react"
import "./board.css"
type Node = { id: number; name: string; kind: string; x: number; y: number }
type Edge = { a: number; b: number; label: string; async?: boolean }
type Thread = {
  id: number
  target: number
  text: string
  author: string
  done?: boolean
  replies: string[]
}
type Board = {
  id: number
  name: string
  nodes: Node[]
  edges: Edge[]
  threads: Thread[]
  group?: boolean
  published?: boolean
}
const n = (
  id: number,
  name: string,
  kind: string,
  x: number,
  y: number,
): Node => ({ id, name, kind, x, y })
const api = {
  nodes: [
    n(1, "Browser", "Client", 33, 205),
    n(2, "API", "Service", 295, 205),
    n(3, "Database", "Database", 557, 205),
  ],
  edges: [
    { a: 1, b: 2, label: "HTTPS" },
    { a: 2, b: 3, label: "SQL" },
  ],
}
const initial: Board[] = [
  {
    id: 1,
    name: "Ride Dispatch System",
    group: true,
    nodes: [
      n(1, "Client", "Client", 22, 117),
      n(2, "API Gateway", "Gateway", 207, 117),
      n(3, "Trip Service", "Service", 410, 117),
      n(4, "Dispatch Service", "Service", 607, 117),
      n(5, "Location Store", "Database", 607, 291),
      n(6, "Event Stream", "Queue", 410, 291),
      n(7, "Notification Service", "Service", 410, 465),
    ],
    edges: [
      { a: 1, b: 2, label: "HTTPS" },
      { a: 2, b: 3, label: "POST /trips" },
      { a: 3, b: 4, label: "gRPC" },
      { a: 4, b: 5, label: "Read locations" },
      { a: 3, b: 6, label: "trip.requested", async: true },
      { a: 6, b: 7, label: "dispatch.assigned", async: true },
      { a: 4, b: 6, label: "dispatch.assigned", async: true },
    ],
    threads: [
      {
        id: 1,
        target: 4,
        author: "Maya Chen",
        text: "How do we handle duplicate dispatch events?",
        replies: [],
      },
      {
        id: 2,
        target: 6,
        author: "Jon Bell",
        text: "Should we document the event retention window?",
        replies: [],
      },
      {
        id: 3,
        target: 2,
        author: "Maya Chen",
        text: "Confirm that the gateway terminates TLS.",
        done: true,
        replies: [],
      },
    ],
  },
  { id: 2, name: "Simple API Example", ...api, threads: [] },
  { id: 3, name: "Platform Overview", nodes: [], edges: [], threads: [] },
]
const assetPathPrefix = "/assets"
function DatabaseArt() {
  return (
    <span className="db-slot">
      <span className="db-art">
        {[
          "a4f251a9050066c5.svg",
          "ebbab0a4c6c2138d.png",
          "ed9f7a0af8c92657.svg",
          "6f1e05397f5057a3.svg",
          "439588a9aa5c8c70.svg",
          "59ec67249a6d6986.svg",
        ].map((s, i) => (
          <img
            key={s}
            className={"db-layer layer" + i}
            alt=""
            src={`${assetPathPrefix}/${s}`}
          />
        ))}
      </span>
    </span>
  )
}
const tools = [
  ["Select", MousePointer2],
  ["Pan", Hand],
  ["Service", Box],
  ["Database", Database],
  ["Text", Type],
  ["Note", StickyNote],
  ["Connect", ArrowUpRight],
  ["Frame", Frame],
] as const
const params = new URLSearchParams(location.search)
export default function App() {
  const [boards, S] = useState<Board[]>(initial),
    [id, I] = useState(Number(params.get("board")) || 1),
    [side, Side] = useState(true),
    [panel, P] = useState("comments"),
    [role, R] = useState("Owner"),
    [space, Space] = useState("Platform Engineering"),
    [search, Q] = useState(""),
    [filter, F] = useState(false),
    [active, A] = useState(1),
    [selected, N] = useState(0),
    [tool, T] = useState("Select"),
    [zoom, Z] = useState(1),
    [pan, Pan] = useState([0, 0]),
    [fit, Fit] = useState(1),
    [dialog, D] = useState(""),
    [value, V] = useState(""),
    [inviteRole, IR] = useState("Commenter"),
    [invited, Invited] = useState(false),
    [draft, B] = useState(""),
    [notice, Notice] = useState(""),
    [history, H] = useState<Board[]>([]),
    [redo, J] = useState<Board[]>([]),
    [publicMode, Public] = useState(params.has("public"))
  const canvas = useRef<HTMLDivElement>(null),
    drag = useRef<{
      x: number
      y: number
      ox: number
      oy: number
      id: number
      before: Board
    } | null>(null)
  const board = boards.find((b) => b.id === id),
    edit = !publicMode && ["Owner", "Editor"].includes(role),
    comment = !publicMode && role !== "Reader",
    scale = fit * zoom
  useEffect(() => {
    if (!canvas.current) return
    const ro = new ResizeObserver(([e]) =>
      Fit(
        Math.min(
          1.16,
          (e.contentRect.width - 58) / 785,
          (e.contentRect.height - 115) / 555,
        ),
      ),
    )
    ro.observe(canvas.current)
    return () => ro.disconnect()
  }, [!!board, publicMode])
  function update(b: Board, record = true) {
    if (record && board) {
      H([...history, board])
      J([])
    }
    S((old) => old.map((x) => (x.id === b.id ? b : x)))
  }
  function undo(reverse = false) {
    const list = reverse ? redo : history
    const last = list.at(-1)
    if (!board || !last) return
    update(last, false)
    if (reverse) {
      J(list.slice(0, -1))
      H([...history, board])
    } else {
      H(list.slice(0, -1))
      J([...redo, board])
    }
  }
  function open(b: number) {
    I(b)
    A(b === 1 ? 1 : 0)
    N(0)
    Pan([0, 0])
    Z(1)
    H([])
    J([])
    F(false)
  }
  function add(kind: string) {
    if (!board || !edit) return
    const key = Date.now()
    update({
      ...board,
      nodes: [
        ...board.nodes,
        n(
          key,
          kind === "Service" ? "New service" : kind,
          kind,
          90 + (board.nodes.length % 4) * 125,
          195 + (board.nodes.length % 3) * 115,
        ),
      ],
    })
    N(key)
    T("Select")
  }
  function thread(t: Thread) {
    A(t.id)
    F(!!t.done)
    P("comments")
    const node = board?.nodes.find((x) => x.id === t.target)
    if (node && canvas.current) {
      Pan([
        (392 - node.x - 65) * scale * 0.55,
        (275 - node.y - 34) * scale * 0.5,
      ])
      N(node.id)
    }
  }
  function choose(node: Node) {
    if (tool === "Connect" && edit && board) {
      if (selected && selected !== node.id) {
        update({
          ...board,
          edges: [
            ...board.edges,
            { a: selected, b: node.id, label: "Request" },
          ],
        })
        T("Select")
      }
      N(node.id)
    } else if (tool === "Comment") {
      N(node.id)
      A(0)
      P("comments")
    } else N(node.id)
  }
  function post() {
    if (!board || !draft.trim() || !comment) return
    const old = board.threads.find((t) => t.id === active)
    if (old) {
      update(
        {
          ...board,
          threads: board.threads.map((t) =>
            t.id === active
              ? { ...t, replies: [...t.replies, draft.trim()] }
              : t,
          ),
        },
        false,
      )
    } else {
      const t = {
        id: Math.max(0, ...board.threads.map((t) => t.id)) + 1,
        target: selected,
        text: draft.trim(),
        author: "Alex Morgan",
        replies: [],
      }
      update({ ...board, threads: [...board.threads, t] }, false)
      A(t.id)
      F(false)
    }
    if (draft.includes("@")) Notice("Mention added to prototype notifications")
    B("")
    T("Select")
  }
  const button = (label: string, Icon: any, fn: () => void, cls = "icon") => (
    <button
      type="button"
      className={cls}
      title={label}
      aria-label={label}
      onClick={fn}
    >
      <Icon size={17} />
    </button>
  )
  const selectedNode = board?.nodes.find((x) => x.id === selected)
  const unavailable = publicMode && !board?.published
  return (
    <div
      className="ab"
      onKeyDown={(e) => {
        if (
          !edit ||
          !board ||
          /INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement).tagName)
        )
          return
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
          e.preventDefault()
          undo(e.shiftKey)
        }
        if (!selectedNode) return
        if (e.key === "Delete") {
          update({
            ...board,
            nodes: board.nodes.filter((x) => x.id !== selected),
            edges: board.edges.filter(
              (x) => x.a !== selected && x.b !== selected,
            ),
          })
          N(0)
        }
        const delta: Record<string, number[]> = {
          ArrowLeft: [-8, 0],
          ArrowRight: [8, 0],
          ArrowUp: [0, -8],
          ArrowDown: [0, 8],
        }
        if (delta[e.key]) {
          e.preventDefault()
          const [x, y] = delta[e.key]
          update({
            ...board,
            nodes: board.nodes.map((a) =>
              a.id === selected ? { ...a, x: a.x + x, y: a.y + y } : a,
            ),
          })
        }
      }}
    >
      {!publicMode && (
        <header className="global">
          <div className="brand">
            <span>
              <Layers size={19} />
            </span>
            Architecture Board
          </div>
          <div className="global-actions">
            <span className="prototype">PROTOTYPE</span>
            {button("Notifications", Bell, () => D("Notifications"))}
            <button
              className="avatar account"
              aria-label="Account and preview roles"
              onClick={() => D("Account")}
            >
              AM
            </button>
          </div>
        </header>
      )}
      <div className="workspace">
        {!publicMode && side && (
          <aside className="sidebar">
            <div className="workspace-name">
              <span className="workspace-icon">
                <Boxes size={17} />
              </span>
              <button onClick={() => D("Workspace")}>
                <strong>{space}</strong>
                <small>Workspace</small>
              </button>
              <ChevronDown size={14} />
            </div>
            <div className="side-label">
              BOARDS{" "}
              {edit &&
                button("New board", Plus, () => {
                  V("")
                  D("New board")
                })}
            </div>
            <label className="search">
              <Search size={15} />
              <input
                placeholder="Search boards…"
                value={search}
                onChange={(e) => Q(e.target.value)}
              />
            </label>
            <nav aria-label="Boards">
              {boards
                .filter((b) =>
                  b.name.toLowerCase().includes(search.toLowerCase()),
                )
                .map((b) => (
                  <button
                    key={b.id}
                    className={id === b.id ? "current" : ""}
                    onClick={() => open(b.id)}
                  >
                    <Frame size={16} />
                    {b.name}
                  </button>
                ))}
              {!boards.some((b) =>
                b.name.toLowerCase().includes(search.toLowerCase()),
              ) && <p className="muted">No matching boards.</p>}
            </nav>
            <div className="side-bottom">
              <button onClick={() => D("Members")}>
                <Boxes size={16} /> Workspace members
              </button>
              <button onClick={() => D("Help")}>
                <CircleHelp size={16} /> Help & shortcuts
              </button>
              <div className="side-profile">
                <span className="avatar">AM</span>
                <div>
                  <strong>Alex Morgan</strong>
                  <small>{role}</small>
                </div>
              </div>
            </div>
          </aside>
        )}
        <main className="editor">
          <div className="editor-top">
            {!publicMode &&
              button(
                side ? "Collapse sidebar" : "Expand sidebar",
                PanelLeftClose,
                () => Side(!side),
              )}
            <div className="crumb">
              {!publicMode && (
                <>
                  <span>Boards</span>
                  <ChevronRight size={13} />
                </>
              )}
              <strong>
                {unavailable ? "Public board" : board?.name || "Boards"}
              </strong>
            </div>
            {board && !unavailable && (
              <div className="editor-actions">
                {publicMode ? (
                  <span className="status">
                    <Globe size={14} /> Public · View only
                  </span>
                ) : (
                  <>
                    <span className="status">
                      {edit ? (
                        <>
                          <Check size={14} /> Saved
                        </>
                      ) : (
                        role
                      )}
                    </span>
                    <button
                      className={panel === "comments" ? "action on" : "action"}
                      onClick={() => P(panel === "comments" ? "" : "comments")}
                    >
                      <MessageSquare size={16} /> <span>Comments</span>
                      {board.threads.filter((t) => !t.done).length > 0 && (
                        <b>{board.threads.filter((t) => !t.done).length}</b>
                      )}
                    </button>
                    {role === "Owner" && (
                      <button className="primary" onClick={() => D("Share")}>
                        <Share2 size={15} /> Share
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
          <div className="body">
            <div
              className="canvas"
              ref={canvas}
              onPointerDown={(e) => {
                if (tool === "Pan" || !edit) {
                  if ((e.target as HTMLElement).closest("button")) return
                  drag.current = {
                    x: e.clientX,
                    y: e.clientY,
                    ox: pan[0],
                    oy: pan[1],
                    id: 0,
                    before: board!,
                  }
                  e.currentTarget.setPointerCapture(e.pointerId)
                }
              }}
              onPointerMove={(e) => {
                const d = drag.current
                if (!d) return
                if (d.id === 0)
                  Pan([d.ox + e.clientX - d.x, d.oy + e.clientY - d.y])
                else if (board)
                  update(
                    {
                      ...board,
                      nodes: board.nodes.map((a) =>
                        a.id === d.id
                          ? {
                              ...a,
                              x:
                                Math.round(
                                  (d.ox + (e.clientX - d.x) / scale) / 8,
                                ) * 8,
                              y:
                                Math.round(
                                  (d.oy + (e.clientY - d.y) / scale) / 8,
                                ) * 8,
                            }
                          : a,
                      ),
                    },
                    false,
                  )
              }}
              onPointerUp={() => {
                const d = drag.current
                if (d?.id && board !== d.before) {
                  H([...history, d.before])
                  J([])
                }
                drag.current = null
              }}
            >
              {unavailable ? (
                <div className="empty">
                  <Globe />
                  <h2>Board unavailable</h2>
                  <p>This public link is no longer available.</p>
                </div>
              ) : !board ? (
                <div className="empty">
                  <Frame />
                  <h2>No boards yet</h2>
                  {edit && (
                    <button
                      className="primary"
                      onClick={() => {
                        V("")
                        D("New board")
                      }}
                    >
                      New board
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {edit && (
                    <div className="rail">
                      {tools.map(([s, Icon]) => (
                        <button
                          key={s}
                          aria-label={s}
                          title={s}
                          className={tool === s ? "chosen" : ""}
                          onClick={() =>
                            ["Select", "Pan", "Connect"].includes(s)
                              ? T(s)
                              : add(s)
                          }
                        >
                          <Icon size={18} />
                        </button>
                      ))}
                      <hr />
                      {button("Undo", Undo2, () => undo())}
                      {button("Redo", Redo2, () => undo(true))}
                    </div>
                  )}
                  <div className="canvas-caption">
                    <span>01 / SYSTEM ARCHITECTURE</span>
                    <h1>{board.name}</h1>
                    <p>
                      {board.group
                        ? "Request flow, dispatch services, and asynchronous events."
                        : "Architecture diagram"}
                    </p>
                  </div>
                  {!board.nodes.length ? (
                    <div className="empty">
                      <Frame />
                      <h2>Start with a shape</h2>
                      <p>Map out how your system fits together.</p>
                      {edit && (
                        <div className="row">
                          <button
                            className="primary"
                            onClick={() => add("Service")}
                          >
                            Add a shape
                          </button>
                          <button
                            className="action"
                            onClick={() => update({ ...board, ...api })}
                          >
                            Use API example
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div
                      className="stage"
                      style={{
                        transform: `translate(-50%, -50%) translate(${pan[0]}px,${pan[1]}px) scale(${scale})`,
                      }}
                    >
                      {board.group && (
                        <div className="boundary">
                          <span>DISPATCH DOMAIN</span>
                        </div>
                      )}
                      <svg
                        className="wires"
                        viewBox="0 0 785 555"
                        aria-hidden="true"
                      >
                        <defs>
                          <marker
                            id="arrow"
                            markerWidth="8"
                            markerHeight="8"
                            refX="7"
                            refY="4"
                            orient="auto"
                          >
                            <path
                              d="M1 1L7 4L1 7"
                              fill="none"
                              stroke="#64748b"
                            />
                          </marker>
                        </defs>
                        {board.edges.map((e, i) => {
                          const a = board.nodes.find((x) => x.id === e.a),
                            b = board.nodes.find((x) => x.id === e.b)
                          if (!a || !b) return null
                          const same = Math.abs(a.y - b.y) < 40,
                            vertical = Math.abs(a.x - b.x) < 45
                          const left = b.x < a.x
                          const x1 = a.x + (vertical ? 70 : left ? 0 : 140),
                            y1 = a.y + (vertical ? 76 : 38),
                            x2 = b.x + (vertical ? 70 : left ? 140 : 0),
                            y2 = b.y + (vertical ? 0 : 38),
                            mid = (x1 + x2) / 2
                          return (
                            <g key={i}>
                              <path
                                d={
                                  vertical || same
                                    ? `M${x1} ${y1}L${x2} ${y2}`
                                    : `M${x1} ${y1}H${mid}V${y2}H${x2}`
                                }
                                stroke={e.async ? "#4269b4" : "#64748b"}
                                strokeWidth="1.5"
                                strokeDasharray={e.async ? "5 4" : undefined}
                                fill="none"
                                markerEnd="url(#arrow)"
                              />
                              <text
                                x={vertical ? x1 + 10 : mid}
                                y={
                                  vertical
                                    ? (y1 + y2) / 2
                                    : same
                                      ? y1 - 10
                                      : (y1 + y2) / 2 - 10
                                }
                                textAnchor={vertical ? "start" : "middle"}
                              >
                                {e.label}
                              </text>
                            </g>
                          )
                        })}
                      </svg>
                      {board.nodes.map((a) => {
                        const Icon =
                          a.kind === "Client"
                            ? Monitor
                            : a.kind === "Queue"
                              ? Radio
                              : a.kind === "Gateway"
                                ? GitBranch
                                : a.kind === "Text"
                                  ? Type
                                  : a.kind === "Note"
                                    ? StickyNote
                                    : a.kind === "Frame"
                                      ? Frame
                                      : CodeXml
                        return (
                          <button
                            className={`node ${a.kind.toLowerCase()} ${
                              selected === a.id ? "selected" : ""
                            }`}
                            key={a.id}
                            style={{ left: a.x, top: a.y }}
                            onClick={() => choose(a)}
                            onPointerDown={(e) => {
                              if (edit && tool === "Select") {
                                drag.current = {
                                  x: e.clientX,
                                  y: e.clientY,
                                  ox: a.x,
                                  oy: a.y,
                                  id: a.id,
                                  before: board,
                                }
                                e.currentTarget.setPointerCapture(e.pointerId)
                              }
                            }}
                          >
                            <span className="node-icon">
                              {a.kind === "Database" ? (
                                <DatabaseArt />
                              ) : (
                                <Icon size={23} />
                              )}
                            </span>
                            <span>
                              <strong>{a.name}</strong>
                              <small>{a.kind}</small>
                            </span>
                          </button>
                        )
                      })}
                      {!publicMode &&
                        board.threads
                          .filter((t) => !t.done)
                          .map((t) => {
                            const a = board.nodes.find((n) => n.id === t.target)
                            return (
                              a && (
                                <button
                                  key={t.id}
                                  className={
                                    "pin " + (active === t.id ? "active" : "")
                                  }
                                  style={{ left: a.x + 124, top: a.y - 11 }}
                                  aria-label={`Thread ${t.id}: ${t.text}`}
                                  onClick={() => thread(t)}
                                >
                                  {t.id}
                                </button>
                              )
                            )
                          })}
                    </div>
                  )}
                  <div className="legend-mini">
                    <span>
                      <i /> Sync request
                    </span>
                    <span>
                      <i /> Async event
                    </span>
                  </div>
                  <div className="zoom">
                    {button("Zoom out", Minus, () =>
                      Z(Math.max(0.45, zoom - 0.15)),
                    )}
                    <span>{Math.round(scale * 100)}%</span>
                    {button("Zoom in", Plus, () => Z(Math.min(3, zoom + 0.15)))}
                    {button("Fit to board", Maximize, () => {
                      Z(1)
                      Pan([0, 0])
                    })}
                    {button(
                      "Outline",
                      List,
                      () => P(panel === "outline" ? "" : "outline"),
                      panel === "outline" ? "icon chosen" : "icon",
                    )}
                  </div>
                </>
              )}
            </div>
            {board && !unavailable && panel === "outline" && (
              <aside className="review">
                <div className="panel-title">
                  <h2>Outline</h2>
                  {button("Close outline", X, () => P(""))}
                </div>
                <div className="thread-list">
                  {board.nodes.map((a) => (
                    <button
                      className="action"
                      key={a.id}
                      onClick={() => {
                        N(a.id)
                        Pan([
                          (392 - a.x - 70) * scale,
                          (275 - a.y - 38) * scale,
                        ])
                      }}
                    >
                      {a.name}
                    </button>
                  ))}
                  <h3>Connections</h3>
                  {board.edges.map((e, i) => (
                    <p key={i}>
                      {board.nodes.find((a) => a.id === e.a)?.name} →{" "}
                      {board.nodes.find((a) => a.id === e.b)?.name}{" "}
                      <code>{e.label}</code>
                    </p>
                  ))}
                  {!publicMode &&
                    board.threads.map((t) => (
                      <button
                        className="action"
                        key={t.id}
                        onClick={() => thread(t)}
                      >
                        Thread {t.id}: {t.text}
                      </button>
                    ))}
                </div>
              </aside>
            )}
            {board && !publicMode && panel === "comments" && (
              <aside className="review">
                <div className="panel-title">
                  <div>
                    <h2>Comments</h2>
                    <p>Discussion on this board</p>
                  </div>
                  {button("Close comments", X, () => P(""))}
                </div>
                <div className="tabs">
                  <button
                    className={!filter ? "tab-active" : ""}
                    onClick={() => {
                      F(false)
                      A(0)
                    }}
                  >
                    Open <b>{board.threads.filter((t) => !t.done).length}</b>
                  </button>
                  <button
                    className={filter ? "tab-active" : ""}
                    onClick={() => {
                      F(true)
                      A(0)
                    }}
                  >
                    Resolved
                  </button>
                </div>
                <div className="thread-list">
                  {board.threads
                    .filter((t) => !!t.done === filter)
                    .map((t) => (
                      <article
                        key={t.id}
                        className={
                          active === t.id ? "thread focused" : "thread"
                        }
                      >
                        <button
                          className="thread-head"
                          onClick={() => thread(t)}
                        >
                          <span className="pin-inline">{t.id}</span>
                          <span>
                            {board.nodes.find((a) => a.id === t.target)?.name ||
                              (t.target ? "Original target removed" : "Canvas")}
                          </span>
                          <ChevronRight size={14} />
                        </button>
                        <div className="thread-content">
                          <div className="author">
                            <span
                              className={
                                "avatar " +
                                (t.author === "Maya Chen" ? "purple" : "green")
                              }
                            >
                              {t.author
                                .split(" ")
                                .map((s) => s[0])
                                .join("")}
                            </span>
                            <strong>
                              {t.author}
                              <small>
                                {t.id === 1
                                  ? "Today at 10:42"
                                  : "Today at 9:18"}
                              </small>
                            </strong>
                          </div>
                          <p>{t.text}</p>
                          {t.replies.map((r, i) => (
                            <p className="reply" key={i}>
                              <strong>Alex Morgan</strong>
                              <br />
                              {r}
                            </p>
                          ))}
                          {active === t.id &&
                            comment &&
                            (edit || t.author === "Alex Morgan") && (
                              <button
                                className="resolve"
                                onClick={() => {
                                  update(
                                    {
                                      ...board,
                                      threads: board.threads.map((x) =>
                                        x.id === t.id
                                          ? { ...x, done: !x.done }
                                          : x,
                                      ),
                                    },
                                    false,
                                  )
                                  F(!t.done)
                                }}
                              >
                                <Check size={14} />
                                {t.done ? "Reopen thread" : "Resolve thread"}
                              </button>
                            )}
                        </div>
                      </article>
                    ))}
                  {!board.threads.some((t) => !!t.done === filter) && (
                    <p className="muted">
                      No {filter ? "resolved" : "open"} threads.
                    </p>
                  )}
                </div>
                {comment && (
                  <div className="composer">
                    <div className="composer-label">
                      {active
                        ? "Reply to thread"
                        : selectedNode
                          ? `New thread on ${selectedNode.name}`
                          : "New canvas thread"}
                      {active > 0 &&
                        button("New thread", Plus, () => {
                          A(0)
                          T("Comment")
                        })}
                    </div>
                    <textarea
                      aria-label="Comment text"
                      placeholder={
                        active ? "Write a reply…" : "Write a comment…"
                      }
                      value={draft}
                      onChange={(e) => B(e.target.value)}
                    />
                    {/@[\w-]*$/.test(draft) && (
                      <div className="mentions">
                        {["maya-chen", "jon-bell", "alex-morgan"]
                          .filter((x) =>
                            x.startsWith(draft.match(/@([\w-]*)$/)?.[1] || ""),
                          )
                          .map((h) => (
                            <button
                              className="action"
                              key={h}
                              onClick={() =>
                                B(draft.replace(/@[\w-]*$/, `@${h} `))
                              }
                            >
                              @{h}
                            </button>
                          ))}
                      </div>
                    )}
                    <div className="compose-bottom">
                      <span>Use @ to mention</span>
                      {button("Send comment", Send, post, "primary")}
                    </div>
                  </div>
                )}
              </aside>
            )}
            {board && edit && selectedNode && !panel && (
              <aside className="review inspector">
                <div className="panel-title">
                  <h2>Selection</h2>
                  {button("Close selection", X, () => N(0))}
                </div>
                <label>
                  Name{" "}
                  <input
                    value={selectedNode.name}
                    onChange={(e) =>
                      update({
                        ...board,
                        nodes: board.nodes.map((a) =>
                          a.id === selected
                            ? { ...a, name: e.target.value }
                            : a,
                        ),
                      })
                    }
                  />
                </label>
                <button
                  className="action"
                  onClick={() => {
                    const key = Date.now()
                    update({
                      ...board,
                      nodes: [
                        ...board.nodes,
                        {
                          ...selectedNode,
                          id: key,
                          x: selectedNode.x + 24,
                          y: selectedNode.y + 24,
                        },
                      ],
                    })
                    N(key)
                  }}
                >
                  Duplicate
                </button>
              </aside>
            )}
          </div>
          <footer>
            <span>
              {board && !unavailable
                ? `${board.nodes.length} objects · ${board.edges.length} connections`
                : ""}
            </span>
            <span>
              {publicMode ? "Public view" : `Private workspace · ${role}`}
            </span>
          </footer>
        </main>
      </div>
      {dialog && (
        <div className="scrim" onClick={() => D("")}>
          <dialog
            open
            aria-labelledby="dialog-title"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Escape") D("")
            }}
          >
            <div className="panel-title">
              <h2 id="dialog-title">{dialog}</h2>
              {button("Close dialog", X, () => D(""))}
            </div>
            <div className="dialog-body">
              {["New board", "New workspace"].includes(dialog) && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (!value.trim()) return
                    if (dialog === "New board") {
                      const key = Date.now()
                      S([
                        ...boards,
                        {
                          id: key,
                          name: value.trim(),
                          nodes: [],
                          edges: [],
                          threads: [],
                        },
                      ])
                      open(key)
                    } else {
                      Space(value.trim())
                      S([])
                      open(0)
                      R("Owner")
                    }
                    D("")
                  }}
                >
                  <label>
                    Name{" "}
                    <input
                      autoFocus
                      required
                      value={value}
                      onChange={(e) => V(e.target.value)}
                    />
                  </label>
                  <button className="primary">Create</button>
                </form>
              )}
              {dialog === "Workspace" && (
                <>
                  <p>
                    {space} · {role}
                  </p>
                  <button
                    className="action"
                    onClick={() => {
                      V("")
                      D("New workspace")
                    }}
                  >
                    New workspace
                  </button>
                </>
              )}
              {dialog === "Account" && (
                <>
                  <p>Alex Morgan · @{`alex-morgan`}</p>
                  <label>
                    Preview workspace role
                    <select
                      value={role}
                      onChange={(e) => {
                        R(e.target.value)
                        T("Select")
                        D("")
                      }}
                    >
                      {["Owner", "Editor", "Commenter", "Reader"].map((r) => (
                        <option key={r}>{r}</option>
                      ))}
                    </select>
                  </label>
                  <button className="action" onClick={() => D("Sign in")}>
                    Preview sign-in
                  </button>
                </>
              )}
              {dialog === "Sign in" && (
                <>
                  <p>
                    GitHub is used for identity, not repository access. This
                    prototype simulates sign-in.
                  </p>
                  <button
                    className="primary"
                    onClick={() => D(invited ? "Accept invite" : "Workspace")}
                  >
                    <Github size={16} /> Continue with GitHub
                  </button>
                </>
              )}
              {dialog === "Share" && board && (
                <>
                  <section>
                    <h3>
                      <Lock size={16} /> Invite to workspace
                    </h3>
                    <p>
                      Applies to every board in {space}. The first eligible
                      person with the single-use link can claim it.
                    </p>
                    <div className="row">
                      <select
                        aria-label="Invite role"
                        value={inviteRole}
                        onChange={(e) => IR(e.target.value)}
                      >
                        {["Editor", "Commenter", "Reader"].map((r) => (
                          <option key={r}>{r}</option>
                        ))}
                      </select>
                      <button
                        className="action"
                        onClick={() => {
                          Invited(true)
                          D("Invite created")
                        }}
                      >
                        Create demo invite
                      </button>
                    </div>
                    <button className="resolve" onClick={() => D("Members")}>
                      Manage workspace members
                    </button>
                  </section>
                  <section>
                    <h3>
                      <Globe size={16} /> Public link to this board
                    </h3>
                    <p>
                      {board.published
                        ? "Public · View only. Private discussion remains hidden."
                        : "Private by default. Only workspace members can open this board."}
                    </p>
                    <div className="row">
                      <button
                        className="action"
                        onClick={() =>
                          board.published
                            ? update({ ...board, published: false }, false)
                            : D("Enable public link")
                        }
                      >
                        {board.published
                          ? "Disable public link"
                          : "Enable public link"}
                      </button>
                      {board.published && (
                        <button
                          className="primary"
                          onClick={() => {
                            Public(true)
                            P("")
                            D("")
                          }}
                        >
                          Preview public board
                        </button>
                      )}
                    </div>
                  </section>
                </>
              )}
              {dialog === "Enable public link" && board && (
                <>
                  <p>
                    Anyone with this link can view this board without signing
                    in.
                  </p>
                  <p>
                    Review diagram labels and notes for confidential content.
                    This is a local prototype preview, not a shareable link.
                  </p>
                  <button
                    className="primary"
                    onClick={() => {
                      update({ ...board, published: true }, false)
                      D("Share")
                    }}
                  >
                    Enable public link
                  </button>
                </>
              )}
              {dialog === "Invite created" && (
                <>
                  <p>
                    Pending · {inviteRole} · Workspace access. This invite is
                    simulated and cannot be shared.
                  </p>
                  <button className="primary" onClick={() => D("Sign in")}>
                    Preview invite as signed-out reviewer
                  </button>
                </>
              )}
              {dialog === "Accept invite" && (
                <>
                  <h3>{space}</h3>
                  <p>
                    Alex Morgan invited you as {inviteRole}. This role applies
                    to every board in the workspace.
                  </p>
                  <button
                    className="primary"
                    onClick={() => {
                      R(inviteRole)
                      Invited(false)
                      T("Select")
                      D("")
                    }}
                  >
                    Accept invite
                  </button>
                </>
              )}
              {dialog === "Members" && (
                <>
                  <p>Workspace roles apply to all current and future boards.</p>
                  <div className="member">
                    Alex Morgan <b>Owner</b>
                  </div>
                  <div className="member">
                    Maya Chen <b>Editor</b>
                  </div>
                  <div className="member">
                    Jon Bell <b>Commenter</b>
                  </div>
                  {invited && (
                    <div className="member">
                      Pending · {inviteRole}
                      {role === "Owner" && (
                        <button
                          className="action"
                          onClick={() => Invited(false)}
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
              {dialog === "Notifications" && (
                <>
                  <p>{notice || "Board review"}</p>
                  <button
                    className="action"
                    onClick={() => {
                      open(1)
                      P("comments")
                      A(1)
                      D("")
                    }}
                  >
                    Open Dispatch Service thread
                  </button>
                </>
              )}
              {dialog === "Help" && (
                <p>
                  Use Tab to reach nodes and tools. Arrow keys move the selected
                  object. Delete removes it. Ctrl or Command + Z undoes an edit.
                  Choose Connect, then select two nodes to link them.
                </p>
              )}
            </div>
          </dialog>
        </div>
      )}
      {publicMode && !params.has("public") && (
        <button
          className="action exit"
          onClick={() => {
            Public(false)
            P("comments")
          }}
        >
          Exit public preview
        </button>
      )}
    </div>
  )
}
