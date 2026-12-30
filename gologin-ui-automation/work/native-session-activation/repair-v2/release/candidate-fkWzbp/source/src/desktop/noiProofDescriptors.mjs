// Only call once in the private signer, after both inherited handles have
// passed the signed kernel peer gate. The Electron GUI process on Windows
// has no readable process.stdin; stdout is not a protocol channel either.
import { read as readFd, write as writeFd, close as closeFd } from 'node:fs';
import { Readable, Writable } from 'node:stream';

let claimed = false;
export function openSignerDescriptors() {
  if (claimed || process.platform !== 'win32') throw new Error('SIGNER_CHANNEL');
  claimed = true;
  const limit = 1304;
  function closeOne(fd, error, done) {
    try { closeFd(fd, () => done(error)); }
    catch { done(error); }
  }
  const input = new Readable({
    highWaterMark: limit, autoDestroy: true,
    read() {
      const chunk = Buffer.alloc(limit);
      readFd(3, chunk, 0, limit, null, (err, n) => {
        if (this.destroyed) return;
        if (err || n < 0 || n > limit) return this.destroy(new Error('SIGNER_READ'));
        if (!n) this.push(null);
        else this.push(chunk.subarray(0, n));
      });
    },
    destroy(err, done) { closeOne(3, err, done); }
  });
  const output = new Writable({
    highWaterMark: limit, autoDestroy: true,
    write(chunk, _encoding, done) {
      if (!Buffer.isBuffer(chunk) || !chunk.length || chunk.length > limit) {
        done(new Error('SIGNER_LENGTH')); return;
      }
      const next = (offset) => {
        if (this.destroyed) { done(new Error('SIGNER_CLOSED')); return; }
        writeFd(4, chunk, offset, chunk.length - offset, null, (err, n) => {
          if (err || n < 1 || n > chunk.length - offset) {
            done(new Error('SIGNER_WRITE')); return;
          }
          if (offset + n === chunk.length) done();
          else next(offset + n);
        });
      };
      next(0);
    },
    destroy(err, done) { closeOne(4, err, done); }
  });
  return { input, output };
}
