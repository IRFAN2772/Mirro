type Identity = { board: string; userId: string };
export type PendingComment = { id: string; objectId: string; text: string };

export function pendingCommentPrefix({ board, userId }: Identity) {
  return `mirro:comment:${board}:${userId}:`;
}

export function readPendingComments(identity: Identity): PendingComment[] {
  const prefix = pendingCommentPrefix(identity);
  return Object.keys(localStorage).filter((key) => key.startsWith(prefix)).flatMap((key) => {
    const raw = localStorage.getItem(key);
    if (raw === null) return [];
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' ||
      key !== prefix + value.id || !('objectId' in value) || typeof value.objectId !== 'string' ||
      !('createdAt' in value) || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt) ||
      !('text' in value) || typeof value.text !== 'string' || !value.text.trim()) {
      throw new Error('Invalid locally saved comment');
    }
    return [{ id: value.id, objectId: value.objectId, text: value.text, createdAt: value.createdAt }];
  }).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export function savePendingComment(identity: Identity, item: PendingComment) {
  localStorage.setItem(pendingCommentPrefix(identity) + item.id, JSON.stringify({ ...item, createdAt: Date.now() }));
}

export function removePendingComment(identity: Identity, id: string) {
  localStorage.removeItem(pendingCommentPrefix(identity) + id);
}
