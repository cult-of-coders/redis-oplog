// This code was started based on meteor/meteor github repository
// This code is MIT and licensed to Meteor.
// Updated to match Meteor 3.4 ObserveMultiplexer/ObserveHandle semantics.

import { Meteor } from "meteor/meteor";
import { LocalCollection } from "meteor/minimongo";
import OptimisticInvocation from "./OptimisticInvocation";

export class ObserveMultiplexer {
  constructor({ ordered, onStop = () => {} }) {
    if (ordered === undefined) throw Error("must specify ordered");

    Package["facts-base"] &&
      Package["facts-base"].Facts.incrementServerFact(
        "mongo-livedata",
        "observe-multiplexers",
        1
      );

    this._ordered = ordered;
    this._onStop = onStop;
    this._queue = new Meteor._AsynchronousQueue();
    this._handles = {};
    this._resolver = null;
    this._isReady = false;
    this._readyPromise = new Promise((r) => (this._resolver = r)).then(
      () => (this._isReady = true)
    );
    this._cache = new LocalCollection._CachingChangeObserver({ ordered });
    this._addHandleTasksScheduledButNotPerformed = 0;

    this.callbackNames().forEach((callbackName) => {
      this[callbackName] = async (...args) => {
        await this._applyCallback(callbackName, args);
      };
    });
  }

  async addHandleAndSendInitialAdds(handle) {
    ++this._addHandleTasksScheduledButNotPerformed;

    Package["facts-base"] &&
      Package["facts-base"].Facts.incrementServerFact(
        "mongo-livedata",
        "observe-handles",
        1
      );

    await this._queue.runTask(async () => {
      this._handles[handle._id] = handle;
      // Send out whatever adds we have so far (whether or not the
      // multiplexer is ready).
      await this._sendAdds(handle);
      --this._addHandleTasksScheduledButNotPerformed;
    });

    // *outside* the task, since otherwise we'd deadlock
    await this._readyPromise;
  }

  // Remove an observe handle. If it was the last observe handle, call the
  // onStop callback; you cannot add any more observe handles after this.
  async removeHandle(id) {
    if (!this._ready())
      throw new Error("Can't remove handles until the multiplex is ready");

    delete this._handles[id];

    Package["facts-base"] &&
      Package["facts-base"].Facts.incrementServerFact(
        "mongo-livedata",
        "observe-handles",
        -1
      );

    if (
      Object.keys(this._handles).length === 0 &&
      this._addHandleTasksScheduledButNotPerformed === 0
    ) {
      await this._stop();
    }
  }

  async _stop(options = {}) {
    if (!this._ready() && !options.fromQueryError)
      throw Error("surprising _stop: not ready");

    await this._onStop();
    Package["facts-base"] &&
      Package["facts-base"].Facts.incrementServerFact(
        "mongo-livedata",
        "observe-multiplexers",
        -1
      );

    this._handles = null;
  }

  // Allows all addHandleAndSendInitialAdds calls to return, once all preceding
  // adds have been processed. Does not block.
  ready() {
    this._queue.queueTask(() => {
      if (this._ready())
        throw Error("can't make ObserveMultiplex ready twice!");

      if (!this._resolver) {
        throw new Error("Missing resolver");
      }

      this._resolver();
      this._isReady = true; // Set synchronously like Meteor 3.4
    });
  }

  async queryError(err) {
    await this._queue.runTask(() => {
      if (this._ready())
        throw Error("can't claim query has an error after it worked!");

      this._stop({ fromQueryError: true });
      throw err;
    });
  }

  onFlush(cb) {
    this._queue.queueTask(async () => {
      if (!this._ready())
        throw Error("only call onFlush on a multiplexer that will be ready");
      await cb();
    });
  }

  callbackNames() {
    return this._ordered
      ? ["addedBefore", "changed", "movedBefore", "removed"]
      : ["added", "changed", "removed"];
  }

  _ready() {
    return !!this._isReady;
  }

  _applyCallback(callbackName, args) {
    const runType = OptimisticInvocation.get() ? "runTask" : "queueTask";

    return this._queue[runType](async () => {
      // If we stopped in the meantime, do nothing.
      if (!this._handles) return;

      // First, apply the change to the cache.
      await this._cache.applyChange[callbackName].apply(null, args);

      // If we haven't finished the initial adds, then we should only be getting adds.
      if (
        !this._ready() &&
        callbackName !== "added" &&
        callbackName !== "addedBefore"
      ) {
        throw new Error(`Got ${callbackName} during initial adds`);
      }

      // Now multiplex the callbacks out to all observe handles. It's OK if
      // these calls yield; since we're inside a task, no other use of our queue
      // can continue until these are done. (But we do have to be careful to not
      // use a handle that got removed, because removeHandle does not use the
      // queue; thus, we iterate over an array of keys that we control.)
      for (const handleId of Object.keys(this._handles)) {
        const handle = this._handles && this._handles[handleId];
        if (!handle) return;
        const callback = handle[`_${callbackName}`];
        if (!callback) continue;

        const result = callback.apply(
          null,
          handle.nonMutatingCallbacks ? args : EJSON.clone(args)
        );

        if (result && Meteor._isPromise(result)) {
          await result;
        }
      }
    });
  }

  // Sends initial adds to a handle. It should only be called from within a task
  // (the task that is processing the addHandleAndSendInitialAdds call).
  async _sendAdds(handle) {
    const add = this._ordered ? handle._addedBefore : handle._added;
    if (!add) return;

    const addPromises = [];
    // note: docs may be an _IdMap or an OrderedDict
    this._cache.docs.forEach((doc, id) => {
      if (!(handle._id in this._handles)) {
        throw Error("handle got removed before sending initial adds!");
      }
      const { _id, ...fields } = handle.nonMutatingCallbacks
        ? doc
        : EJSON.clone(doc);
      const promise = new Promise((resolve, reject) => {
        try {
          const r = this._ordered ? add(id, fields, null) : add(id, fields);
          resolve(r);
        } catch (error) {
          reject(error);
        }
      });
      addPromises.push(promise);
    });

    await Promise.allSettled(addPromises).then((p) => {
      p.forEach((result) => {
        if (result.status === "rejected") {
          console.error(`Error in adds for handle: ${result.reason}`);
        }
      });
    });

    handle.initialAddsSentResolver();
  }
}

let nextObserveHandleId = 1;

export class ObserveHandle {
  constructor(multiplexer, callbacks, nonMutatingCallbacks) {
    this._multiplexer = multiplexer;
    this.nonMutatingCallbacks = nonMutatingCallbacks;
    this._stopped = false;
    this._id = nextObserveHandleId++;

    // Set up callback methods
    multiplexer.callbackNames().forEach((name) => {
      if (callbacks[name]) {
        this[`_${name}`] = callbacks[name];
      } else if (name === "addedBefore" && callbacks.added) {
        // Special case: if you specify "added" and "movedBefore", you get an
        // ordered observe where for some reason you don't get ordering data on
        // the adds.
        this._addedBefore = async (id, fields, before) => {
          await callbacks.added(id, fields);
        };
      }
    });

    // initialAddsSent mechanism (matches Meteor 3.4)
    this.initialAddsSent = new Promise((resolve) => {
      const ready = () => {
        resolve();
        this.initialAddsSent = Promise.resolve();
      };
      const timeout = setTimeout(ready, 30000);
      this.initialAddsSentResolver = () => {
        ready();
        clearTimeout(timeout);
      };
    });
  }

  stop = async () => {
    if (this._stopped) return;
    this._stopped = true;
    await this._multiplexer.removeHandle(this._id);
  };
}
