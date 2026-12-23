/**
 * Bounded capture of one process output stream, addressed by whole-stream byte offsets.
 * @module dsh-platinum/output
 */
/**
 * Keeps the last `maxBytes` bytes of a stream. Offsets count every byte the process wrote, including bytes that
 * were never received (a gap in the sandbox's output ring) or were dropped from the head to stay within the cap.
 */
export class OutputBuffer {
    maxBytes;
    chunks = [];
    retained = 0;
    /** Whole-stream offset of the first retained byte. */
    start = 0;
    /** Whole-stream offset after the last received byte. */
    end = 0;
    constructor(maxBytes) {
        this.maxBytes = maxBytes;
    }
    /** Whole-stream offset after the last received byte. */
    get length() {
        return this.end;
    }
    /** Whether bytes before the retained window were lost. */
    get truncated() {
        return this.start > 0;
    }
    /**
     * Append bytes that start at whole-stream offset `at`. A start past the current end records a gap: the retained
     * window restarts there, since it must stay contiguous.
     * @param data - the bytes.
     * @param at - their whole-stream start offset; defaults to the current end.
     */
    append(data, at = this.end) {
        if (at > this.end) {
            this.chunks = [];
            this.retained = 0;
            this.start = at;
            this.end = at;
        }
        else if (at < this.end) {
            // Already received (a replay after reconnection); keep only the new suffix.
            const skip = this.end - at;
            if (skip >= data.length)
                return;
            data = data.subarray(skip);
        }
        if (data.length === 0)
            return;
        this.chunks.push(data);
        this.retained += data.length;
        this.end += data.length;
        while (this.retained > this.maxBytes) {
            const head = this.chunks[0];
            const excess = this.retained - this.maxBytes;
            if (head.length <= excess) {
                this.chunks.shift();
                this.retained -= head.length;
                this.start += head.length;
            }
            else {
                this.chunks[0] = head.subarray(excess);
                this.retained -= excess;
                this.start += excess;
            }
        }
    }
    bytesFrom(offset) {
        const out = new Uint8Array(this.end - offset);
        let position = this.start;
        let written = 0;
        for (const chunk of this.chunks) {
            const chunkEnd = position + chunk.length;
            if (chunkEnd > offset) {
                const from = Math.max(0, offset - position);
                out.set(chunk.subarray(from), written);
                written += chunk.length - from;
            }
            position = chunkEnd;
        }
        return out;
    }
    readFrom(fromByte) {
        if (fromByte >= this.end)
            return { text: '', nextOffset: this.end, lossy: false };
        const lossy = fromByte < this.start;
        const text = new TextDecoder().decode(this.bytesFrom(lossy ? this.start : fromByte));
        return { text, nextOffset: this.end, lossy };
    }
}
//# sourceMappingURL=output.js.map