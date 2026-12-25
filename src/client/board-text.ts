import { Text } from 'konva/lib/shapes/Text';

export const boardFont = 'Inter, system-ui, sans-serif';
export const stickyPadding = 10;
export const stickyLineHeight = 1.2;

export function stickySize(text: string) {
  const w = text.length > 160 ? 320 : 200;
  const label = new Text({
    text, width: w - 2 * stickyPadding, fontFamily: boardFont, fontSize: 15, lineHeight: stickyLineHeight,
  });
  const h = Math.max(120, Math.ceil(label.height()) + 2 * stickyPadding);
  label.destroy();
  return { w, h };
}
