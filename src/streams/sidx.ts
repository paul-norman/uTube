// Parse an MP4 `sidx` (segment index) box: the table that maps each media segment of a
// YouTube MP4 format to its byte range and its time. The SABR source uses it to turn a byte
// the player asks for into the time to restart the stream at.

/** One segment of a format: its byte range and time range. */
export interface IndexEntry {
    start:       number; // absolute byte offset, inclusive
    end:         number; // absolute byte offset, inclusive
    timeStartMs: number;
    timeEndMs:   number;
}

/**
 * Reads a format's segment index (its sidx box).
 *
 * @param {Uint8Array} box           The bytes of the index range (starting at the sidx box)
 * @param {number}     indexRangeEnd The absolute offset of the index range's last byte
 *
 * @return {IndexEntry[] | null} The segments, or null if the bytes aren't a sidx box
 */
export function parseSidx(box: Uint8Array, indexRangeEnd: number): IndexEntry[] | null {
    if (box.byteLength < 32) {
        return null;
    }

    const view = new DataView(box.buffer, box.byteOffset, box.byteLength);
    const type = String.fromCharCode(box[4]!, box[5]!, box[6]!, box[7]!);

    if (type !== 'sidx') {
        return null;
    }

    const version = view.getUint8(8);
    let p         = 12; // after size, type, version, flags

    p += 4; // reference_ID

    const timescale = view.getUint32(p);

    p += 4;

    let earliest: number;
    let firstOffset: number;

    if (version === 0) {
        earliest = view.getUint32(p);
        firstOffset = view.getUint32(p + 4);
        p += 8;
    } else {
        earliest = Number(view.getBigUint64(p));
        firstOffset = Number(view.getBigUint64(p + 8));
        p += 16;
    }

    p += 2; // reserved

    const count = view.getUint16(p);

    p += 2;

    if (!timescale || p + count * 12 > box.byteLength) {
        return null;
    }

    const entries: IndexEntry[] = [];

    // Offsets count from the first byte after the sidx box, which ends the index range.
    let offset = indexRangeEnd + 1 + firstOffset;
    let time   = earliest;

    for (let i = 0; i < count; i++, p += 12) {
        const size     = view.getUint32(p) & 0x7fffffff;
        const duration = view.getUint32(p + 4);

        entries.push({
            start:       offset,
            end:         offset + size - 1,
            timeStartMs: (time / timescale) * 1000,
            timeEndMs:   ((time + duration) / timescale) * 1000,
        });
        offset += size;
        time += duration;
    }

    return entries;
}

/**
 * The entry containing `byte`, or null if it's before the first segment (init/index) or past the end.
 *
 * @param {IndexEntry[]} entries The segments
 * @param {number}       byte    The byte
 *
 * @return {IndexEntry | null}
 */
export function entryForByte(entries: IndexEntry[], byte: number): IndexEntry | null {
    let lo = 0;
    let hi = entries.length - 1;

    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const e   = entries[mid]!;

        if (byte < e.start) {
            hi = mid - 1;
        } else if (byte > e.end) {
            lo = mid + 1;
        } else {
            return e;
        }
    }

    return null;
}
