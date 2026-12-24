// The sound that says which speaker is which: three soft notes, played twice, made here rather than kept as a file.

const RATE     = 44_100;
const NOTES    = [523.25, 659.25, 783.99]; // C, E, G
const NOTE_SEC = 0.25;
const TIMES    = 2;
const EACH_SEC = 1.5;
const LEVEL    = 0.35;

/** How long the test sound lasts. */
export const TEST_SOUND_MS = TIMES * EACH_SEC * 1000;

let made: Uint8Array<ArrayBuffer> | undefined;

/**
 * The test sound as a WAV file (16-bit, stereo).
 *
 * @return {Uint8Array<ArrayBuffer>}
 */
export function testSound(): Uint8Array<ArrayBuffer> {
    if (made) {
        return made;
    }

    const frames = Math.round((RATE * TEST_SOUND_MS) / 1000);
    const wav    = new Uint8Array(44 + frames * 4);
    const dv     = new DataView(wav.buffer);
    const text   = (at: number, s: string) => [...s].forEach((ch, i) => dv.setUint8(at + i, ch.charCodeAt(0)));

    text(0, 'RIFF');
    dv.setUint32(4, wav.length - 8, true);
    text(8, 'WAVEfmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true); // PCM
    dv.setUint16(22, 2, true); // channels
    dv.setUint32(24, RATE, true);
    dv.setUint32(28, RATE * 4, true);
    dv.setUint16(32, 4, true);
    dv.setUint16(34, 16, true);
    text(36, 'data');
    dv.setUint32(40, frames * 4, true);

    for (let i = 0; i < frames; i++) {
        const t = (i / RATE) % EACH_SEC;
        let v   = 0;

        NOTES.forEach((hz, n) => {
            const since = t - n * NOTE_SEC;

            if (since >= 0) {
                // A quick, click-free start, and dying away before the notes come round again.
                v += Math.sin(2 * Math.PI * hz * since) * Math.min(1, since / 0.01) * Math.exp(-since * 5);
            }
        });

        const sample = Math.round((v / NOTES.length) * LEVEL * 32_767 * 1.5);

        dv.setInt16(44 + i * 4, sample, true);
        dv.setInt16(46 + i * 4, sample, true);
    }

    return (made = wav);
}
