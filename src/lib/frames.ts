/** An animation's frames as the backend packs them: how many, each one's length (32-bit, little-endian), then each. */
export function unpackFrames(packed: ArrayBuffer): Blob[] {
  const view = new DataView(packed);
  const count = view.getUint32(0, true);
  let at = 4 + count * 4;
  return Array.from({ length: count }, (_, i) => {
    const size = view.getUint32(4 + i * 4, true);
    if (at + size > packed.byteLength) throw new Error("the animation is damaged");
    const frame = new Blob([new Uint8Array(packed, at, size)]);
    at += size;
    return frame;
  });
}
