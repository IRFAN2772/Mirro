import { isObjectInput, type BoardObject } from '../shared/board';

export async function openBoardCache(board: string, userId: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('mirro-board-cache', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('boards');
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Board cache is blocked by another tab'));
    request.onsuccess = () => resolve(request.result);
  });
  const key = [board, userId];
  return {
    async read(): Promise<BoardObject[] | null> {
      const value = await new Promise<unknown>((resolve, reject) => {
        const transaction = db.transaction('boards', 'readonly');
        const request = transaction.objectStore('boards').get(key);
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
      });
      if (value === undefined) return null;
      if (!Array.isArray(value) || !value.every((object: unknown) =>
        isObjectInput(object) && 'id' in object && typeof object.id === 'string')) {
        throw new Error('Invalid cached board');
      }
      return value;
    },
    write(objects: BoardObject[]): Promise<void> {
      return new Promise((resolve, reject) => {
        const transaction = db.transaction('boards', 'readwrite');
        transaction.objectStore('boards').put(objects, key);
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
      });
    },
    close() { db.close(); },
  };
}
