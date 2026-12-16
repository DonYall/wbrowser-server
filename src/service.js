import { CommandError, failure, parseRequest, replyFrames } from './protocol.js';

const CACHE_MS = 12 * 60_000;
const CACHE_LIMIT = 256;
const PENDING_LIMIT = 8;
const SEND_TIMEOUT = 15_000;

// One queue per paired account, shared across socket reconnects. Cache before
// sending so that retrying a request after interrupted delivery never redoes it.
export function createService(run, { now = Date.now } = {}) {
  const records = new Map();
  let pending = 0;
  let tail = Promise.resolve();

  async function sendFrames(frames, transport) {
    for (const frame of frames) {
      if (!transport.online()) return;
      let timer;
      try {
        await Promise.race([
          transport.send(frame),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Send timeout')), SEND_TIMEOUT); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  return {
    submit(text, transport) {
      const request = parseRequest(text);
      if (!request || !transport.online() || pending >= PENDING_LIMIT) return false;
      const { id, payload } = request;
      for (const [key, record] of records) {
        if (!record.queued && record.expires <= now()) records.delete(key);
      }
      let record = records.get(id);
      if (record) {
        if (record.payload !== payload || record.queued) return false;
      } else {
        if (records.size >= CACHE_LIMIT) return false;
        record = { payload };
        records.set(id, record);
      }

      record.queued = true;
      pending++;
      tail = tail.then(async () => {
        if (!transport.online()) return;
        if (!record.frames) {
          let result = request.error;
          if (!result) {
            try { result = await run(request.command); }
            catch (error) {
              result = error instanceof CommandError ? failure(error.code, error.message) :
                failure('internal_error', 'The server could not complete the request.');
            }
          }
          try { record.frames = replyFrames(id, result); }
          catch { record.frames = replyFrames(id, failure('internal_error', 'The server could not encode the reply.')); }
          record.expires = now() + CACHE_MS;
        }
        await sendFrames(record.frames, transport);
      }).catch(() => {
        // An interrupted delivery is retried only when the client resends its request.
      }).finally(() => {
        record.queued = false;
        if (!record.frames) records.delete(id);
        pending--;
      });
      return true;
    },
    idle: () => tail,
  };
}
